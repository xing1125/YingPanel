import {Service, autowired} from '#ying.framework'
import {BotActions} from '#ying.utils'
import {YamlReader} from '#ying.framework'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseCron, matchCron, nextRun, describeCron, collectFires, localMinute} from './cron/cronExpr.js'


/**
 * 定时任务中心（后台调度）
 *
 * 任务 = 「什么时候 + 动作」。动作（action）有五类：
 *   - cmd（默认）：在哪个群/好友 + 发哪条指令。执行走 ConsoleService.exec
 *     模拟一条真实消息，黑白名单/冷却/主人判断/插件配置照常生效，老插件零改造。
 *   - restart：直接调 BotActions.doRestart() 重启整个 Bot（绕过 ConsoleService
 *     的危险指令黑名单）。用于「机器人定时重启」，无需指令/目标。
 *   - webhook：以 Bot 身份向一个 HTTP 地址发请求（默认 POST），可用于外发通知 /
 *     调用其它系统的 Webhook。动作参数放在 payload（url / httpMethod / headers / body）。
 *   - script：在 Bot 所在机器上执行一条本地命令（execFile，无 shell 注入）。高危，
 *     必须在 config/application.yaml 设 cron.allowScript: true 或环境变量
 *     GCB_CRON_ALLOW_SCRIPT=1 才能保存与执行。
 *   - service：向 Bot 派发一个事件 Bot.em('guoba.cron.service.<name>', {...})，
 *     其它插件订阅即可被定时触发；也可注册到 _serviceRegistry 直接调用。
 *
 * cron 为 5 段标准写法（分 时 日 月 周），支持 * / a-b / a,b / *\/n 与 @daily 这类别名。
 *
 * 可靠性（P0）：
 *   - 漏跑补偿：每次巡检扫描 (now-24h, now] 之间所有命中的触发点并补跑（单任务单次
 *     最多补 MAX_CATCHUP_RUNS 次，防雪崩）；Bot 重启 / 长时间离线后不丢任务。
 *   - 失败重试：cmd / webhook / script / service 失败按指数退避重试最多 MAX_RETRY 次
 *     （restart 不重试）。
 *   - 分布式锁：每个「任务+触发分钟」用 Redis SET NX EX 加锁，多实例 / 多分片下只有
 *     一个实例真正执行；锁有 TTL 自动过期，不会死锁。同时用 Redis 已执行标记（2 天
 *     过期）做跨重启去重。无 Redis 时退化为进程内去重。
 */

const TICK_MS = 20_000
const NEXT_LIMIT_DAYS = 60
const HISTORY_KEY = 'Yz:Guoba:cron:history'
const HISTORY_MAX = 100

// —— 可靠性参数 ——
const LOCK_TTL_SEC = 600 // 单任务单次执行锁的存活时间
const MAX_RETRY = 2 // 失败重试次数（即最多 1+2=3 次尝试）
const RETRY_BASE_MS = 5_000 // 退避基数
const RETRY_MAX_MS = 60_000 // 退避上限
const MAX_CATCHUP_WINDOW_MS = 24 * 3600 * 1000 // 漏跑补偿回溯窗口：24 小时
const MAX_CATCHUP_RUNS = 5 // 单次巡检每个任务最多补跑次数（防雪崩）
const MAX_CONCURRENCY = 8 // 同时执行的任务上限（含跨任务）
const DONE_TTL_SEC = 86400 * 2 // 已执行标记存活时间

const CONFIG_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../config/application.yaml',
)

export {parseCron, matchCron, nextRun, describeCron}

export class CronService extends Service {
  dbService = autowired('dbService')

  consoleService = autowired('consoleService')

  statsService = autowired('statsService')

  constructor(app) {
    super(app)
    this._timer = null
    this._ticking = false
    this._running = new Set() // 正在执行的任务 id（按任务串行）
    this._lastTick = null
    this._nextCache = new Map()
    this._doneMem = new Set() // 进程内"已执行"标记：taskId:fireKey（_markFired 里写）
    this._queuedMem = new Set() // 进程内"已入队"标记：避免同一分钟被重复派发
    this._inflight = 0 // 当前在飞的任务数（含跨任务）
    this._queue = [] // 超过并发上限时排队
    this._locks = new Map() // 锁标记 token，释放时核对
    this._allowScript = false // 是否允许 script 动作（启动时从配置读取）
    this._serviceRegistry = {} // service 动作扩展点：name -> async ({call,args,task,service}) => void
  }

