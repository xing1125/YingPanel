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

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

// 群话量档位：与 lumi/core/gate.js 的 TALK_LEVELS 同源（后台不 import 插件代码，照抄一份）
const TALK_LEVELS = { 安静: 0.6, 照旧: 1, 活跃: 1.6, 很活跃: 2.2 }
const TALK_MULT_MIN = 0.3
const TALK_MULT_MAX = 3

/** 从 LumiData 拆出的「config」模块：纯方法对象，用 mixin 装到 prototype */
export const config = {

  /** 控制台：读合并后的运行配置（config.yaml + override），只给安全子集 */
  getConsoleConfig () {
    const cfg = this._cfg()
    const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d }
    return {
      gate: {
        groupWake: String(cfg.gate?.groupWake ?? 'mention'),
        wakeProbability: num(cfg.gate?.wakeProbability, 0.25),
        privateChat: cfg.gate?.privateChat !== false,
      },
      proactive: {
        dailyMax: num(cfg.proactive?.dailyMax, 10),
        minIdleHours: num(cfg.proactive?.minIdleHours, 3),
        perPeerIntervalHours: num(cfg.proactive?.perPeerIntervalHours, 12),
        windowStart: num(cfg.proactive?.windowStart, 9),
        windowEnd: num(cfg.proactive?.windowEnd, 0),
        unansweredLimit: num(cfg.proactive?.unansweredLimit, 2),
        private: cfg.proactive?.private !== false,
        group: cfg.proactive?.group !== false,
      },
      stickers: {
        chance: num(cfg.stickers?.chance, 0.08),
        dailyMax: num(cfg.stickers?.dailyMax, 30),
      },
      reply: {
        maxChars: num(cfg.reply?.maxChars, 1200),
        delivery: String(cfg.reply?.delivery ?? 'auto'),
      },
      targets: {
        facts: num(cfg.targets?.facts, 60),
        days: num(cfg.targets?.days, 30),
      },
      douyinSocial: {
        dailyMax: num(cfg.douyinSocial?.dailyMax, 3),
        auto: cfg.douyinSocial?.auto === true,
        readImage: cfg.douyinSocial?.readImage !== false,
      },
      world: {
        enabled: cfg.world?.enabled !== false,
        perception: cfg.world?.perception !== false,
        selfDriven: cfg.world?.selfDriven !== false,
        overrideHours: num(cfg.world?.overrideHours, 3),
      },
      reminder: { enabled: cfg.reminder?.enabled !== false },
      stance: {
        enabled: cfg.stance?.enabled !== false,
        behavior: cfg.stance?.behavior !== false,
        tone: cfg.stance?.tone !== false,
        disclosure: cfg.stance?.disclosure !== false,
      },
      webRead: {
        enabled: cfg.webRead?.enabled !== false,
        robots: cfg.webRead?.robots !== false,
      },
      gateTopicFreshMin: num(cfg.gate?.topicFreshMin, 12),
      persona: String(cfg.persona ?? ''),
      origin: String(cfg.origin ?? ''),
    }
  },

  /**
   * 控制台：保存配置。白名单外的键直接忽略；persona/origin 走块字面量保住多行。
   * 写的是 config.override.yaml（YAML.parseDocument 保注释），lumi 那边 watchFile
   * 2 秒内热重载，不用重启 bot。
   */
  saveConsoleConfig (patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch 必须是对象')

    const file = path.join(this.dir, 'config.override.yaml')
    let doc
    try {
      doc = fs.existsSync(file)
        ? YAML.parseDocument(fs.readFileSync(file, 'utf8'))
        : new YAML.Document({})
      if (doc.errors?.length) throw new Error(doc.errors[0].message)
    } catch (err) {
      throw new Error(`config.override.yaml 解析失败，没敢动：${err.message}`)
    }

    const applied = []
    const skipped = []

    for (const [dot, raw] of Object.entries(patch)) {
      const type = this.constructor.CONSOLE_KEYS[dot]
      if (!type) { skipped.push(dot); continue }
      const keyPath = dot.split('.')
      let value
      if (type === 'bool') {
        value = raw === true || raw === 'true'
      } else if (type === 'int') {
        value = Math.round(Number(raw))
        if (!Number.isFinite(value)) { skipped.push(dot); continue }
      } else if (type === 'num' || type === 'ratio') {
        value = Number(raw)
        if (!Number.isFinite(value)) { skipped.push(dot); continue }
        if (type === 'ratio') value = Math.min(1, Math.max(0, value))
      } else {
        value = String(raw ?? '').trim().slice(0, 200)
      }
      if (!doc.has(keyPath[0]) || doc.get(keyPath[0]) === null) {
        doc.set(keyPath[0], doc.createNode({}))
      }
      doc.setIn(keyPath, value)
      applied.push(dot)
    }

    // persona / origin：多行长文本，块字面量保住换行
    for (const key of ['persona', 'origin']) {
      if (typeof patch[key] !== 'string') continue
      const node = doc.createNode(patch[key])
      try { node.type = 'BLOCK_LITERAL' } catch {}
      doc.setIn([key], node)
      applied.push(key)
    }

    if (!applied.length) return { ok: false, error: '没有可保存的配置项（键不在白名单里）' }
    const backup = this._commitOverride(doc)
    return { ok: true, applied, skipped, backup }
  },

  _commitOverride (doc) {
    const file = path.join(this.dir, 'config.override.yaml')
    let backup = ''
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      if (fs.existsSync(file)) {
        backup = `${file}.bak`
        fs.copyFileSync(file, backup)
      }
      const tmp = `${file}.tmp`
      // lineWidth: 0 必须留着：默认 80 列会把 `- { tag: primary, baseUrl: ... }` 这种
      // 内联端点拆成八行，改一次开关就把整个配置文件重排版一遍
      fs.writeFileSync(tmp, doc.toString({ lineWidth: 0 }), 'utf8')
      fs.renameSync(tmp, file)
    } catch (err) {
      throw new Error(`写入配置失败：${err.message}`)
    }
    this._cfgCache = null
    return backup
  },

  /**
   * 通用：把某个 id 加入 / 移出 config.override.yaml 里的一个数组配置键。
   * 四个开关共用：gate.users / gate.groups / proactive.groups / proactive.users。
   *   - 用 YAML Document 逐键改，不 parse→stringify，否则 persona 下面的注释全丢
   *   - tmp + rename 原子落盘，lumi 那边不会读到半截
   *   - 写完清掉 _cfgCache；lumi 的 core/config.js 用 watchFile 盯着这个文件，2 秒内自愈重载
   * @param {string[]} path  例如 ['proactive','groups']
   * @param {string} rawId
   * @param {boolean} enabled
   * @param {(s:string)=>string} [normalize] 群号需要带 @chatroom
   * @returns {{id:string, enabled:boolean, list:string[], backup:string}}
   */
  _toggleListKey (keyPath, rawId, enabled, normalize) {
    const id = normalize ? normalize(rawId) : String(rawId ?? '').trim()
    if (!id) throw new Error('缺少 id')

    const file = path.join(this.dir, 'config.override.yaml')
    let doc
    try {
      doc = fs.existsSync(file)
        ? YAML.parseDocument(fs.readFileSync(file, 'utf8'))
        : new YAML.Document({})
      if (doc.errors?.length) throw new Error(doc.errors[0].message)
    } catch (err) {
      throw new Error(`config.override.yaml 解析失败，没敢动：${err.message}`)
    }

    // 当前数组：override 里写过就听它的；没写过就继承 config.yaml 的默认白名单
    const node = doc.getIn(keyPath)
    const raw = node === undefined || node === null
      ? (this._cfg()[keyPath[0]]?.[keyPath[1]] ?? [])
      : (typeof node?.toJSON === 'function' ? node.toJSON() : node)
    const set = new Set((Array.isArray(raw) ? raw : []).map((x) => (normalize ? normalize(x) : String(x).trim())).filter(Boolean))

    if (enabled) set.add(id)
    else set.delete(id)
    const next = [...set]

    // 父级 map 可能压根不存在（override 只写了别的），补一个空 map 再塞键
    if (!doc.has(keyPath[0]) || doc.get(keyPath[0]) === null) {
      doc.set(keyPath[0], doc.createNode({}))
    }
    doc.setIn(keyPath, next)

    const backup = this._commitOverride(doc)
    return { id, enabled: !!enabled, list: next, backup }
  },

  setProactiveGroup (id, enabled) {
    return this._toggleListKey(['proactive', 'groups'], id, enabled, (s) => this._groupKey(s))
  },

  /** 好友 AI 开启 = 是否进私聊白名单（gate.users） */
  setGateUser (id, enabled) {
    return this._toggleListKey(['gate', 'users'], id, enabled)
  },

  /** 群 AI 开启 = 是否进群白名单（gate.groups） */
  setGateGroup (id, enabled) {
    return this._toggleListKey(['gate', 'groups'], id, enabled, (s) => this._groupKey(s))
  },

  /**
   * 好友主动开口开关。和群不同，私聊默认「所有人都在候选里」（历史行为），
   * 所以名单为空时视为全开；一旦你关掉/打开过某一个，名单就翻成显式白名单。
   * @returns {{id:string, enabled:boolean, list:string[], backup:string}}
   */
  setProactiveUser (id, enabled) {
    const wid = String(id ?? '').trim()
    if (!wid) throw new Error('缺少好友 id')

    const file = path.join(this.dir, 'config.override.yaml')
    let doc
    try {
      doc = fs.existsSync(file)
        ? YAML.parseDocument(fs.readFileSync(file, 'utf8'))
        : new YAML.Document({})
      if (doc.errors?.length) throw new Error(doc.errors[0].message)
    } catch (err) {
      throw new Error(`config.override.yaml 解析失败，没敢动：${err.message}`)
    }

    const node = doc.getIn(['proactive', 'users'])
    const raw = node === undefined || node === null
      ? (this._cfg().proactive?.users ?? [])
      : (typeof node?.toJSON === 'function' ? node.toJSON() : node)
    const list = (Array.isArray(raw) ? raw : []).map(String).filter(Boolean)
    const set = new Set(list)

    if (enabled) {
      set.add(wid)
    } else if (list.length === 0) {
      // 「全开」状态要关掉一个：把其余好友都列入白名单（除了它），语义翻成显式白名单
      for (const f of this._friends()) {
        const fid = String(f.id)
        if (fid && fid !== wid) set.add(fid)
      }
    } else {
      set.delete(wid)
    }
    const next = [...set]

    if (!doc.has('proactive') || doc.get('proactive') === null) {
      doc.set('proactive', doc.createNode({}))
    }
    doc.setIn(['proactive', 'users'], next)

    const backup = this._commitOverride(doc)
    return { id: wid, enabled: !!enabled, list: next, backup }
  },

  /**
   * 群话量档位（gate.groupTalk）：后台「群记忆」页调节某个群的随机翻牌倍率。
   * value = '安静' | '照旧' | '活跃' | '很活跃' | 0.3–3 的数字 | ''（清掉该群，恢复默认）
   *   - 只动 gate.groupTalk[群号]，其它配置原样保留（YAML Document，注释不丢）
   *   - 同群写成裸群号或带 @chatroom 的键都能识别，统一写成带 @chatroom 的形式
   *   - 「照旧」/空值 = 删掉该键（默认就是 ×1，不留冗余配置）
   *   - 她自己的 selfwill 生效时仍优先于这里（逻辑在 lumi/core/gate.js，后台不覆盖她）
   * @returns {{id:string, group:string, value:string|number|null, cleared:boolean, backup:string}}
   */
  setGroupTalk (rawId, value) {
    const id = String(rawId ?? '').trim().replace(/^group:/i, '')
    if (!id) throw new Error('缺少群号')
    const groupKey = this._groupKey(id)
    const num = groupKey.split('@')[0]

    const file = path.join(this.dir, 'config.override.yaml')
    let doc
    try {
      doc = fs.existsSync(file)
        ? YAML.parseDocument(fs.readFileSync(file, 'utf8'))
        : new YAML.Document({})
      if (doc.errors?.length) throw new Error(doc.errors[0].message)
    } catch (err) {
      throw new Error(`config.override.yaml 解析失败，没敢动：${err.message}`)
    }

    if (!doc.has('gate') || doc.get('gate') === null) doc.set('gate', doc.createNode({}))
    let mapNode = doc.getIn(['gate', 'groupTalk'])
    const mapJson = mapNode && typeof mapNode.toJSON === 'function' ? mapNode.toJSON() : mapNode
    if (!mapJson || typeof mapJson !== 'object' || Array.isArray(mapJson)) {
      doc.setIn(['gate', 'groupTalk'], doc.createNode({}))
      mapNode = doc.getIn(['gate', 'groupTalk'])
    }
    // 先删掉同群的旧键（可能是不带 @chatroom 的写法）
    const cur = typeof mapNode?.toJSON === 'function' ? mapNode.toJSON() : {}
    for (const k of Object.keys(cur || {})) {
      if (String(k).split('@')[0] === num) doc.deleteIn(['gate', 'groupTalk', k])
    }

    let saved = null
    const raw = typeof value === 'number' ? value : String(value ?? '').trim()
    if (raw !== '' && raw !== '照旧' && raw !== '默认') {
      if (typeof raw === 'number' || /^\d+(\.\d+)?$/.test(raw)) {
        const n = Number(raw)
        if (!Number.isFinite(n)) throw new Error('倍率不是数字')
        saved = Math.round(Math.min(TALK_MULT_MAX, Math.max(TALK_MULT_MIN, n)) * 100) / 100
        doc.setIn(['gate', 'groupTalk', groupKey], saved)
      } else if (Object.prototype.hasOwnProperty.call(TALK_LEVELS, raw)) {
        saved = raw
        doc.setIn(['gate', 'groupTalk', groupKey], raw)
      } else {
        throw new Error('认不出的档位：只支持 安静/照旧/活跃/很活跃 或 0.3–3 的倍率')
      }
    }

    const backup = this._commitOverride(doc)
    return { id: groupKey, group: num, value: saved, cleared: saved === null, backup }
  },

}

export default config
