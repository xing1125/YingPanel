import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import {MAX_FACTS, MAX_LOOPS, GROUPS, STEPS, MAX_LEVEL, EXTS, DEFAULTS, isObj, merge, dayKey, pad2, dayKeyOf, growthSeries} from './utils.js'


/**
 * 荧（lumi）面板数据层 —— 只读，不依赖荧框架（可独立跑测试）。
 *
 * 数据源全部是 lumi 插件自己的落盘文件，不 import 插件代码（避免双实例 / 循环依赖）：
 *   <plugins>/lumi/config.yaml + config.override.yaml   两层配置，override 优先
 *   <dataDir>/affinity.json                             { [id]: {score, day, todayGain} }
 *   <dataDir>/profile.json                              { [peer]: {facts[], loops[], turns} }
 *   <dataDir>/history/*.jsonl                           { role, text, sender, peer, t }
 *   <dataDir>/digests.json                              { [peer]: {days:[{day,label,text,n,at}]} }
 *   <dataDir>/usage.json                                { YYYYMMDD: {tokens, calls, models} }
 *   <dataDir>/sticker.json                              { day, count }
 *   <dataDir>/names.json                                { [uid]: {nick, aliases[], at} }
 *   <dataDir>/pending.json / unread.json                { [peer]: [{text, at}] } 补读队列
 *   <dataDir>/proactive.json                            { day, sent, last:{peer:ts} }
 *   <dataDir>/diary.json                                { days: [{day, label, text, at}] }  副库①日记
 *   <dataDir>/longterm/<peer>.jsonl                     { k, v, importance, reason, day, at }  副库②长期记忆
 *   <plugins>/lumi/stickers/*                           表情包图片
 *
 * 容错原则：文件可能正在被 lumi 重写（tmp + rename，不会留半截），读失败一律当成空，
 * 绝不让后台 500。除「群主动开口开关」外所有接口都只读，不动她的记忆。
 */



/** 临时门面：第 1 批拆分后剩余方法仍在此类，后续批次继续外移 */

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

