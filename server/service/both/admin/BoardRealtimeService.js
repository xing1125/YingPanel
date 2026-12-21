import {autowired, Service} from '#ying.framework'
import {Constant} from '#ying.platform'
import {sendToMasters} from './notifyOwner.js'
import {liteToken} from '../system/model/tokens.js'

/**
 * 板块共享运行时服务
 *
 * 三块能力：
 *   1. data(source, params)  —— 统一数据代理，把各 service 的只读方法映射成扁平接口
 *   2. SSE 事件总线           —— publish(topic, payload) 推给所有订阅的板块页
 *   3. WebSocket 客户端池     —— 板块页连接后按 topic 分组，支持服务端主动推送
 *
 * 事件来源：
 *   - Controller 调 publish()（如板块保存后广播 board.saved）
 *   - 外部插件/Bot 写 Redis 频道 Yz:Guoba:board:event:<topic>，本服务订阅并转发
 *     （Redis 不可用时退化为进程内 EventEmitter，单机场景完全够用）
 *
 * 所有实时通道都只做转发，不碰 Bot 主库写操作。
 */

const CHANNEL_PREFIX = 'Yz:Guoba:board:event:'
/**
 * 单进程实时客户端上限：防止异常重连把内存打爆。
 * SSE 2026-12-11 提到 200（主人要求）：一个看板标签 = 一条 SSE，
 * 多开几个看板盯进度时 50 容易顶到上限；每条连接成本只是一个 res + 15s 心跳定时器。
 * WS 2026-12-11 同步提到 200（主人要求）：板页默认走 SSE，WS 只给写双向协议的自定义板块用。
 */
const MAX_SSE_CLIENTS = 200
const MAX_WS_CLIENTS = 200
/**
 * 并发监控（2026-12-11 主人要求）：实时连接打满就私聊主人。
 * 上限本身就是 200，所以「超过 200」实际表现为「达到 200 之后新连接受拒」，
 * 阈值按 >= 200 判；回落到 180 以下才算恢复，避免在 199/200 之间反复刷屏。
 */
const MONITOR_INTERVAL_MS = 30 * 1000
const MONITOR_WARN_AT = 200
const MONITOR_CLEAR_AT = 180
const MONITOR_REPEAT_MS = 60 * 60 * 1000
/** 客户端 publish 允许的前缀（白名单）：板块演示事件与面板广播 */
const CLIENT_PUBLISH_PREFIXES = ['board.', 'panel.']

export class BoardRealtimeService extends Service {

  boardService = autowired('boardService')
  statsService = autowired('statsService')
  statsDailyService = autowired('statsDailyService')
  signService = autowired('signService')
  signHealthService = autowired('signHealthService')
  sysInfoService = autowired('sysInfoService')
  cmdStatsService = autowired('cmdStatsService')
  alertCenterService = autowired('alertCenterService')
  lumiService = autowired('lumiService')
  snapshotService = autowired('snapshotService')
  botBridgeService = autowired('botBridgeService')

  constructor(app) {
    super(app)
    this._sseClients = new Map()   // id -> {res, topics, heartbeat, req}
    this._wsClients = new Map()    // id -> {ws, topics}
    this._seq = 0
    this._listeners = new Map()    // topic -> Set<fn>  进程内订阅
    this._subClient = null
    this._started = false
  }

  /** 板块页 iframe 用的弱令牌（WS/SSE 握手校验） */
  liteToken() {
    return liteToken
  }

  /** 校验登录态 token（Redis 里的 access-token），供 WS 握手用 */
  async validateToken(token) {
    if (!token) return false
    try {
      const prefix = String(Constant?.REDIS_PREFIX || 'Yz:Guoba:')
      return !!(globalThis.redis && await globalThis.redis.exists(prefix + 'access-token:' + token))
    } catch {
      return false
    }
  }

