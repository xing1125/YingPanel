import fs from 'node:fs'
import path from 'node:path'

import {autowired, Pager, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 复用 lumi 的 names.json 缓存兜底好友昵称。
 * 微信 / ComWeChat 适配器常常不返昵称，lumi 侧靠 names.json 记名字，
 * 这里复用同一份，让“选择好友”等 picker 也能显示昵称，和荧面板保持一致。
 * 解析口径与 lumi/core/config.js 的 dataDir 一致：环境变量 > config.yaml > 插件内 data/。
 */
function loadLumiNames () {
  try {
    let dir = process.env.YING_DATA_DIR
    if (!dir) {
      const cfg = path.resolve(__dirname, '../../../../lumi/config.yaml')
      if (fs.existsSync(cfg)) {
        const m = fs.readFileSync(cfg, 'utf8').match(/^\s*dataDir\s*:\s*['"]?(.+?)['"]?\s*$/m)
        if (m) {
          const v = m[1].trim()
          dir = path.isAbsolute(v) ? v : path.resolve(path.resolve(__dirname, '../../../../lumi'), v)
        }
      }
    }
    if (!dir) dir = path.resolve(__dirname, '../../../../lumi/data')
    const file = path.join(dir, 'names.json')
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) || {}
  } catch {
    // 名字读不上只影响 picker 显示，不影响其他功能
  }
  return {}
}

/** 适配器没给昵称时，用 names.json 的缓存名兜底（不改动原对象） */
function withLumiName (item, names) {
  const rec = names[String(item.user_id)]
  const nick = rec?.nick || (rec?.aliases && rec.aliases[rec.aliases.length - 1]) || null
  return { ...item, nickname: item.nickname || nick || item.nickname }
}

/**
 * 把适配器返回的好友/群 Map（或 Promise<Map>）统一收敛成对象数组。
 * 任一环节异常都降级为空数组，绝不让「xx is not iterable」把整页打挂。
 */
async function resolveIterable (src) {
  if (!src) return []
  if (typeof src.then === 'function') {
    try { src = await src } catch { return [] }
  }
  if (src && typeof src[Symbol.iterator] === 'function') {
    const out = []
    for (const entry of src) {
      const item = Array.isArray(entry) && entry.length >= 2 ? entry[1] : entry
      if (item && typeof item === 'object') out.push(item)
    }
    return out
  }
  if (src && typeof src === 'object') {
    return Object.values(src).filter((i) => i && typeof i === 'object')
  }
  return []
}

/** QQ相关操作 */
export class OicqController extends ApiController {

  oicqService = autowired('oicqService')

  constructor(yingApp) {
    super('/oicq', yingApp)
  }

  registerRouters() {
    this.get('/pick/user', this.pickUser)
    this.get('/pick/group', this.pickGroup)

    // avatarUrl: `https://q1.qlogo.cn/g?b=qq&s=${0}&nk=${qq}`,
    this.get('/friend/list', this.queryFriendList)
    this.get('/friend/count', async () => Result.ok(await this.oicqService.getFriendCount()))

    this.get('/group/list', this.queryGroupList)
  }

  /** 获取一个QQ用户信息 */
  async pickUser(req) {
    let {qq} = req.query
    if (!qq) {
      return Result.error(`参数 qq 不能为空`)
    }
    let user = await this.oicqService.pickUser(qq)
    return Result.ok(user)
  }

  /** 获取一个QQ群组信息 */
  async pickGroup(req) {
    let {groupId} = req.query
    if (!groupId) {
      return Result.error(`参数 groupId 不能为空`)
    }
    let group = await this.oicqService.pickGroup(groupId)
    return Result.ok(group)
  }

  async queryGroupList(req) {
    let {pageNo, pageSize, group_id, query_group_id, query_name} = req.query
    pageNo = !pageNo ? 1 : Number.parseInt(pageNo)
    pageSize = !pageSize ? 10 : Number.parseInt(pageSize)

    let groupList = await resolveIterable(Bot.getGroupMap?.() || Bot.getGroupList?.())
    let list = []
    let filter = (_) => true
    // 根据 group_id 模糊查询
    if (query_group_id || query_name) {
      filter = (item) => {
        let flag = true
        if (query_group_id) {
          flag = String(item.group_id).includes(query_group_id)
        }
        // 根据群名称或备注模糊筛选
        if (query_name && flag) {
          flag = String(item.group_name).includes(query_name)
        }
        return flag
      }
    }
    // 根据group_id过滤
    let groupId = group_id ? group_id.split(',').map(u => Number(u) || u) : null
    if (groupId && groupId.length > 0) {
      pageNo = 1
      pageSize = groupId.length
      filter = (item) => groupId.includes(item.group_id)
    }

    for (let [, item] of groupList) {
      if (filter(item)) {
        list.push(item)
      }
    }

    let page = new Pager(list, pageNo, pageSize)
    return Result.ok(page.toJSON())
  }

  async queryFriendList(req) {
    let {pageNo, pageSize, user_id, query_qq, query_name} = req.query
    pageNo = Number.parseInt(pageNo) || 1
    pageSize = Number.parseInt(pageSize) || 10

    // 兼容不同适配器：getFriendMap 可能是同步 Map，也可能是异步 Promise（如 ComWeChat）。
    // 统一 await + 迭代守卫收敛成数组（resolveIterable 内部已 try/catch 降级），避免「xx is not iterable」。
    const names = loadLumiNames()
    let friendList = resolveIterable(typeof Bot.getFriendMap === 'function' ? Bot.getFriendMap() : null)
      .map((item) => withLumiName(item, names))

    let list = []
    let filter = (_) => true
    // 根据 qq 模糊查询
    if (query_qq || query_name) {
      filter = (item) => {
        let flag = true
        if (query_qq) {
          flag = String(item.user_id).includes(query_qq)
        }
        // 根据昵称或备注模糊筛选
        if (query_name && flag) {
          flag = String(item.nickname).includes(query_name) || String(item.remark).includes(query_name)
        }
        return flag
      }
    }
    // 根据user_id过滤
    let userId = user_id ? user_id.split(',').map(u => Number(u) || u) : null
    if (userId && userId.length > 0) {
      pageNo = 1
      pageSize = userId.length
      filter = (item) => userId.includes(item.user_id)
    }

    for (let item of friendList) {
      if (filter(item)) {
        list.push(item)
      }
    }

    let page = new Pager(list, pageNo, pageSize)
    return Result.ok(page.toJSON())
  }

}