/** 从 LumiData 拆出的「social」模块：纯方法对象，用 mixin 装到 prototype */
export const social = {

  info() {
    const cfg = this._cfg()
    const owner = String(cfg.owner || '')
    const users = new Set((cfg.gate?.users ?? []).map(String))
    const groups = new Set((cfg.gate?.groups ?? []).map(String))
    // 主动开口：全局开关 + 逐群/逐人点名，两个都满足才算「她会主动找这个 peer」
    const proOn = cfg.proactive?.enabled !== false
    const proGroups = new Set((cfg.proactive?.groups ?? []).map((g) => this._groupKey(g)))
    // 私聊默认全开（历史行为）：名单为空代表「所有好友都在候选里」
    const proUsers = new Set((cfg.proactive?.users ?? []).map(String))
    const proUsersEmpty = proUsers.size === 0

    const friends = this._friends().map((f) => ({
      ...f,
      inWhitelist: users.has(f.id),
      isOwner: f.id === owner,
      aiOn: users.has(f.id),
      proactiveOn: proOn && (proUsersEmpty ? true : proUsers.has(f.id)),
    }))

    const groupList = this._groups().map((g) => ({
      ...g,
      inWhitelist: groups.has(g.id) || groups.has(g.id.replace('@chatroom', '')),
      aiOn: groups.has(g.id) || groups.has(g.id.replace('@chatroom', '')),
      proactiveOn: proOn && proGroups.has(this._groupKey(g.id)),
    }))

    const friendIds = new Set(friends.map((f) => f.id))
    const groupIds = new Set(groupList.map((g) => g.id))

    // 白名单里、但 bot 好友表里没有的人（适配器好友表不全 / 删了好友）：
    // 补一行「幽灵行」让人看得见、开关拨得了，名字从 names.json 兜底。
    // 主人除外——主人不走白名单也能聊，列出来反而误导。
    const missingUsers = [...users].filter((id) => !friendIds.has(id))
    const ghostIds = missingUsers.filter((id) => id && id !== owner)
    for (const id of ghostIds) {
      friends.push({
        id,
        name: this._nameOf(cfg, id),
        remark: '',
        nickname: this._namesOf(cfg, id).cachedName,
        inWhitelist: true,
        isOwner: false,
        aiOn: users.has(id),
        proactiveOn: proOn && (proUsersEmpty ? true : proUsers.has(id)),
        notInFriendList: true,
      })
    }

    return {
      friends,
      groups: groupList,
      owner,
      gate: {users: [...users], groups: [...groups]},
      // 前端要据此决定开关是「能点」还是「全局关着，点了也白点」
      proactive: {enabled: proOn, groups: [...proGroups], users: [...proUsers], usersEmpty: proUsersEmpty},
      missing: {
        // 补了幽灵行的不再算缺口，提示条只报真正看不见的（一般是主人）
        users: missingUsers.filter((id) => !ghostIds.includes(id)),
        groups: [...groups].filter((id) => !groupIds.has(id) && !groupIds.has(id + '@chatroom') && !groupIds.has(id.replace('@chatroom', ''))),
      },
      dataDir: this._dataDir(cfg),
    }
  },

  /** Bot[uin] 实体（ComWeChat 只把 info/fl/gl/gml 挂在这里，不在 Bot 本体上） */
  _botEntries() {
    const Bot = this.bot
    if (!Bot) return []
    const out = []
    const uins = Array.isArray(Bot.uin) ? Bot.uin : (Bot.uin ? [Bot.uin] : [])
    for (const uin of uins) {
      const b = Bot[uin]
      if (b) out.push({uin: String(uin), bot: b})
    }
    if (!out.length) {
      for (const [k, b] of Object.entries(Bot ?? {})) {
        if (b && typeof b === 'object' && b.pickFriend && b.fl) out.push({uin: String(k), bot: b})
      }
    }
    return out
  },

  /** 头像只放 http(s) 地址，base64 会把接口撑爆 */
  /** 本地头像覆盖：portrait/avatar.* 存在 → 微信换头像后台就跟着换，不等适配器缓存 */
  _localAvatar() {
    const dir = path.join(this.dir, 'portrait')
    for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
      const f = path.join(dir, `avatar${ext}`)
      try {
        fs.accessSync(f)
        return `local:avatar${ext}`
      } catch { /* 试下一个 */ }
    }
    return ''
  },

  _avatar(v) {
    const s = String(v ?? '')
    return /^https?:\/\//i.test(s) && s.length <= 512 ? s : ''
  },

  /** peer → 会话文件（文件名会丢字符，一律按行里的 peer 匹配） */
  _peerFile(cfg, peer) {
    return this._peers(cfg).find((p) => p.peer === String(peer)) ?? null
  },

  _sessionOf(cfg, peer) {
    const file = this._peerFile(cfg, peer)
    if (!file) return null
    const full = path.join(this._historyDir(cfg), file.file)
    let rows = []
    try {
      rows = this._readRows(full)
    } catch {
      rows = []
    }
    return {
      peer: file.peer,
      messages: rows.length || this._lineCount(full),
      lastAt: file.lastAt,
      rows,
    }
  },

  /** 整段读 jsonl（memory.js 会压到 ≤512KB，直接全读不心疼） */
  _readRows(file) {
    try {
      const text = fs.readFileSync(file, 'utf8')
      const rows = []
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try {
          const m = JSON.parse(line)
          if (m?.role && typeof m.text === 'string') rows.push(m)
        } catch { /* 坏行跳过 */ }
      }
      return rows
    } catch {
      return []
    }
  },

  _msgRows(cfg, rows, peer) {
    const botName = String(cfg.name || '荧')
    // 每行都去算一次名字会反复遍历 Bot，先算一遍兜底
    const fallback = this._peerName(peer) || '对方'
    // 老数据里的 sender 可能是 id，命中好友表就换成名字
    const fmap = this._friendMap()
    const nameOf = (raw) => {
      const s = String(raw || '')
      if (!s) return ''
      const f = fmap.get(s)
      const name = f ? String(f.card || f.remark || f.nickname || '') : ''
      // 群里发言的人多半不在好友表里，退到 names.json 才不会满屏 wxid
      return name || this._namesOf(cfg, s).cachedName || s
    }
    return rows.map((r) => ({
      role: r.role === 'assistant' ? 'assistant' : 'user',
      who: r.role === 'assistant' ? botName : (nameOf(r.sender) || fallback),
      text: String(r.text ?? ''),
      t: Number(r.t) || 0,
    }))
  },

  /**
   * bot 运行时信息：在哪几个号上在线、适配器/版本、好友与群数、白名单覆盖情况。
   * 面板顶部那条状态不用再猜「到底连上了没有」。
   */
  botInfo() {
    const cfg = this._cfg()
    const entries = this._botEntries()
    const bots = entries.map(({uin, bot}) => {
      const info = bot.info ?? {}
      const stat = bot.stat ?? {}
      const ver = bot.version ?? {}
      const raw = Number(stat.start_time) || 0
      // start_time 单位不统一：秒级（1.7e9）要换算成毫秒，毫秒级（1.7e12）原样用
      // —— 不换算的话在线时长会显示成「两万天」
      const start = raw && raw < 1e11 ? raw * 1000 : raw
      return {
        uin: String(info.user_id || uin),
        name: String(info.user_name || info.nickname || ''),
        avatar: this._localAvatar() || this._avatar(info['wx.avatar']),
        adapter: String(ver.name || ver.impl || ''),
        version: String(ver.version || ''),
        onlineSince: start,
        uptimeMs: start ? Math.max(0, Date.now() - start) : 0,
        friends: bot.fl?.size ?? 0,
        groups: bot.gl?.size ?? 0,
      }
    })

    const users = (cfg.gate?.users ?? []).map(String)
    const groups = (cfg.gate?.groups ?? []).map(String)
    const friends = this._friends()
    const groupList = this._groups()
    const friendIds = new Set(friends.map((f) => f.id))
    const groupIds = new Set(groupList.map((g) => g.id))

    return {
      online: bots.length > 0,
      bots,
      owner: String(cfg.owner || ''),
      ownerName: this._nameOf(this._cfg(), cfg.owner),
      friends: friends.length,
      groups: groupList.length,
      gate: {
        users: users.length,
        groups: groups.length,
        usersMissing: users.filter((id) => !friendIds.has(id)).length,
        groupsMissing: groups.filter((id) => !groupIds.has(id) && !groupIds.has(id + '@chatroom') && !groupIds.has(id.replace('@chatroom', ''))).length,
      },
      cfg: {
        name: String(cfg.name || '荧'),
        enabled: cfg.enabled !== false,
        groupWake: String(cfg.gate?.groupWake ?? 'mention'),
        wakeProbability: Number(cfg.gate?.wakeProbability) || 0,
        delivery: String(cfg.reply?.delivery ?? 'auto'),
        historyLimit: Number(cfg.memory?.historyLimit) || 0,
        maxChars: Number(cfg.reply?.maxChars) || 0,
      },
      proactive: {
        enabled: cfg.proactive?.enabled !== false,
        scenes: Array.isArray(cfg.proactive?.scenes) ? cfg.proactive.scenes.map(String) : [],
        groups: Array.isArray(cfg.proactive?.groups) ? cfg.proactive.groups.map(String) : [],
        dailyMax: Number(cfg.proactive?.dailyMax) || 0,
        window: `${Number(cfg.proactive?.windowStart ?? 9)}–${Number(cfg.proactive?.windowEnd ?? 23)}`,
      },
    }
  },

  /** 好友详情：资料 + 好感 + 事实卡 + 摘要 + 该会话最近对话 */
  friendDetail(id) {
    const cfg = this._cfg()
    const key = String(id || '').trim()
    if (!key) return null
    const owner = String(cfg.owner || '')
    const users = (cfg.gate?.users ?? []).map(String)
    const isOwner = key === owner
    const f = this._friendMap().get(key) ?? null
    const peer = `private:${key}`
    const session = this._sessionOf(cfg, peer)
    const facts = this._factsOf(peer)
    const names = this._namesOf(cfg, key)
    const proOn = cfg.proactive?.enabled !== false
    const proUsers = new Set((cfg.proactive?.users ?? []).map(String))
    const proUsersEmpty = proUsers.size === 0

    return {
      scene: 'private',
      peer,
      id: key,
      found: !!f,
      // 名字兜底：好友表 → 主人配置名 → names.json 缓存 → 原 id
      name: String(f?.card || f?.remark || f?.nickname || (isOwner ? cfg.ownerName : '') || names.cachedName || key),
      remark: String(f?.remark || ''),
      nickname: String(f?.nickname || ''),
      avatar: this._avatar(f?.['wx.avatar'] || f?.avatar),
      isOwner,
      inWhitelist: users.includes(key),
      aiOn: users.includes(key),
      proactiveOn: proOn && (proUsersEmpty ? true : proUsers.has(key)),
      cachedName: names.cachedName,
      aliases: names.aliases,
      aliasesAt: names.at,
      affinity: this._affinityOf(key, isOwner),
      facts: facts.facts,
      loops: facts.loops,
      turns: facts.turns,
      digest: this._digestOf(peer),
      session: session ? {messages: session.messages, lastAt: session.lastAt} : null,
      recent: session ? this._msgRows(cfg, session.rows.slice(-12), peer) : [],
    }
  },

  /** 群详情：资料 + 白名单/主动开口 + 成员 + 该群最近对话 */
  groupDetail(id) {
    const cfg = this._cfg()
    const raw = String(id || '').trim()
    if (!raw) return null
    const key = raw.endsWith('@chatroom') ? raw : (this._groupMap().has(raw) ? raw : `${raw}@chatroom`)
    const g = this._groupMap().get(raw) ?? this._groupMap().get(key) ?? null
    const gid = String(g?.group_id || (this._groupMap().has(raw) ? raw : key))
    const groups = (cfg.gate?.groups ?? []).map(String)
    const proOn = cfg.proactive?.enabled !== false
    const proGroups = new Set((cfg.proactive?.groups ?? []).map((g) => this._groupKey(g)))
    const peer = `group:${gid}`
    const session = this._sessionOf(cfg, peer)

    // 群成员缓存只有适配器拉了才有（ComWeChat: Bot[uin].gml）
    const members = []
    for (const {bot} of this._botEntries()) {
      const map = bot.gml?.get?.(gid)
      if (!map?.forEach) continue
      for (const [uid, m] of map) {
        members.push({
          id: String(uid),
          name: String(m?.card || m?.nickname || m?.name || uid),
          isOwner: String(uid) === String(cfg.owner || ''),
        })
      }
      break
    }
    members.sort((a, b) => (b.isOwner ? 1 : 0) - (a.isOwner ? 1 : 0) || a.name.localeCompare(b.name, 'zh'))

    const facts = this._factsOf(peer)
    const bare = gid.replace('@chatroom', '')
    const names = this._namesOf(cfg, gid)

    return {
      scene: 'group',
      peer,
      id: gid,
      found: !!g,
      name: String(g?.group_name || g?.name || gid),
      memberCount: Number(g?.member_count) || members.length,
      inWhitelist: groups.includes(gid) || groups.includes(bare),
      aiOn: groups.includes(gid) || groups.includes(bare),
      cachedName: names.cachedName,
      aliases: names.aliases,
      aliasesAt: names.at,
      proactiveOn: proOn && proGroups.has(this._groupKey(gid)),
      proactiveEnabled: proOn,
      groupWake: String(cfg.gate?.groupWake ?? 'mention'),
      wakeProbability: Number(cfg.gate?.wakeProbability) || 0,
      members: members.slice(0, 200),
      memberTotal: members.length,
      facts: facts.facts,
      loops: facts.loops,
      digest: this._digestOf(peer),
      session: session ? {messages: session.messages, lastAt: session.lastAt} : null,
      recent: session ? this._msgRows(cfg, session.rows.slice(-12), peer) : [],
    }
  },

  /**
   * 会话消息翻页（时间正序返回，before 传上一页最早一条的 t）。
   * limit 上限 300，避免一次把整段历史吐给前端。
   */
  messages(peer, {limit = 60, before = 0} = {}) {
    const cfg = this._cfg()
    const key = String(peer || '').trim()
    const n = Math.min(300, Math.max(1, Number(limit) || 60))
    if (!key) return {peer: '', name: '', rows: [], hasMore: false, total: 0}
    const session = this._sessionOf(cfg, key)
    if (!session) return {peer: key, name: this._peerName(key), rows: [], hasMore: false, total: 0}

    const cut = Number(before) || 0
    const upto = cut > 0 ? session.rows.filter((r) => (Number(r.t) || 0) < cut) : session.rows
    const page = upto.slice(-n)
    return {
      peer: key,
      name: this._peerName(key),
      rows: this._msgRows(cfg, page, key),
      hasMore: upto.length > page.length,
      total: session.rows.length,
    }
  },

}

export default social