  /** 停止事件总线与所有实时客户端（reload / 关停时调用） */
  /** 并发巡检：打满告警 / 回落解除 */
  async _checkLoad () {
    const sse = this._sseClients.size
    const ws = this._wsClients.size
    const total = sse + ws
    const now = Date.now()
    if (total >= MONITOR_WARN_AT) {
      if (!this._warnedAt || now - this._warnedAt > MONITOR_REPEAT_MS) {
        this._warnedAt = now
        globalThis.logger?.warn?.(`[Boards] 实时通道打满：SSE ${sse} / WS ${ws}（上限 ${MONITOR_WARN_AT}）`)
        await this._sendToMasters(
          '【看板实时通道告警】\n' +
          `当前 SSE ${sse} 条 / WS ${ws} 条，共 ${total}，已达上限 ${MONITOR_WARN_AT}。\n` +
          '新的订阅会被拒绝（SSE 503 / WS 1013）。多半是有标签页没关，或异常重连在堆积。'
        )
      }
      return
    }
    if (this._warnedAt && total < MONITOR_CLEAR_AT) {
      this._warnedAt = 0
      await this._sendToMasters(`【看板实时通道已恢复】当前 SSE ${sse} / WS ${ws}，共 ${total}，已低于 ${MONITOR_CLEAR_AT}。`)
    }
  }

  /** 私聊主人：统一走 notifyOwner（全局 cfg 不存在，别再用 cfg.master） */
  async _sendToMasters (text) {
    return sendToMasters(text)
  }

  async stop() {
    if (this._monitor) { clearInterval(this._monitor); this._monitor = null }
    for (const id of [...this._sseClients.keys()]) this.removeSse(id)
    for (const [id, c] of [...this._wsClients.entries()]) {
      try { c.ws.close(1001, 'reload') } catch {}
      this.removeWs(id)
    }
    this._listeners.clear()
    if (this._subClient) {
      const sub = this._subClient
      this._subClient = null
      // 显式解绑：reload 时旧监听器会持有 this 引用，disconnect 不保证立即释放
      try { sub.removeAllListeners?.() } catch {}
      // quit() 在 subscriber 某些状态下可能挂起，fire-and-forget + 同步 disconnect 保底关闭
      try {
        const p = sub.quit?.()
        if (p && typeof p.catch === 'function') p.catch(() => {})
      } catch {}
      try { sub.disconnect?.() } catch {}
    }
    this._started = false
  }

  /** 由 appMounted 或 Controller 首次调用时启动 Redis 订阅 */
  async start() {
    if (this._started) return
    this._started = true
    // 让同进程的插件（如 lumi 的 CK 续期）能把进度直接推给板块页，不必绕 Redis：
    // ckRefresh 里 `globalThis.__boardRealtime?.publish?.('ck.refresh', {...})`
    try { globalThis.__boardRealtime = this } catch {}
    // 并发监控：每 30 秒看一眼实时连接数，打满就私聊主人（持续超限每小时最多一次）
    try {
      if (!this._monitor) {
        this._monitor = setInterval(() => { this._checkLoad().catch(() => {}) }, MONITOR_INTERVAL_MS)
        this._monitor.unref?.()
        globalThis.logger?.mark?.(`[Boards] 实时通道监控已启动：>=${MONITOR_WARN_AT} 私聊主人 / <${MONITOR_CLEAR_AT} 解除，每 ${MONITOR_INTERVAL_MS / 1000}s 巡检`)
      }
    } catch {}
    try {
      const redis = globalThis.redis
      if (!redis || typeof redis.duplicate !== 'function') return
      // 2026-11-28 修复：本环境 redis 4.7.1 的客户端没有 psubscribe 方法
      // （实测 createClient/duplicate 都只有 subscribe）。原代码直接调 psubscribe
      // 抛 TypeError，导致每次启动刷一条 WARN、事件总线退化为进程内模式。
      // 由于 publish 的 topic 是任意的（board.*/panel.*/外部插件自定义），
      // subscribe 无法覆盖通配；而单机场景进程内 EventEmitter 已完全够用
      // （见文件头注释）。这里优雅降级：检测不支持就静默走进程内，不刷 WARN。
      const sub = redis.duplicate()
      if (typeof sub.psubscribe !== 'function') {
        logger?.debug?.('[Boards] Redis 客户端不支持 psubscribe，使用进程内事件总线')
        return
      }
      sub.on('error', (e) => logger?.warn?.(`[Boards] Redis 订阅错误：${e?.message || e}`))
      await sub.connect()
      await sub.psubscribe(CHANNEL_PREFIX + '*')
      sub.on('pmessage', (_pattern, channel, message) => {
        const topic = String(channel).slice(CHANNEL_PREFIX.length)
        let wrapper
        try { wrapper = JSON.parse(message) } catch { wrapper = message }
        // 兼容两种格式：纯 payload（外部插件发的）或带 __src 的包装（本进程发的，跳过避免重复）
        if (wrapper && typeof wrapper === 'object' && wrapper.__src) return
        this._fanout(topic, wrapper)
      })
      this._subClient = sub
      logger?.mark?.('[Boards] 事件总线已接入 Redis pub/sub')
    } catch (e) {
      logger?.warn?.(`[Boards] Redis 订阅不可用，退化为进程内事件：${e?.message || e}`)
    }
  }

