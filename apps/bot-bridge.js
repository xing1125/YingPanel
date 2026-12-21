import { autowired } from '#ying.framework'
// ESM 单例：主体 lib/bot.js 也是 import 的这个模块，拿到的是同一实例
import PluginsLoader from '../../../lib/plugins/loader.js'

/**
 * Bot → 荧后台 事件桥（主体零改动）
 *
 * 设计：一次性包装 PluginsLoader.deal（所有真实消息/通知事件的统一入口），
 * 在它执行前后旁路推送事件到荧后台实时总线。不替换原逻辑、不改主体文件。
 *
 * 为什么不用 plugin 的 accept/getContext：
 *   - accept() 在 loader.deal 里位于 `if (!e.only_reply_at) return` 之后，收不全消息；
 *   - getContext() 的 hook 返回值有拦截语义，做旁路监听不合适；
 *   - 包装 deal 是唯一能"零改动主体 + 收到全部事件 + 不干扰 bot"的方式。
 *
 * 隐私与性能：
 *   - 绝不推消息正文，只推 post_type / 脱敏计数
 *   - message 走 30s 聚合，避免淹没总线
 *   - 包装层任何异常都吞掉并调用原 deal，绝不影响 bot 正常处理消息
 */
const MSG_WINDOW_MS = 30_000

let _msgCount = 0
let _lastFlush = 0
let _wrapped = false
let _bridgeInstance = null

/** 从荧组件容器取 BotBridgeService（apps 类的 autowired 代理） */
function getBridge() {
  return _bridgeInstance?.botBridgeService || null
}

async function pushEvent(kind, e) {
  const bridge = getBridge()
  if (!bridge?.notify) return
  try {
    if (kind === 'message') {
      _msgCount++
      const now = Date.now()
      if (now - _lastFlush < MSG_WINDOW_MS) return
      const count = _msgCount
      _msgCount = 0
      _lastFlush = now
      await bridge.notify('message-agg', {count, windowMs: MSG_WINDOW_MS, selfId: String(e?.self_id || '')})
    } else if (kind === 'notice') {
      await bridge.notify('notice', {
        noticeType: String(e?.notice_type || ''),
        subType: String(e?.sub_type || ''),
        selfId: String(e?.self_id || ''),
      })
    } else if (kind && kind !== 'meta_event') {
      await bridge.notify(kind, {selfId: String(e?.self_id || '')})
    }
  } catch {
    /* 推送失败绝不影响 bot */
  }
}

/** 一次性包装 PluginsLoader.deal（幂等） */
function wrapLoader(pluginsLoader) {
  if (_wrapped || !pluginsLoader || typeof pluginsLoader.deal !== 'function') return
  const original = pluginsLoader.deal.bind(pluginsLoader)
  pluginsLoader.deal = async function (e) {
    const post = String(e?.post_type || '')
    // 先同步触发推送（不 await，避免拖慢消息处理），再执行原逻辑
    void pushEvent(post, e)
    return original(e)
  }
  _wrapped = true
  logger?.info?.('[荧后台事件桥] 已接入 PluginsLoader.deal')
}

export class BotEventBridge extends plugin {
  botBridgeService = autowired('botBridgeService')

  constructor(e) {
    super({
      name: '荧后台事件桥',
      dsc: 'bot 事件推送到荧后台实时总线',
      event: 'message',
      priority: -Infinity,
      rule: [],
    })
    _bridgeInstance = this
    try {
      wrapLoader(PluginsLoader)
    } catch (err) {
      logger?.warn?.('[荧后台事件桥] 包装 loader 失败：' + (err?.message || err))
    }
  }
}