  get redis() {
    return globalThis.redis ?? null
  }

  /* ------------------------------ 配置加载 ------------------------------ */

  /** 读取 script 动作的开关：环境变量优先，其次 config/application.yaml 的 cron.allowScript */
  async _loadConfig() {
    let allow = false
    try {
      if (process.env.GCB_CRON_ALLOW_SCRIPT === '1') allow = true
    } catch {}
    if (!allow) {
      try {
        const reader = new YamlReader(CONFIG_PATH, false)
        if (reader.get('cron.allowScript') === true) allow = true
      } catch {
        /* 配置文件缺失或读不到就保持关闭 */
      }
    }
    this._allowScript = allow
    globalThis.logger?.info?.(
      `[cron] 脚本动作已${allow ? '启用' : '禁用'}（来源：config/application.yaml cron.allowScript 或环境变量 GCB_CRON_ALLOW_SCRIPT）`,
    )
  }

  /* ------------------------------ 调度循环 ------------------------------ */

  /** 由 YingApplication 启动时调用（幂等） */
  start() {
    if (this._timer) return
    this._timer = setInterval(() => {
      // 2026-12-10：原来这里是 .catch(() => {}) 全空吞。
      // 实测 12-08 建的任务一直 runs=0 / last_run_at=null，巡检其实每 20 秒都在抛错，
      // 但一条日志都没有，看着就像"调度器在跑只是没到点"。改成每 5 分钟至少记一次。
      this.tick().catch((e) => this._logTickError(e))
    }, TICK_MS)
    // 不阻塞进程退出
    this._timer.unref?.()
    // 启动后先跑一次，避免刚好在整分钟重启而漏掉
    setTimeout(() => this.tick().catch((e) => this._logTickError(e)), 3000)?.unref?.()
    // 异步加载配置（不影响调度启动）
    this._loadConfig().catch(() => {})
  }

  /** 巡检异常不刷屏，但绝不再装瞎 */
  _logTickError (e) {
    const msg = String(e?.message || e)
    const now = Date.now()
    if (msg === this._tickErrMsg && now - (this._tickErrAt || 0) < 5 * 60 * 1000) return
    this._tickErrMsg = msg
    this._tickErrAt = now
    globalThis.logger?.error?.(`[cron] 调度巡检出错：${msg}`)
  }

  stop() {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }

  async tick(now = new Date()) {
    if (this._ticking) return
    this._ticking = true
    this._lastTick = now.toISOString()
    try {
      const tasks = this.dbService.listCronTasks().filter((t) => t.enabled)
      if (!this._tickLogged) {
        this._tickLogged = true
        globalThis.logger?.mark?.(`[cron] 巡检已启动，启用任务 ${tasks.length} 条`)
      }
      if (!tasks.length) return
      const nowMs = now.getTime()
      const windowStart = nowMs - MAX_CATCHUP_WINDOW_MS
      const start = new Date(windowStart)
      for (const task of tasks) {
        let parsed
        try {
          parsed = parseCron(task.cron)
        } catch {
          continue // 表达式坏了就别再碰它，前端会标红提示
        }
        const fires = collectFires(parsed, start, now, MAX_CATCHUP_RUNS)
        if (!fires.length) continue
        if (fires.length >= MAX_CATCHUP_RUNS) {
          globalThis.logger?.warn?.(
            `[cron] 任务#${task.id}「${task.name}」错过较多触发，本次仅补最近 ${MAX_CATCHUP_RUNS} 次（防雪崩）`,
          )
        }
        const lastMin = task.last_run_at ? localMinute(task.last_run_at) : ''
        for (const fire of fires) {
          const fireKey = localMinute(fire)
          // 上次运行所在分钟做兜底去重（无 Redis 时也能避免重启后立刻重跑同一分钟）
          if (lastMin && fireKey === lastMin) continue
          this._enqueue(task, fire, fireKey, 'cron')
        }
      }
    } finally {
      this._ticking = false
    }
  }