  /* ------------------------------ 数据代理 ------------------------------ */

  /** 允许的数据源白名单（source → 取数函数）；全部只读 */
  _sources() {
    const S = this
    return {
      'stats:overview': () => S.statsService?.getOverviewCards?.(),
      'stats:live': () => S.statsService?.getLive?.(),
      'stats:runtime': () => S.statsService?.getRuntime?.(),
      'stats:trend': (p) => S.statsService?.getTrend?.(Number(p?.days) || 14),
      'stats:groups': (p) => S.statsService?.queryGroups?.(p || {}),
      'stats:users': (p) => S.statsService?.queryUsers?.(p || {}),
      'stats:groups-daily': (p) => S.statsDailyService?.list?.(Number(p?.days) || 60),
      'sign:overview': (p) => S.signService?.getOverview?.(Number(p?.days) || 14),
      'sign:realtime': () => S.signService?.getRealtimeDashboard?.(),
      'sign:issues': (p) => S.signService?.getIssues?.({days: Number(p?.days) || 7, limit: Number(p?.limit) || 300}),
      'sign:health': () => S.signHealthService?.getHealth?.() ?? S.signHealthService?.latest?.(),
      'sys:info': () => S.sysInfoService?.info?.(),
      // bot 运行时活状态（在线账号/群/好友），直接读同进程 Bot 对象
      'sys:bot': () => S.botBridgeService?.runtime?.() ?? {ok: false},
      'cmd:stats': (p) => S.cmdStatsService?.list?.({days: Number(p?.days) || 7}),
      'alerts:list': () => S.alertCenterService?.list?.(),
      'lumi:overview': () => S.lumiService?.overview?.(),
      'lumi:live': () => S.lumiService?.live?.(),
      'snapshot:trend': (p) => S.snapshotService?.getTrend?.(Number(p?.days) || 30),
      'boards:list': () => S.boardService?.list?.(),
    }
  }

  /** 列出所有可用数据源（管理页显示用） */
  listSources() {
    return Object.keys(this._sources()).map((key) => ({key, group: key.split(':')[0]}))
  }

  /** 取一个数据源；返回 {ok, data, error} */
  async data(source, params = {}) {
    const fn = this._sources()[String(source || '')]
    if (!fn) return {ok: false, error: `未知数据源：${source}`}
    try {
      const value = await fn(params)
      return {ok: true, data: value ?? null}
    } catch (e) {
      return {ok: false, error: e?.message || String(e)}
    }
  }

  /* ------------------------------ 事件发布 ------------------------------ */

  /** 进程内发布（同进程所有 SSE / WS 客户端立即收到） */
  publish(topic, payload) {
    const event = {topic: String(topic || ''), payload: payload ?? null, ts: Date.now(), id: ++this._seq}
    this._fanout(event.topic, event.payload, event)
    return event
  }

  /** 发到 Redis，让其他进程/插件也能收到；本机订阅者由 pmessage 回环统一扇出，避免重复 */
  async publishGlobal(topic, payload) {
    const ev = this.publish(topic, payload) // 本机立即送达
    try {
      const redis = globalThis.redis
      // 只有存在外部订阅者时才需要跨进程；本机 publish 已覆盖本机客户端。
      // 这里仍发布，但订阅回调里加来源标记去重（见 _fanout 的 __local 判定）。
      if (redis) await redis.publish(CHANNEL_PREFIX + String(topic), JSON.stringify({payload: payload ?? null, __src: ev.id}))
    } catch (e) {}
    return ev
  }

  /** topic 是否匹配订阅集合（支持 board.* 前缀通配 与 * 全通） */
  _matchTopics(topics, topic) {
    if (!topics || !topics.size) return true
    if (topics.has('*')) return true
    if (topics.has(topic)) return true
    for (const t of topics) {
      if (typeof t === 'string' && t.endsWith('.*') && topic.startsWith(t.slice(0, -1))) return true
    }
    return false
  }

