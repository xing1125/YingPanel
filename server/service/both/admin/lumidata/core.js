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


export class LumiData {

  /**
   * @param {string} pluginDir  <plugins>/lumi 的绝对路径
   * @param {string} rootDir    Bot 根目录（读 .env 用）
   */
  constructor(pluginDir, rootDir) {
    this.dir = pluginDir
    this.root = rootDir
  }

  /* ------------------------------------------------------------ 工具 */

  get bot() {
    return globalThis.Bot ?? null
  }

  _readJson(file) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return null
    }
  }

  _readYaml(file) {
    try {
      if (!fs.existsSync(file)) return {}
      return YAML.parse(fs.readFileSync(file, 'utf8')) ?? {}
    } catch {
      return {}
    }
  }

  /** 两层配置合并：config.yaml 打底，config.override.yaml（面板写的）覆盖 */
  _cfg() {
    const base = path.join(this.dir, 'config.yaml')
    const over = path.join(this.dir, 'config.override.yaml')
    // 名字解析会在循环里反复要配置，按 mtime 缓存，别一轮扫一百次 YAML
    const stamp = (() => {
      try {
        const a = fs.statSync(base).mtimeMs
        const b = fs.existsSync(over) ? fs.statSync(over).mtimeMs : 0
        return `${a}/${b}`
      } catch {
        return ''
      }
    })()
    if (stamp && this._cfgCache?.stamp === stamp) return this._cfgCache.cfg
    const cfg = merge(merge(DEFAULTS, this._readYaml(base)), this._readYaml(over))
    if (stamp) this._cfgCache = {stamp, cfg}
    return cfg
  }

  /** 数据目录优先级：环境变量 > config.dataDir > 插件内 data/ */
  _dataDir(cfg) {
    const env = process.env.YING_DATA_DIR
    if (env) return env
    const dir = cfg?.dataDir
    if (dir) return path.isAbsolute(dir) ? dir : path.resolve(this.dir, dir)
    return path.join(this.dir, 'data')
  }

  _friendMap() {
    const bot = this.bot
    try {
      const map = bot?.getFriendMap?.() || bot?.getFriendList?.()
      if (map?.size) return map
    } catch { /* 适配器可能没实现 */ }
    // ComWeChat 这类适配器只挂 Bot[uin].fl，自己兜一层
    const out = new Map()
    for (const b of Object.values(bot ?? {})) {
      const fl = b?.fl
      if (!fl?.forEach) continue
      for (const [k, v] of fl) out.set(String(k), v)
    }
    return out
  }

  _groupMap() {
    const bot = this.bot
    try {
      const map = bot?.getGroupMap?.() || bot?.getGroupList?.()
      if (map?.size) return map
    } catch { /* 同上 */ }
    const out = new Map()
    for (const b of Object.values(bot ?? {})) {
      const gl = b?.gl
      if (!gl?.forEach) continue
      for (const [k, v] of gl) out.set(String(k), v)
    }
    return out
  }

  _friends() {
    const list = []
    for (const [id, f] of this._friendMap()) {
      list.push({
        id: String(id),
        name: String(f?.card || f?.nickname || f?.remark || id),
        remark: String(f?.remark || ''),
        nickname: String(f?.nickname || ''),
      })
    }
    list.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    return list
  }

  _groups() {
    const list = []
    for (const [id, g] of this._groupMap()) {
      list.push({
        id: String(id),
        name: String(g?.group_name || g?.name || id),
        memberCount: Number(g?.member_count) || 0,
      })
    }
    list.sort((a, b) => b.memberCount - a.memberCount)
    return list
  }

  _friendName(id) {
    const key = String(id)
    const f = this._friendMap().get(key)
    if (!f) return ''
    return String(f.card || f.remark || f.nickname || '')
  }

  _groupName(id) {
    const key = String(id)
    const g = this._groupMap().get(key)
    if (g) return String(g.group_name || g.name || '')
    // ComWeChat 的群号带 @chatroom，白名单里可能没写后缀
    const alt = key.endsWith('@chatroom') ? key.slice(0, -9) : key + '@chatroom'
    const g2 = this._groupMap().get(alt)
    return g2 ? String(g2.group_name || g2.name || '') : ''
  }

  /** 主人 id 的括号提示：好友列表拿得到才敢断言「不是好友」 */
  _ownerHint(id) {
    const name = this._friendName(id)
    if (name) return `（${name}）`
    return this._friendMap().size ? '（不在 bot 好友列表里）' : ''
  }

  /** 会话/好友 id 的显示名：好友备注 > 群名 > 空 */
  _peerName(peer) {
    const parts = String(peer ?? '').split(':')
    const cfg = this._cfg()
    if (parts[0] === 'group') return this._groupName(parts[1]) || `群 ${parts[1]}`
    // member:<群号>:<成员号> 是档案键——群成员不在 bot.fl 里，只能靠 names.json 缓存
    // person:<uid> 是一人一份的新档案键
    if (parts[0] === 'person') return this._nameOf(cfg, parts[1])
    if (parts[0] === 'member') {
      const who = this._nameOf(cfg, parts[2])
      const g = this._groupName(parts[1])
      return g ? `${who} · ${g}` : who
    }
    return this._nameOf(cfg, parts[1])
  }

  /** 36 档：与 core/affinity.js 的规则保持一致 */
  _level(score, isOwner = false) {
    if (isOwner) return MAX_LEVEL
    const s = Number(score) || 0
    if (s < 0) return 0
    return Math.min(MAX_LEVEL, Math.max(1, Math.ceil((Math.min(s, 100) / 100) * MAX_LEVEL)))
  }

  _label(level) {
    if (!level) return '厌恶'
    const i = Math.min(MAX_LEVEL - 1, level - 1)
    return `${GROUPS[Math.floor(i / 6)]} · ${STEPS[i % 6]}`
  }

  _tone(level, isOwner = false) {
    if (isOwner) return 'owner'
    if (level <= 0) return 'hostile'
    if (level <= 6) return 'cold'
    if (level <= 12) return 'reserved'
    if (level <= 24) return 'polite'
    if (level <= 32) return 'warm'
    return 'close'
  }

  _historyDir(cfg) {
    return path.join(this._dataDir(cfg), 'history')
  }

  /** 读一个 jsonl 的尾部若干行（大文件不整读） */
  _tail(file, limit = 6, bytes = 96 * 1024) {
    try {
      const fd = fs.openSync(file, 'r')
      try {
        const size = fs.fstatSync(fd).size
        const start = Math.max(0, size - bytes)
        const buf = Buffer.alloc(size - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        let text = buf.toString('utf8')
        if (start > 0) text = text.slice(text.indexOf('\n') + 1)
        const rows = []
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          try {
            const m = JSON.parse(line)
            if (m?.role && typeof m.text === 'string') rows.push(m)
          } catch { /* 坏行跳过 */ }
        }
        return rows.slice(-limit)
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return []
    }
  }

  /** 会话表：文件名不可靠（wxid 会被替换字符），peer 一律从行内容取 */
  _peers(cfg) {
    const dir = this._historyDir(cfg)
    let names = []
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
    } catch {
      return []
    }

    const out = []
    for (const name of names) {
      const file = path.join(dir, name)
      try {
        const stat = fs.statSync(file)
        const rows = this._tail(file, 1)
        const peer = rows.length ? String(rows[rows.length - 1].peer ?? '') : ''
        if (!peer) continue
        out.push({
          file: name,
          peer,
          scene: peer.split(':')[0],
          name: this._peerName(peer),
          bytes: stat.size,
          lastAt: stat.mtimeMs,
        })
      } catch { /* 单个文件读不了不影响别的 */ }
    }
    out.sort((a, b) => b.lastAt - a.lastAt)
    return out
  }

  /** 会话消息数（近似：按换行计数，坏行也算，够用且便宜） */
  _lineCount(file) {
    try {
      const buf = fs.readFileSync(file)
      let n = 0
      for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++
      return n
    } catch {
      return 0
    }
  }

  _stickers(cfg) {
    const dir = cfg?.stickers?.dir || 'stickers'
    const full = path.isAbsolute(dir) ? dir : path.join(this.dir, dir)
    try {
      return fs.readdirSync(full).filter((n) => EXTS.test(n)).length
    } catch {
      return 0
    }
  }

  _envGroup(key) {
    try {
      const file = path.join(this.root, '.env')
      if (!fs.existsSync(file)) return ''
      const line = fs.readFileSync(file, 'utf8').split('\n')
        .find((l) => new RegExp(`^\\s*${key}\\s*=`).test(l))
      if (!line) return ''
      return line.split('=').slice(1).join('=').trim().replace(/^['"]|['"]$/g, '')
    } catch {
      return ''
    }
  }

  /** 模型链：与 core/config.js 的 llmTargets 同规则（只读展示，不解析 key 值） */
  _chain(cfg) {
    const conf = cfg?.llm ?? {}
    const custom = Array.isArray(conf.endpoints) ? conf.endpoints : []
    if (custom.length) {
      return custom
        .filter((ep) => ep?.baseUrl)
        .map((ep, i) => ({
          tag: ep.tag || `custom${i + 1}`,
          baseUrl: String(ep.baseUrl),
          model: String(ep.model || ''),
          keyed: !!(ep.apiKey || (ep.apiKeyEnv && this._envGroup(ep.apiKeyEnv))),
        }))
    }

    const primaryBase = conf.baseUrl || this._envGroup('DEEPSEEK_BASE_URL') || 'https://api.deepseek.com/v1'
    const primaryModel = conf.model || this._envGroup('DEEPSEEK_MODEL') || 'deepseek-chat'
    const primaryKey = !!(conf.apiKey || this._envGroup(conf.apiKeyEnv || 'DEEPSEEK_API_KEY'))

    const list = [{tag: 'primary', baseUrl: String(primaryBase), model: String(primaryModel), keyed: primaryKey}]
    if (conf.fallback === false) return list

    for (const g of [
      {tag: 'backup', key: 'BACKUP_API_KEY', base: 'BACKUP_BASE_URL', model: 'BACKUP_MODEL'},
      {tag: 'vision', key: 'VISION_API_KEY', base: 'VISION_BASE_URL', model: 'VISION_MODEL'},
    ]) {
      const keyed = !!(conf[`${g.tag}ApiKey`] || this._envGroup(g.key))
      if (!keyed) continue
      list.push({
        tag: g.tag,
        baseUrl: String(conf[`${g.tag}BaseUrl`] || this._envGroup(g.base) || primaryBase),
        model: String(conf[`${g.tag}Model`] || this._envGroup(g.model) || primaryModel),
        keyed,
      })
    }
    return list
  }

  /**
   * names.json：缓存名 + 历史别名。
   * 适配器不是每次都给名字，私聊常常只给 wxid —— 这个名字走 bot.fl 是看不到的，
   * 别名留着是为了「改了群名片还认得出是同一个人」。
   */
  _namesOf(cfg, id) {
    // 好感榜会一口气问几十个 id，按 mtime 缓存整份 names.json，别一 id 读一次盘
    const file = path.join(this._dataDir(cfg), 'names.json')
    let db
    try {
      const mtime = fs.statSync(file).mtimeMs
      if (this._nmCache && this._nmCache.mtime === mtime) db = this._nmCache.db
      else {
        db = this._readJson(file) || {}
        this._nmCache = {mtime, db}
      }
    } catch {
      db = {}
    }
    const rec = db[String(id)] ?? null
    return {
      cachedName: String(rec?.nick ?? ''),
      aliases: Array.isArray(rec?.aliases) ? rec.aliases.map(String) : [],
      at: Number(rec?.at) || 0,
    }
  }

  /**
   * 名字兜底链：bot 好友列表 → names.json 缓存 → 原 id。
   *
   * 群成员走 bot.fl 是拿不到名字的（只有私聊好友在 fl 里），而那些人才是好感榜的主力，
   * 之前只查 fl，结果 19 个人全显示 wxid_xxx —— names.json 里明明攒着昵称。
   */
  _nameOf(cfg, id, fallback = '') {
    const key = String(id ?? '')
    if (!key) return fallback
    return this._friendName(key) || this._namesOf(cfg, key).cachedName || fallback || key
  }

  /** 读 jsonl 尾部若干字节，返回解析成功的对象（不整读大文件，坏行跳过） */
  _jsonlTail(file, bytes = 192 * 1024) {
    try {
      const fd = fs.openSync(file, 'r')
      try {
        const size = fs.fstatSync(fd).size
        const start = Math.max(0, size - bytes)
        const buf = Buffer.alloc(size - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        let text = buf.toString('utf8')
        // 从中间切开的 UTF-8 会在头部留半个字，先丢掉第一行残片
        if (start > 0) text = text.slice(text.indexOf('\n') + 1)
        const rows = []
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          try {
            const m = JSON.parse(line)
            if (m && typeof m === 'object' && !Array.isArray(m)) rows.push(m)
          } catch { /* 坏行跳过 */ }
        }
        return {rows, sampled: start > 0}
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return {rows: [], sampled: false}
    }
  }

  /** 群号归一化：`123` 和 `123@chatroom` 算同一个群，统一存带后缀的形式 */
  _groupKey (id) {
    const raw = String(id ?? '').trim()
    if (!raw) return ''
    return /@chatroom$/i.test(raw) ? raw : `${raw}@chatroom`
  }

  /** 控制台可写的白名单键 → 类型（点分路径；白名单外一律忽略，防误写） */
  static CONSOLE_KEYS = {
    'gate.groupWake': 'string',
    'gate.wakeProbability': 'ratio',
    'gate.privateChat': 'bool',
    'proactive.dailyMax': 'int',
    'proactive.minIdleHours': 'num',
    'proactive.perPeerIntervalHours': 'num',
    'proactive.windowStart': 'int',
    'proactive.windowEnd': 'int',
    'proactive.unansweredLimit': 'int',
    'proactive.private': 'bool',
    'proactive.group': 'bool',
    'stickers.chance': 'ratio',
    'stickers.dailyMax': 'int',
    'reply.maxChars': 'int',
    'reply.delivery': 'string',
    'targets.facts': 'int',
    'targets.days': 'int',
    // 11-26 新增：熟人自主 / 屋子 / 提醒 / 判断 / 查资料 / 话题时效
    'douyinSocial.dailyMax': 'int',
    'douyinSocial.auto': 'bool',
    'douyinSocial.readImage': 'bool',
    'world.enabled': 'bool',
    'world.perception': 'bool',
    'world.selfDriven': 'bool',
    'world.overrideHours': 'int',
    'reminder.enabled': 'bool',
    'stance.enabled': 'bool',
    'stance.behavior': 'bool',
    'stance.tone': 'bool',
    'stance.disclosure': 'bool',
    'webRead.enabled': 'bool',
    'webRead.robots': 'bool',
    'gate.topicFreshMin': 'int',
    // 2026-12-04：扫码门控新增「强制重扫」。不补这里的话，控制台入口改它会被
    // 白名单静默跳过（荧后台面板那条路能存，两条路行为不一致）。
    'login.forceScan': 'bool',
  }

  _affinityOf(id, isOwner) {
    const cfg = this._cfg()
    const db = this._readJson(path.join(this._dataDir(cfg), 'affinity.json')) || {}
    const rec = db[String(id)] ?? null
    const score = isOwner ? 100 : Number(rec?.score) || 0
    const level = this._level(score, isOwner)
    return {
      recorded: !!rec || isOwner,
      score,
      level,
      label: this._label(level),
      tone: this._tone(level, isOwner),
      todayGain: Number(rec?.todayGain) || 0,
    }
  }

  _factsOf(peer) {
    const cfg = this._cfg()
    const db = this._readJson(path.join(this._dataDir(cfg), 'profile.json')) || {}
    const rec = db[String(peer)] ?? null
    const facts = Array.isArray(rec?.facts) ? rec.facts : []
    const loops = Array.isArray(rec?.loops) ? rec.loops : []
    return {
      turns: Number(rec?.turns) || 0,
      facts: [...facts]
        .sort((a, b) => (b?.importance ?? 0.5) - (a?.importance ?? 0.5))
        .slice(0, MAX_FACTS)
        .map((f) => ({
          k: String(f?.k ?? ''),
          v: String(f?.v ?? ''),
          t: String(f?.t ?? ''),
          importance: Number(f?.importance ?? 0.5),
          pinned: !!f?.pinned,
        })),
      loops: loops.slice(0, MAX_LOOPS).map((l) => ({
        v: String(l?.v ?? ''),
        due: String(l?.due ?? ''),
        at: Number(l?.at) || 0,
      })),
    }
  }

  _digestOf(peer) {
    const cfg = this._cfg()
    const db = this._readJson(path.join(this._dataDir(cfg), 'digests.json')) || {}
    const rec = db[String(peer)] ?? null
    const days = Array.isArray(rec?.days) ? rec.days : (rec?.day ? [rec] : [])
    return days.slice(-this._digestLimit(cfg)).map((d) => ({
      day: String(d?.day ?? ''),
      label: String(d?.label ?? ''),
      text: String(d?.text ?? ''),
      n: Number(d?.n) || 0,
    }))
  }

}

export default LumiData