  /** 入队一个待执行的触发（带并发控制 + 进程内去重） */
  _enqueue(task, fire, fireKey, source) {
    const mem = `${task.id}:${fireKey}`
    // 2026-12-10 修：这里原来写的是 this._doneMem，而 _dispatch 的第一步
    // _alreadyFired() 又拿同一个 _doneMem 判断"是否已执行" —— 自己把自己塞进去
    // 的东西当成"跑过了"，于是所有 cron 任务永远在 dispatch 第二步静默返回。
    // 后果：12-08 建的缓存管家任务 runs 一直 0，CK 续期也不会跑，日志里一条错都没有。
    // 现在拆成两个集合：_queuedMem 管"已入队"，_doneMem 管"已执行"。
    if (this._doneMem.has(mem) || this._queuedMem.has(mem)) return
    this._queuedMem.add(mem)
    if (this._queuedMem.size > 5000) this._queuedMem.clear()
    const job = () => this._dispatch(task, fireKey, source)
    if (this._inflight >= MAX_CONCURRENCY) {
      this._queue.push(job)
      return
    }
    this._runJob(job)
  }

  _runJob(job) {
    this._inflight++
    job()
      .catch(() => {})
      .finally(() => {
        this._inflight--
        const next = this._queue.shift()
        if (next) this._runJob(next)
      })
  }

  /* ------------------------------ 执行与可靠性 ------------------------------ */

  _lockKey(id, fireKey) {
    return `Yz:Guoba:cron:lock:${id}:${fireKey}`
  }

  _firedKey(id, fireKey) {
    return `Yz:Guoba:cron:done:${id}:${fireKey}`
  }

  /**
   * 分布式锁：Redis SET NX EX；无 Redis 时依赖进程内 _running 去重。
   * Redis 异常时 fail-closed：宁可跳过本次触发，也不能因锁失效导致多实例重复执行
   * 危险任务（script/webhook/restart）。
   */
  async _acquireLock(lockKey) {
    if (!this.redis) return true
    try {
      const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
      const ok = await this.redis.set(lockKey, token, 'EX', LOCK_TTL_SEC, 'NX')
      if (ok) {
        this._locks.set(lockKey, token)
        return true
      }
      return false
    } catch (e) {
      logger?.error?.(`[cron] 分布式锁获取失败，跳过本次触发：${e?.message}`)
      return false
    }
  }

  async _releaseLock(lockKey) {
    if (!this.redis) return
    this._locks.delete(lockKey)
    try {
      await this.redis.del(lockKey)
    } catch {
      /* ignore */
    }
  }

  /** 是否已执行（进程内 + Redis 双层去重，防多实例 / 跨重启重复跑） */
  async _alreadyFired(id, fireKey) {
    const mem = `${id}:${fireKey}`
    if (this._doneMem.has(mem)) return true
    if (this.redis) {
      try {
        const v = await this.redis.get(this._firedKey(id, fireKey))
        if (v) {
          this._doneMem.add(mem)
          return true
        }
      } catch {
        /* ignore */
      }
    }
    return false
  }

  async _markFired(id, fireKey) {
    const mem = `${id}:${fireKey}`
    this._doneMem.add(mem)
    if (this.redis) {
      try {
        await this.redis.set(this._firedKey(id, fireKey), '1', 'EX', DONE_TTL_SEC)
      } catch {
        /* ignore */
      }
    }
  }

