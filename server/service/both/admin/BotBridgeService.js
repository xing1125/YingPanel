import {autowired, Service} from '#ying.framework'

/**
 * Bot ↔ 荧后台 协同桥（纯插件侧，主体零改动）
 *
 * 职责：
 *   1. 读 Bot 运行时状态（在线账号/群数/好友数），供板块数据源 sys:bot 使用；
 *      直接读 globalThis.Bot（同进程），不碰主库写操作。
 *   2. 把 bot 生命周期/消息事件通过 BoardRealtimeService.publishGlobal() 推到
 *      SSE/WS 总线，板块大屏可实时显示（topic 前缀 bot.）。
 *
 * 为什么能主体零改动：
 *   - Bot 是 EventEmitter，运行时状态在 Bot.bots / Bot.uin / Proxy 的 gl/fl/gml 上；
 *   - 主体的事件分发靠 PluginsLoader 实例化 plugin 类（不是 EventEmitter.emit），
 *     所以在荧的 apps/ 里注册 plugin 类即可接事件，无需动主体 lib/。
 */
export class BotBridgeService extends Service {

  boardRealtimeService = autowired('boardRealtimeService')

  constructor(app) {
    super(app)
    // 只访问 globalThis.Bot（非 autowired 代理），构造期安全；
    // 荧 service 在 appMounted 后创建，此时 Bot 已就绪。
    this._listenerReady = false
    this._ensureListener()
  }

  _bot() {
    return globalThis.Bot ?? null
  }

  /**
   * 懒注册 Bot 事件监听：把后台/插件广播的 guoba.config.change 转成 SSE 通知，
   * 前端配置页订阅 bot.config-changed 后自动 reload，避免两边显示不一致。
   * 延迟到首次方法调用再注册，规避组件加载期 globalThis.Bot 未就绪。
   */
  _ensureListener() {
    if (this._listenerReady) return
    const bot = this._bot()
    if (!bot || typeof bot.on !== 'function') return
    this._listenerReady = true
    if (bot.__yingConfigBridge) return
    bot.__yingConfigBridge = true
    bot.on('guoba.config.change', (d) => { void this.configChanged('guoba', d || {}) })
  }

  /** 只读快照：Bot 运行时状态（异常时返回 ok:false，不抛） */
  runtime() {
    const B = this._bot()
    if (!B) return {ok: false, reason: 'Bot 未就绪'}
    try {
      const bots = B.bots && typeof B.bots === 'object' ? B.bots : {}
      const accounts = Object.keys(bots).filter((k) => bots[k] && !k.startsWith('__'))
      const uins = Array.isArray(B.uin) ? B.uin.slice() : []
      // Proxy 的 gl/fl/gml 会重定向到主账号；某些时刻可能未初始化，用可选链兜底
      const size = (v) => (v && typeof v.size === 'number' ? v.size : (Array.isArray(v) ? v.length : 0))
      return {
        ok: true,
        ts: Date.now(),
        online: uins.length > 0,
        accounts: accounts.length,
        uins,
        groups: size(B.gl),
        friends: size(B.fl),
        groupAdmins: size(B.gml),
      }
    } catch (e) {
      return {ok: false, reason: String(e?.message || e)}
    }
  }

  /**
   * 配置变更通知（双向同步的反向通道）：
   * 后台改配置 / bot 侧改配置 / 外部改 yaml，统一推 bot.config-changed，
   * 前端配置页订阅后自动 reload，避免两边显示不一致。
   */
  async configChanged(source = 'unknown', detail = {}) {
    this._ensureListener()
    return this.notify('config-changed', {
      source: String(source).slice(0, 40),
      key: String(detail?.key || '').slice(0, 120),
      name: String(detail?.name || '').slice(0, 120),
      hot: !!detail?.hot,
      at: Date.now(),
    })
  }

  /**
   * 发布 bot 事件到实时总线（板块页订阅 bot.* topic 即可收到）。
   * @param {string} kind  事件类型：online / offline / message / notice / restart
   * @param {object} data  事件负载（已脱敏，不含 token / 完整消息正文）
   */
  async notify(kind, data = {}) {
    const topic = `bot.${String(kind || 'event').replace(/[^a-z0-9_.-]/gi, '').slice(0, 32)}`
    const payload = {
      kind,
      at: Date.now(),
      ...data,
      runtime: this.runtime(),
    }
    try {
      return await this.boardRealtimeService?.publishGlobal?.(topic, payload)
    } catch {
      return null
    }
  }
}

export default BotBridgeService
