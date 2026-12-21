import {Service} from '#ying.framework';
import {toPairsMap} from '#ying.utils'

export class OicqService extends Service {
  constructor(app) {
    super(app)
  }

  /** 获取一个QQ用户信息 */
  async pickUser(userId) {
    userId = Number(userId) || userId
    const user = Bot.pickUser(userId)
    return {
      userId,
      simpleInfo: user.info || await user.getInfo?.() || await user.getSimpleInfo?.(),
    }
  }

  /** 获取一个QQ群组信息 */
  async pickGroup(groupId) {
    groupId = Number(groupId) || groupId
    const group = Bot.pickGroup(groupId)
    return {
      groupId,
      info: group.info || await group.getInfo?.(),
    }
  }

  /**
   * 统一解析好友 Map，兼容三种适配器返回形态：
   *  - 同步 Map（oicq / go-cqhttp 等）
   *  - 异步 Promise（ComWeChat：getFriendMap/getFriendList 是 Promise，await 后才拿到 Map）
   *  - 普通对象（兜底）
   * 全程守卫，Promise / undefined / 非函数都不会抛「xx is not iterable」。
   */
  async _resolveFriendMap() {
    let src = Bot.getFriendMap?.() ?? Bot.getFriendList?.()
    if (src && typeof src.then === 'function') src = await src
    if (!src) return new Map()
    if (src instanceof Map) return src
    if (typeof src[Symbol.iterator] === 'function') {
      try { return new Map(src) } catch {}
    }
    if (typeof src === 'object') return new Map(Object.entries(src))
    return new Map()
  }

  async getFriendList() {
    const map = await this._resolveFriendMap()
    const out = {}
    for (const [k, v] of map) out[k] = v
    return out
  }

  async getFriendCount() {
    try {
      const map = await this._resolveFriendMap()
      if (typeof map.size === 'number') return map.size
      if (typeof map[Symbol.iterator] === 'function') return [...map].length
      if (typeof map === 'object') return Object.keys(map).length
    } catch {}
    return 0
  }

  getGroupList() {
    return toPairsMap(Bot.getGroupMap?.() || Bot.getGroupList())
  }

  getGroupCount() {
    return (Bot.getGroupMap?.() || Bot.getGroupList()).size
  }
}