  /** 真正的调度分发：加锁 -> 失败重试 -> 落库/历史/去重标记 */
  async _dispatch(task, fireKey, source) {
    if (await this._alreadyFired(task.id, fireKey)) return
    if (this._running.has(task.id)) return // 同任务串行
    this._running.add(task.id)
    const lockKey = this._lockKey(task.id, fireKey)
    let owned = false
    try {
      owned = await this._acquireLock(lockKey)
      if (!owned) return // 被其它实例抢占，本实例跳过
      const maxRetry = task.action === 'restart' ? 0 : MAX_RETRY
      let attempt = 0
      let res = {ok: false, message: '未知结果'}
      while (attempt <= maxRetry) {
        attempt++
        res = await this._executeAction(task, source)
        if (res.ok) break
        if (attempt <= maxRetry) {
          const backoff = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS)
          await sleep(backoff)
        }
      }
      const at = new Date().toISOString()
      const ok = res.ok
      this.dbService.touchCronTask(task.id, {status: ok ? 'ok' : 'fail', msg: res.message || '', at})
      await this._pushHistory({...task, at, ok, msg: res.message || '', source, attempt})
      await this._markFired(task.id, fireKey)
    } catch (e) {
      globalThis.logger?.error?.(`[cron] 任务#${task.id} 调度异常：${e?.message || e}`)
    } finally {
      if (owned) await this._releaseLock(lockKey)
      this._running.delete(task.id)
      this._queuedMem.delete(`${task.id}:${fireKey}`)
    }
  }

  /** 执行单个动作，返回 {ok, message}（不在此处落库/历史，由 _dispatch 统一处理） */
  async _executeAction(task, source = 'manual') {
    const action = task.action || 'cmd'
    try {
      if (action === 'restart') {
        // 先让 DB 写入（及经 API 调用时的 HTTP 响应）先落地，再重启，
        // 避免进程退出把写入/响应截断。doRestart 走标准 Restart，pm2/启动脚本会重新拉起。
        setTimeout(() => {
          try {
            BotActions.doRestart()
          } catch (e) {
            globalThis.logger?.error?.(`[cron] 重启动作执行失败：${e?.message || e}`)
          }
        }, 1000)
        return {ok: true, message: '已触发重启，Bot 即将重启'}
      }
      if (action === 'cmd') {
        const res = await this.consoleService.exec({
          kind: task.kind || 'group',
          id: task.target_id,
          cmd: task.cmd,
          deliver: !!task.deliver,
          asOwner: true,
          // 定时任务是主人预授权的，危险指令不再逐次确认
          confirm: true,
          skipThrottle: true,
          timeout: 20000,
        })
        const text = (res?.replies || []).join(' / ').slice(0, 400)
        return {ok: true, message: text || '(执行完成，无回复)'}
      }
      if (action === 'webhook') return await this._runWebhook(this._parsePayload(task))
      if (action === 'script') return await this._runScript(this._parsePayload(task))
      if (action === 'service') return await this._runService(this._parsePayload(task), task, source)
      return {ok: false, message: `未知动作：${action}`}
    } catch (e) {
      return {ok: false, message: String(e?.message || e)}
    }
  }

  _parsePayload(task) {
    try {
      return task.payload ? JSON.parse(task.payload) : {}
    } catch {
      return {}
    }
  }

  /** webhook 动作：向 url 发 HTTP 请求 */
  async _runWebhook(p) {
    const url = String(p.url || '').trim()
    if (!/^https?:\/\//i.test(url)) return {ok: false, message: 'webhook 地址必须以 http(s):// 开头'}
    const method = String(p.httpMethod || 'POST').toUpperCase()
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) {
      return {ok: false, message: `不支持的 HTTP 方法：${method}`}
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), Number(p.timeout || 15000))
    try {
      const init = {method, signal: ctrl.signal, headers: {}}
      if (p.headers) {
        try {
          Object.assign(init.headers, JSON.parse(p.headers))
        } catch {
          return {ok: false, message: 'headers 不是合法 JSON'}
        }
      }
      if (method !== 'GET' && method !== 'HEAD') {
        init.body = p.body != null ? String(p.body) : ''
      }
      const res = await fetch(url, init)
      const txt = await res.text().catch(() => '')
      return {ok: res.ok, message: `HTTP ${res.status}${txt ? ' · ' + txt.slice(0, 200) : ''}`}
    } catch (e) {
      return {ok: false, message: `请求失败：${e?.message || e}`}
    } finally {
      clearTimeout(timer)
    }
  }

  /** script 动作：在本地执行一条命令（execFile，无 shell 注入） */
  async _runScript(p) {
    if (!this._allowScript) {
      return {
        ok: false,
        message: '脚本动作未启用：请在 config/application.yaml 设 cron.allowScript: true 或设置环境变量 GCB_CRON_ALLOW_SCRIPT=1',
      }
    }
    const command = String(p.command || '').trim()
    if (!command) return {ok: false, message: '脚本命令为空'}
    let args = []
    if (p.args != null && p.args !== '') {
      try {
        const parsed = JSON.parse(p.args)
        args = Array.isArray(parsed) ? parsed.map(String) : String(p.args).split(/\s+/).filter(Boolean)
      } catch {
        args = String(p.args).split(/\s+/).filter(Boolean)
      }
    }
    const timeout = Math.min(Math.max(Number(p.timeout || 30000), 1000), 300000)
    const cwd = p.cwd ? String(p.cwd) : undefined
    try {
      const {execFile} = await import('node:child_process')
      const {promisify} = await import('node:util')
      const execFileP = promisify(execFile)
      const {stdout, stderr} = await execFileP(command, args, {
        timeout,
        cwd,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      })
      const out = (stdout || '') + (stderr ? '\n[stderr]\n' + stderr : '')
      return {ok: true, message: '退出正常' + (out ? ' · ' + out.slice(0, 200) : '')}
    } catch (e) {
      return {ok: false, message: `执行失败：${e?.message || e}`}
    }
  }

  /** service 动作：向 Bot 派发事件，供其它插件订阅；也可走内置注册表 */
  async _runService(p, task, source = 'cron') {
    const name = String(p.service || '').trim()
    if (!name) return {ok: false, message: '未指定 service 名称'}
    let callArgs = []
    if (p.callArgs != null && p.callArgs !== '') {
      try {
        callArgs = JSON.parse(p.callArgs)
      } catch {
        return {ok: false, message: 'callArgs 不是合法 JSON'}
      }
    }
    try {
      const Bot = globalThis.Bot
      if (Bot && typeof Bot.em === 'function') {
        // 2026-12-10：把 source 一并带出去。订阅方靠它区分「定时触发」还是「主人手动执行」——
        // 比如 CK 续期有 7 天门控，手动点「立即执行」必须绕过门控，否则点了没反应。
        Bot.em(`guoba.cron.service.${name}`, {call: p.call || null, args: callArgs, task, source})
      }
      if (this._serviceRegistry[name]) {
        await this._serviceRegistry[name]({call: p.call, args: callArgs, task, service: this})
      }
      return {ok: true, message: `已派发 service:${name}`}
    } catch (e) {
      return {ok: false, message: `派发失败：${e?.message || e}`}
    }
  }

  async _pushHistory(entry) {
    try {
      if (!this.redis) return
      const payload = JSON.stringify({
        id: entry.id,
        name: entry.name,
        at: entry.at,
        ok: entry.ok,
        msg: String(entry.msg || '').slice(0, 200),
        cmd: entry.cmd,
        targetId: entry.target_id,
        targetName: entry.target_name,
        source: entry.source,
        attempt: entry.attempt || 1,
        action: entry.action || 'cmd',
      })
      await this.redis.lPush(HISTORY_KEY, payload)
      await this.redis.lTrim(HISTORY_KEY, 0, HISTORY_MAX - 1)
    } catch {
      /* 历史只是辅助信息，写不进去不影响调度 */
    }
  }

  /* ------------------------------ 对外 ------------------------------ */

  _decorate(task) {
    let parsed = null
    let error = ''
    try {
      parsed = parseCron(task.cron)
    } catch (e) {
      error = e.message
    }
    let next = null
    if (parsed) {
      const key = `${task.cron}|${task.enabled}`
      const cached = this._nextCache.get(task.id)
      if (cached && cached.key === key && cached.at > Date.now()) {
        next = cached.next
      } else {
        next = nextRun(parsed)
        this._nextCache.set(task.id, {key, at: Date.now() + 30_000, next})
      }
    }
    let payload = {}
    try {
      payload = task.payload ? JSON.parse(task.payload) : {}
    } catch {
      payload = {}
    }
    return {
      ...task,
      deliver: !!task.deliver,
      enabled: !!task.enabled,
      action: task.action || 'cmd',
      payload,
      cronError: error,
      cronDesc: error ? '' : describeCron(task.cron),
      nextRunAt: next ? next.toISOString() : null,
    }
  }

  list() {
    const tasks = this.dbService.listCronTasks().map((t) => this._decorate(t))
    return {
      tasks,
      running: this._running.size,
      lastTickAt: this._lastTick,
      enabledCount: tasks.filter((t) => t.enabled).length,
      failCount: tasks.filter((t) => t.last_status === 'fail').length,
      scriptEnabled: !!this._allowScript,
    }
  }

  /** 可选的会话目标（群为主，Bot 运行时的群名最准） */
  targets() {
    const map = this.statsService.groupNameMap()
    const groups = [...map.entries()]
      .map(([gid, name]) => ({kind: 'group', id: String(gid), name: String(name || '')}))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    return {groups, total: groups.length}
  }

  /** 校验并保存（id 为空 = 新建） */
  save(payload = {}, actor = '') {
    const name = String(payload.name || '').trim()
    const cron = String(payload.cron || '').trim()
    const action = String(payload.action || 'cmd').trim()
    const allowed = ['cmd', 'restart', 'webhook', 'script', 'service']
    if (!allowed.includes(action)) {
      throw new Error('未知的任务动作（仅支持 cmd / restart / webhook / script / service）')
    }

    if (!name) throw new Error('任务名称不能为空')
    if (name.length > 40) throw new Error('任务名称最多 40 个字')
    if (!cron) throw new Error('cron 表达式不能为空')

    const parsed = parseCron(cron) // 抛错即拒绝保存
    const next = nextRun(parsed)
    if (!next) throw new Error('这个表达式未来 60 天内不会触发，检查一下日期/月份')

    const data = {
      name,
      cron: parsed.text,
      action,
      enabled: payload.enabled !== false,
      payload: '{}',
    }

    if (action === 'restart') {
      // 重启动作不需要指令与目标；但仍需要合法的 cron 决定何时重启
      data.kind = 'group'
      data.targetId = ''
      data.targetName = ''
      data.cmd = ''
      data.deliver = 0
    } else if (action === 'cmd') {
      const cmd = String(payload.cmd || '').trim()
      const kind = payload.kind === 'private' ? 'private' : 'group'
      const targetId = String(payload.targetId || payload.target_id || '').trim()
      if (!cmd) throw new Error('指令不能为空')
      if (cmd.length > 500) throw new Error('指令最多 500 个字')
      if (!targetId) throw new Error(kind === 'group' ? '请选择群' : '请填写 QQ 号')
      if (kind === 'group' && !/^\d+(@chatroom)?$/.test(targetId)) throw new Error('群号格式不对（应为纯数字或 xxx@chatroom）')
      if (kind === 'private' && !/^\d{5,12}$/.test(targetId)) throw new Error('QQ 号应为 5-12 位数字')
      data.kind = kind
      data.targetId = targetId
      data.targetName = String(payload.targetName || payload.target_name || '')
      data.cmd = cmd
      data.deliver = payload.deliver !== false
    } else if (action === 'webhook') {
      // 注意：前端把动作参数放在嵌套的 payload.payload 里（axios 将 params 作为请求体发送）
      const p = payload.payload || {}
      const url = String(p.url || '').trim()
      if (!/^https?:\/\//i.test(url)) throw new Error('webhook 地址必须以 http(s):// 开头')
      const httpMethod = String(p.httpMethod || 'POST').toUpperCase()
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(httpMethod)) {
        throw new Error('不支持的 HTTP 方法')
      }
      let headers = ''
      if (p.headers != null && p.headers !== '') {
        try {
          JSON.parse(p.headers)
        } catch {
          throw new Error('headers 必须是合法 JSON')
        }
        headers = String(p.headers)
      }
      const body = p.body != null ? String(p.body) : ''
      data.payload = JSON.stringify({url, httpMethod, headers, body})
      data.kind = 'group'
      data.targetId = ''
      data.targetName = ''
      data.cmd = ''
      data.deliver = 0
    } else if (action === 'script') {
      if (!this._allowScript) {
        throw new Error('脚本动作未启用：请在 config/application.yaml 设 cron.allowScript: true 或环境变量 GCB_CRON_ALLOW_SCRIPT=1')
      }
      const p = payload.payload || {}
      const command = String(p.command || '').trim()
      if (!command) throw new Error('脚本命令不能为空')
      const args = p.args != null ? String(p.args) : ''
      const cwd = p.cwd != null ? String(p.cwd) : ''
      const timeout = Number(p.timeout || 30000)
      if (!Number.isFinite(timeout) || timeout < 1000 || timeout > 300000) {
        throw new Error('超时需在 1000–300000 毫秒之间')
      }
      data.payload = JSON.stringify({command, args, cwd, timeout})
      data.kind = 'group'
      data.targetId = ''
      data.targetName = ''
      data.cmd = ''
      data.deliver = 0
    } else if (action === 'service') {
      const p = payload.payload || {}
      const service = String(p.service || '').trim()
      if (!service) throw new Error('service 名称不能为空')
      const callArgs = p.callArgs != null ? String(p.callArgs) : ''
      data.payload = JSON.stringify({service, call: p.call || '', callArgs})
      data.kind = 'group'
      data.targetId = ''
      data.targetName = ''
      data.cmd = ''
      data.deliver = 0
    }

    let task
    if (payload.id) {
      const old = this.dbService.getCronTask(payload.id)
      if (!old) throw new Error('任务不存在或已被删除')
      task = this.dbService.updateCronTask(old.id, data)
    } else {
      task = this.dbService.createCronTask({...data, createdBy: actor})
    }
    this._nextCache.delete(task.id)
    this.dbService.writeAudit({
      actor,
      action: payload.id ? 'cron.update' : 'cron.create',
      target: `cron:${task.id}`,
      detail: `${task.name} | ${task.action} | ${task.cron}${task.cmd ? ' | ' + task.cmd : ''}`,
    })
    return this._decorate(task)
  }

  toggle(id, enabled, actor = '') {
    const task = this.dbService.getCronTask(id)
    if (!task) throw new Error('任务不存在')
    const next = this.dbService.updateCronTask(task.id, {enabled: !!enabled})
    this._nextCache.delete(task.id)
    this.dbService.writeAudit({
      actor,
      action: enabled ? 'cron.enable' : 'cron.disable',
      target: `cron:${task.id}`,
      detail: task.name,
    })
    return this._decorate(next)
  }

  remove(id, actor = '') {
    const task = this.dbService.getCronTask(id)
    if (!task) throw new Error('任务不存在')
    const ok = this.dbService.deleteCronTask(task.id)
    this._nextCache.delete(task.id)
    this.dbService.writeAudit({
      actor,
      action: 'cron.delete',
      target: `cron:${task.id}`,
      detail: `${task.name} | ${task.cmd}`,
    })
    return {deleted: ok}
  }

  /** 立即执行（手动，不经过漏跑/已执行去重，仅做并发互斥） */
  async runNow(id, actor = '') {
    const task = this.dbService.getCronTask(id)
    if (!task) throw new Error('任务不存在')
    if (this._running.has(task.id)) return {ok: false, message: '任务正在执行，请稍后再试'}
    this._running.add(task.id)
    const lockKey = this._lockKey(task.id, 'manual')
    let owned = false
    try {
      owned = await this._acquireLock(lockKey)
      if (!owned) return {ok: false, message: '任务被其它实例占用，请稍后再试'}
      const res = await this._executeAction(task, 'manual')
      const at = new Date().toISOString()
      this.dbService.touchCronTask(task.id, {status: res.ok ? 'ok' : 'fail', msg: res.message || '', at})
      await this._pushHistory({...task, at, ok: res.ok, msg: res.message || '', source: 'manual', attempt: 1})
      return {...res, task: this._decorate(this.dbService.getCronTask(task.id))}
    } finally {
      if (owned) await this._releaseLock(lockKey)
      this._running.delete(task.id)
    }
  }

  /** 表达式预览：未来 5 次触发时间 */
  preview(cron) {
    const parsed = parseCron(cron)
    const list = []
    let from = new Date()
    for (let i = 0; i < 5; i++) {
      const next = nextRun(parsed, from)
      if (!next) break
      list.push(next.toISOString())
      from = next
    }
    return {cron: parsed.text, desc: describeCron(parsed.text), next: list}
  }

  async history(limit = 30) {
    try {
      if (!this.redis) return []
      const rows = await this.redis.lRange(HISTORY_KEY, 0, Math.min(HISTORY_MAX, Math.max(1, Number(limit) || 30)) - 1)
      return (rows || [])
        .map((s) => {
          try {
            return JSON.parse(s)
          } catch {
            return null
          }
        })
        .filter(Boolean)
    } catch {
      return []
    }
  }
}