  /** 把事件扇出到所有订阅者（SSE + WS + 进程内 listener） */
  _fanout(topic, payload, event) {
    const msg = event || {topic, payload, ts: Date.now(), id: ++this._seq}
    const line = `id: ${msg.id}\nevent: board\ndata: ${JSON.stringify(msg)}\n\n`

    for (const [, c] of this._sseClients) {
      if (!this._matchTopics(c.topics, topic)) continue
      if (c.res.writableEnded) continue
      try { c.res.write(line) } catch (e) {}
    }
    for (const [, c] of this._wsClients) {
      if (!this._matchTopics(c.topics, topic)) continue
      if (c.ws.readyState !== 1) continue
      try { c.ws.send(JSON.stringify(msg)) } catch (e) {}
    }
    const set = this._listeners.get(topic)
    if (set) for (const fn of [...set]) {
      try { fn(msg) } catch (e) {}
    }
    const all = this._listeners.get('*')
    if (all) for (const fn of [...all]) {
      try { fn(msg) } catch (e) {}
    }
  }

  /** 进程内订阅（插件代码可直接用） */
  on(topic, fn) {
    let set = this._listeners.get(topic)
    if (!set) this._listeners.set(topic, set = new Set())
    set.add(fn)
    return () => set.delete(fn)
  }

  /* ------------------------------ SSE 客户端 ------------------------------ */

  /** 客户端 publish 的 topic 白名单校验（防任意客户端向系统频道推送） */
  canClientPublish(topic) {
    const t = String(topic || '')
    if (!t || t.length > 80 || !/^[a-zA-Z0-9_.-]+$/.test(t)) return false
    return CLIENT_PUBLISH_PREFIXES.some((p) => t.startsWith(p))
  }

  /** 当前 SSE 连接是否已满（供 Controller 在建流前判断） */
  sseFull() {
    return this._sseClients.size >= MAX_SSE_CLIENTS
  }

  addSse(res, req, topics) {
    // 连接数上限：Controller 应先用 sseFull() 拦截；这里兜底拒绝，不写响应头
    if (this.sseFull()) return null
    const id = 's' + (++this._seq)
    const set = new Set(Array.isArray(topics) ? topics.filter(Boolean) : (topics ? [topics] : []))
    const client = {id, res, req, topics: set, heartbeat: null}
    this._sseClients.set(id, client)
    client.heartbeat = setInterval(() => {
      if (res.writableEnded) return this.removeSse(id)
      try { res.write(': ping\n\n') } catch (e) { this.removeSse(id) }
    }, 15000)
    const cleanup = () => this.removeSse(id)
    req.on('close', cleanup)
    req.on('aborted', cleanup)
    return id
  }

  removeSse(id) {
    const c = this._sseClients.get(id)
    if (!c) return
    clearInterval(c.heartbeat)
    try { c.res.end() } catch (e) {}
    this._sseClients.delete(id)
  }

  subscribeSse(id, topics) {
    const c = this._sseClients.get(id)
    if (!c) return
    c.topics = new Set(Array.isArray(topics) ? topics.filter(Boolean) : [])
  }

  /* ------------------------------ WS 客户端 ------------------------------ */

  addWs(ws, topics) {
    if (this._wsClients.size >= MAX_WS_CLIENTS) {
      try { ws.close(1013, 'too many clients') } catch {}
      return null
    }
    const id = 'w' + (++this._seq)
    const set = new Set(Array.isArray(topics) ? topics.filter(Boolean) : [])
    this._wsClients.set(id, {ws, topics: set})
    return id
  }

  removeWs(id) {
    this._wsClients.delete(id)
  }

  subscribeWs(id, topics) {
    const c = this._wsClients.get(id)
    if (!c) return
    c.topics = new Set(Array.isArray(topics) ? topics.filter(Boolean) : [])
  }

  /** 状态（管理页显示） */
  status() {
    return {
      sseClients: this._sseClients.size,
      wsClients: this._wsClients.size,
      redisSub: !!this._subClient,
      topics: [...new Set([
        ...[...this._sseClients.values()].flatMap((c) => [...c.topics]),
        ...[...this._wsClients.values()].flatMap((c) => [...c.topics]),
      ])],
    }
  }
}
