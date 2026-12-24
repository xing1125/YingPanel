import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import {MAX_FACTS, MAX_LOOPS, GROUPS, STEPS, MAX_LEVEL, EXTS, DEFAULTS, isObj, merge, dayKey, pad2, dayKeyOf, growthSeries} from './utils.js'
// 唯一例外：衰减公式是零依赖纯函数，内核与后台必须同一份，否则面板会显示错值
// （和解账本就漂移过一次：后台按 1 天半衰期，内核按原半衰期再 ×0.3）。
// decay.js 不读盘、无状态，不引入双实例 / 循环依赖。
import {DAY_MS, grudgeLevel, lessonAlive, beliefWeight, beliefIdleDays, isShedding, factSquashed} from '../../../../../../lumi/core/decay.js'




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

/** 从 LumiData 拆出的「memory」模块：纯方法对象，用 mixin 装到 prototype */
export const memory = {

  /**
   * 日记（副库之一）：<dataDir>/diary.json → { days: [{day, label, text, at}] }
   *
   * 和摘要的分工：摘要写「那天跟谁聊了什么」，给别人看；日记写「我今天想到了什么」，
   * 第一人称，给她自己看。一天一条，keepDays 默认 3650（10 年），基本不轮转。
   * 写入是懒的：次日第一次活动才补写昨天，所以「昨天没聊够 minMessages 条」就没有那一天。
   */
  _diary(cfg, limit = 60) {
    const conf = cfg.diary ?? {}
    const db = this._readJson(path.join(this._dataDir(cfg), 'diary.json')) || {}
    const all = (Array.isArray(db.days) ? db.days : []).filter(
      (x) => x && x.day && typeof x.text === 'string' && x.text.trim()
    )

    // 新的在前：面板上第一眼该看到昨天写了什么
    const byAt = [...all].sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    const days = byAt.slice(0, Math.max(1, limit)).map((x) => ({
      day: String(x.day),
      label: String(x.label || ''),
      text: String(x.text),
      at: Number(x.at) || 0,
      chars: String(x.text).length,
    }))

    // day 是 YYYYMMDD，字典序就是时间序
    const keys = all.map((x) => String(x.day)).sort()
    const chars = all.reduce((n, x) => n + String(x.text).length, 0)
    return {
      enabled: conf.enabled !== false,
      minMessages: Number(conf.minMessages) || 6,
      injectDays: Number(conf.injectDays) || 2,
      keepDays: Number(conf.keepDays) || 365,
      total: all.length,
      from: keys[0] ?? '',
      to: keys[keys.length - 1] ?? '',
      chars,
      avgChars: all.length ? Math.round(chars / all.length) : 0,
      lastAt: Number(byAt[0]?.at) || 0,
      days,
    }
  },

  /**
   * 长期记忆（副库之二）：<dataDir>/longterm/<peer>.jsonl
   *   每条 {k, v, importance, reason, day, at}，reason ∈ evicted | dropped | pinned
   *   进来的是「事实卡上被顶掉 / 被荧 drop 的」和「主人钉住的备份」，只追加不删。
   *
   * 文件名是 profile 键（main 库里是 member:<群号>:<成员号> / private:<号>），
   * 但插件写了「只取最后 3000 行」，说明可能很大 —— 所以条数按换行数精确算，
   * reason 分布和样本只从尾部 192KB 里数，文件大了就标 sampled。
   */
  _longterm(cfg, { limit = 24, sample = 3 } = {}) {
    const conf = cfg.longterm ?? {}
    const dir = path.join(this._dataDir(cfg), 'longterm')
    let files = []
    try {
      files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))
    } catch {
      files = []
    }

    const all = []
    for (const name of files) {
      const file = path.join(dir, name)
      let stat
      try {
        stat = fs.statSync(file)
      } catch {
        continue
      }
      const key = name.replace(/\.jsonl$/, '')
      // 插件用 profile 键当文件名（member:<群号>:<成员号> / private:<号>）。
      // Windows 的文件名不许带冒号，插件若把分隔符换成 __ 也得照样认出来。
      const parts = key.replace(/__/g, ':').split(':')
      const scene = parts[0]
      const isGroup = scene === 'member'
      const id = isGroup ? String(parts[2] ?? '') : String(parts[1] ?? '')
      const gid = isGroup ? String(parts[1] ?? '') : ''
      const person = this._nameOf(cfg, id)

      const {rows, sampled} = this._jsonlTail(file)
      const good = rows.filter((r) => r && typeof r.v === 'string' && r.v)
      const reasons = {evicted: 0, dropped: 0, pinned: 0, other: 0}
      let lastAt = 0
      for (const r of good) {
        const why = String(r.reason || 'evicted')
        reasons[why in reasons ? why : 'other']++
        lastAt = Math.max(lastAt, Number(r.at) || 0)
      }
      const tail = good.slice(-Math.max(1, sample)).reverse()

      all.push({
        file: name,
        peer: parts.join(':'),
        scene: isGroup ? 'group' : 'private',
        id,
        groupId: gid,
        name: person,
        group: gid ? this._groupName(gid) : '',
        bytes: stat.size,
        rows: this._lineCount(file),
        counted: good.length,
        sampled,
        reasons,
        lastDay: tail[0]?.day ? String(tail[0].day) : '',
        lastAt: lastAt || stat.mtimeMs,
        sample: tail.map((r) => ({
          k: String(r.k || '其他'),
          v: String(r.v),
          importance: Number(r.importance) || 0,
          reason: String(r.reason || 'evicted'),
          day: String(r.day || ''),
          at: Number(r.at) || 0,
        })),
      })
    }

    all.sort((a, b) => b.lastAt - a.lastAt)

    const total = all.reduce((n, p) => n + p.rows, 0)
    const bytes = all.reduce((n, p) => n + p.bytes, 0)
    const reasons = {evicted: 0, dropped: 0, pinned: 0, other: 0}
    for (const p of all) for (const k of Object.keys(reasons)) reasons[k] += p.reasons[k]

    // 最近归档的几条，跨会话混排（自检页 / 副库页顶部用）
    const recent = []
    for (const p of all) {
      for (const s of p.sample) {
        recent.push({...s, peer: p.peer, name: p.name, group: p.group, scene: p.scene})
      }
    }
    recent.sort((a, b) => b.at - a.at)

    return {
      enabled: conf.enabled !== false,
      total,
      peers: all.length,
      bytes,
      reasons,
      // 条数按换行算（精确）；reason 分布取每个文件尾部，文件大了就是抽样
      sampled: all.some((p) => p.sampled),
      counted: all.reduce((n, p) => n + p.counted, 0),
      lastAt: recent[0]?.at ?? 0,
      files: all.slice(0, Math.max(1, limit)),
      recent: recent.slice(0, 8),
    }
  },

  /**
   * bot 眼里的好友与群，和白名单做对照。
   * 白名单里有、但 bot 列表里没有的（已删好友 / 已退群）也会出现在 notFound 里。
   */
  /**
   * 记忆体检：她到底记住了多少、卡在哪一步。
   *
   * 只读，不改任何数据。口径和插件侧一致：
   *   覆盖率 = 有事实/未完成/关系事件的人 ÷ profile.json 里出现过的所有人
   *   产出率 = 历史消息行数 ÷ 事实条数（"聊多少句才换来一条"）
   *   门槛   = 星图要有意义需要的事实数 / 天数 / 同一人的关联事实数
   */
  memoryHealth () {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const profile = this._readJson(path.join(dataDir, 'profile.json')) || {}

    let facts = 0
    let loops = 0
    let rel = 0
    let turns = 0
    let oldest = 0
    let factWithSource = 0
    let factUnverified = 0
    const kinds = new Map()
    const rows = []
    const recent = []
    const point = []

    for (const [peer, rec] of Object.entries(profile)) {
      const f = Array.isArray(rec?.facts) ? rec.facts : []
      const l = Array.isArray(rec?.loops) ? rec.loops : []
      const r = Array.isArray(rec?.rel) ? rec.rel : []
      facts += f.length
      loops += l.length
      rel += r.length
      turns += Number(rec?.turns) || 0

      for (const it of [...f, ...l, ...r]) {
        const at = Number(it?.at) || 0
        if (at && (!oldest || at < oldest)) oldest = at
      }
      for (const it of f) {
        const k = String(it?.k ?? '其他')
        kinds.set(k, (kinds.get(k) || 0) + 1)
      }

      for (const it of f) {
        const src = it?.src
        if (src && typeof src === 'object') {
          if (src.ok === true) factWithSource++
          else if (src.ok === false) factUnverified++
        }
        const at = Number(it?.at) || 0
        if (!at) continue
        point.push({
          k: String(it?.k ?? '其他'),
          // 首次出现：新版事实有 first；老数据只有「10月31日」这种日标签，按当年推
          born: Number(it?.first) || this._parseDayLabel(it?.t) || at,
          last: at,
          importance: Number(it?.importance) || 0.5,
          v: String(it?.v ?? ''),
        })
        recent.push({
          peer,
          name: this._peerName(peer),
          k: String(it?.k ?? '其他'),
          v: String(it?.v ?? ''),
          t: String(it?.t ?? ''),
          at,
        })
      }

      if (f.length || l.length || r.length) {
        rows.push({
          peer,
          name: this._peerName(peer),
          facts: f.length,
          loops: l.length,
          rel: r.length,
          lastAt: Math.max(0, ...f.map((x) => Number(x?.at) || 0)),
        })
      }
    }
    rows.sort((a, b) => b.facts - a.facts || b.lastAt - a.lastAt)

    // 消息总量只数行，不解析——数据可能正在被写，解析到半行会整天飘。
    // 前端 10 秒轮一次，这里不能每次都把几十个会话文件全读一遍，缓存 60 秒。
    // 消息数不需要 10 秒级的新鲜度，事实数需要。
    let messages = 0
    if (this._msgCache && Date.now() - this._msgCache.at < 60000) {
      messages = this._msgCache.total
    } else {
      try {
        const dir = this._historyDir(cfg)
        for (const name of fs.readdirSync(dir)) {
          if (name.endsWith('.jsonl')) messages += this._lineCount(path.join(dir, name))
        }
      } catch { /* 目录不存在就是 0 */ }
      this._msgCache = { at: Date.now(), total: messages }
    }

    // 原话层 + 抽取健康：这部分和 profile 是两条链，
    // 面板要能回答“她攒了多少可回查的原话、抽取有没有空转、事实有没有出处”。
    let evidence = this._evidenceCache
    if (!evidence || Date.now() - (Number(evidence.at) || 0) > 60000) {
      let rawSessions = 0
      let rawMessages = 0
      let rawBytes = 0
      try {
        const dir = path.join(dataDir, 'raw')
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.jsonl')) continue
          const file = path.join(dir, name)
          rawSessions++
          rawMessages += this._lineCount(file)
          rawBytes += fs.statSync(file).size
        }
      } catch { /* 原话层还没建就是 0 */ }

      let logTotal = 0
      let logEmpty = 0
      try {
        const file = path.join(dataDir, 'memory-log.jsonl')
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          const s = line.trim()
          if (!s) continue
          logTotal++
          try {
            const rec = JSON.parse(s)
            if (!['keep', 'loops', 'rel', 'closed'].some((k) => Array.isArray(rec?.[k]) && rec[k].length)) logEmpty++
          } catch { logEmpty++ }
        }
      } catch { /* 没有日志就是 0 */ }

      evidence = {
        at: Date.now(),
        raw: { sessions: rawSessions, messages: rawMessages, bytes: rawBytes },
        extract: {
          logTotal,
          empty: logEmpty,
          emptyRate: logTotal ? Math.round((logEmpty / logTotal) * 1000) / 10 : 0,
        },
      }
      this._evidenceCache = evidence
    }

    let groupDigests = 0
    try {
      const db = this._readJson(path.join(dataDir, 'digests.json')) || {}
      groupDigests = Object.keys(db).filter((k) => k.startsWith('group:') && (db[k]?.days || []).length).length
    } catch { /* 读不到就是 0 */ }

    // 用量与主动性：直接复用已有的两个读取器，不重写一遍
    const usage = this._usage(cfg)
    const pro = this._proactive(cfg)
    const proRaw = this._readJson(path.join(dataDir, 'proactive.json')) || {}
    const roll = proRaw.lastRoll && typeof proRaw.lastRoll === 'object' ? proRaw.lastRoll : null

    const totalPeers = Object.keys(profile).length
    // 旧结构（member:群:uid / private:uid）还没迁移时，同一个人会出现两行。
    // 面板不去猜着折叠（那套规则在插件里），只把这件事说出来，让人去跑迁移。
    const legacyKeys = Object.keys(profile).filter((k) => !k.startsWith('person:'))
    const withMemory = rows.length
    const days = oldest ? Math.max(1, Math.round((Date.now() - oldest) / 86400000)) : 0

    return {
      at: Date.now(),
      peers: {
        total: totalPeers,
        withMemory,
        empty: totalPeers - withMemory,
        pct: totalPeers ? Math.round((withMemory / totalPeers) * 1000) / 10 : 0,
      },
      facts: {
        total: facts,
        avgPerPeer: withMemory ? Math.round((facts / withMemory) * 10) / 10 : 0,
      },
      loops: { total: loops },
      rel: { total: rel },
      turns,
      messages: {
        total: messages,
        perFact: facts ? Math.round(messages / facts) : 0,
      },
      // 原话层与证据健康：不替代 facts/loops，只回答“记忆有没有料、有没有出处”。
      evidence: {
        ...evidence,
        source: {
          withSource: factWithSource,
          unverified: factUnverified,
          rate: facts ? Math.round((factWithSource / facts) * 1000) / 10 : 0,
        },
        groups: { digests: groupDigests },
      },
      spend: {
        days: usage.days,
        today: {
          tokens: usage.used,
          calls: usage.calls,
          limit: usage.limit,
          ratio: usage.ratio,
          mode: usage.mode,
        },
        models: usage.models.slice(0, 4),
        proactive: {
          enabled: pro.enabled,
          sent: pro.sent,
          dailyMax: pro.dailyMax,
          lastAt: pro.lastAt,
          lastName: pro.lastName,
          lastPeer: pro.lastPeer,
          // 最近一次骰子的判定与落空原因，是"她为什么没开口"最直接的证据
          roll: roll
            ? { at: Number(roll.at) || 0, hit: !!roll.hit, drop: String(roll.drop ?? '') }
            : null,
        },
      },
      legacy: {
        keys: legacyKeys.length,
        // 迁移后能合并掉多少张卡
        merged: legacyKeys.length - new Set(legacyKeys.map((k) => k.split(':').pop())).size,
      },
      days,
      perDay: days ? Math.round((facts / days) * 10) / 10 : 0,
      kinds: [...kinds.entries()]
        .map(([k, n]) => ({ k, n }))
        .sort((a, b) => b.n - a.n),
      threshold: {
        // 自检目标可在控制台改（config.override.yaml 的 targets.facts / targets.days）
        facts: { now: facts, target: Math.max(1, Number(this._cfg().targets?.facts) || 60) },
        days: { now: days, target: Math.max(1, Number(this._cfg().targets?.days) || 30) },
        // 同一人的"关联事实"= 事件↔事件那种边，不是同好。插件侧还没有这个概念，先记 0
        linked: { now: 0, target: 3 },
      },
      rows,
      recent: recent.sort((a, b) => b.at - a.at).slice(0, 4),
      growth: growthSeries(point),
      // 快沉底的：重要度低 + 很久没被提到。不猜"半衰期"，只报事实
      fading: [...point]
        .sort((a, b) => a.importance - b.importance || a.last - b.last)
        .slice(0, 4)
        .map((p) => ({
          k: p.k,
          v: p.v,
          importance: p.importance,
          days: Math.max(0, Math.round((Date.now() - p.last) / 86400000)),
        })),
    }
  },

  /**
   * 群记忆总览。只读。
   *
   * 以原话层 raw/ 为主、history/ 补旧数据，按群汇总：
   *   原话条数、活跃发言人、最近活跃、日摘要覆盖、缺口。
   * 这是“群记忆”单独一栏的数据源，不把群记忆塞进个人事实卡。
   */
  /** 「拿不准就问主人」待确认队列（2026-12-23 Phase1）：dataDir/questions.json */
  questions ({ status = 'open', limit = 50 } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const j = this._readJson(path.join(dataDir, 'questions.json')) || {}
    const items = Array.isArray(j.items) ? j.items : []
    const open = items.filter((x) => x?.status === 'open').length
    const rows = items
      .filter((x) => !status || x.status === status)
      .slice(-Math.max(1, Math.min(200, Number(limit) || 50)))
      .reverse()
    return { open, total: items.length, items: rows }
  },

  /** 每日体检日报（2026-12-24）：dataDir/health-report.jsonl 最近 N 份（只读） */
  healthReport ({ limit = 7 } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const lim = Math.max(1, Math.min(20, Number(limit) || 7))
    let rows = []
    try {
      const txt = fs.readFileSync(path.join(dataDir, 'health-report.jsonl'), 'utf8')
      rows = txt.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { /* 还没生成 */ }
    return { total: rows.length, items: rows.slice(-lim).reverse() }
  },

  /** learn 换模型 replay（2026-12-24）：dataDir/learn-replay.jsonl 最近 N 次（只读） */
  learnReplay ({ limit = 4 } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const lim = Math.max(1, Math.min(20, Number(limit) || 4))
    let rows = []
    try {
      const txt = fs.readFileSync(path.join(dataDir, 'learn-replay.jsonl'), 'utf8')
      rows = txt.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { /* 还没跑过 */ }
    return { total: rows.length, items: rows.slice(-lim).reverse() }
  },

  /** 老师主动消息审计（2026-12-24）：dataDir/proactive-audit.jsonl 最近 N 次（只读） */
  proactiveAudit ({ limit = 4 } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const lim = Math.max(1, Math.min(20, Number(limit) || 4))
    let rows = []
    try {
      const txt = fs.readFileSync(path.join(dataDir, 'proactive-audit.jsonl'), 'utf8')
      rows = txt.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { /* 还没跑过 */ }
    return { total: rows.length, items: rows.slice(-lim).reverse() }
  },

  /** 老师记忆审计（2026-12-24）：dataDir/teacher-audit.jsonl 最近 N 次（只读） */
  teacherAudit ({ limit = 6 } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const lim = Math.max(1, Math.min(20, Number(limit) || 6))
    let rows = []
    try {
      const txt = fs.readFileSync(path.join(dataDir, 'teacher-audit.jsonl'), 'utf8')
      rows = txt.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    } catch { /* 还没跑过 */ }
    return { total: rows.length, items: rows.slice(-lim).reverse() }
  },

  /**
   * 记忆注入可视化（2026-12-24 Phase3）：读 recall-log.jsonl 最近 N 轮——
   * 这一轮 prompt 里带进了哪些块（recall/timeline/mood/watch…）、哪些块被预算裁了。
   */
  injectionLog ({ limit = 8, peer = '' } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const lim = Math.max(1, Math.min(30, Number(limit) || 8))
    let rows = []
    try {
      const txt = fs.readFileSync(path.join(dataDir, 'recall-log.jsonl'), 'utf8')
      for (const line of txt.split('\n')) {
        if (!line) continue
        let j = null
        try { j = JSON.parse(line) } catch { continue }
        if (!j || !j.at) continue
        if (peer && String(j.peer) !== String(peer)) continue
        const blocks = Array.isArray(j.blocks) ? j.blocks : []
        const budget = Array.isArray(j.budget) ? j.budget : []
        rows.push({
          at: Number(j.at) || 0,
          peer: String(j.peer || ''),
          scene: String(j.scene || ''),
          q: String(j.q || '').slice(0, 28),
          kept: blocks.filter((b) => Number(b?.after || 0) > 0).map((b) => ({ name: String(b.name || ''), len: Number(b.after) || 0 })),
          cuts: budget.filter((b) => b?.cut === true).map((b) => ({ name: String(b.name || ''), len: Number(b.len) || 0, kept: Number(b.kept) || 0 })),
          budgetLen: budget.reduce((a, b) => a + (Number(b?.kept) || 0), 0)
        })
      }
    } catch { /* 没有日志 */ }
    const total = rows.length
    return { total, items: rows.slice(-lim).reverse() }
  },

  /**
   * 主动消息质量（2026-12-24 Phase2）：proactive-sent.jsonl 里每条主动消息发出后，
   * windowMin（默认 60）分钟内对方/群里有没有人说话 = 有人理；按 kind/peer 汇总回复率。
   */
  proactiveQuality ({ days = 14, windowMin = 60 } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const now = Date.now()
    const dN = Math.max(1, Math.min(60, Number(days) || 14))
    const wN = Math.max(5, Math.min(240, Number(windowMin) || 60))
    const winMs = wN * 60000
    const from = now - dN * 86400000
    const sent = []
    try {
      const txt = fs.readFileSync(path.join(dataDir, 'proactive-sent.jsonl'), 'utf8')
      for (const line of txt.split('\n')) {
        if (!line) continue
        try { const r = JSON.parse(line); if (r && r.at && r.peer) sent.push(r) } catch { /* 跳过坏行 */ }
      }
    } catch { /* 没有发送记录 */ }
    const recent = sent.filter((r) => Number(r.at) >= from).sort((a, b) => Number(a.at) - Number(b.at))

    const userTimes = new Map()
    try {
      const dir = this._historyDir(cfg)
      for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
        let rows = []
        try {
          rows = fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean).map((x) => {
            try { return JSON.parse(x) } catch { return null }
          }).filter(Boolean)
        } catch { continue }
        for (const r of rows) {
          if (!r || r.role !== 'user' || !r.peer || !r.t) continue
          const k = String(r.peer)
          let arr = userTimes.get(k)
          if (!arr) { arr = []; userTimes.set(k, arr) }
          arr.push(Number(r.t))
        }
      }
    } catch { /* 没有历史 */ }
    for (const arr of userTimes.values()) arr.sort((a, b) => a - b)

    const byKind = {}
    const byPeer = {}
    let repliedN = 0
    const rows = []
    for (const r of recent) {
      const at = Number(r.at)
      const arr = userTimes.get(String(r.peer)) || []
      let lo = 0; let hi = arr.length
      while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= at) lo = mid + 1; else hi = mid }
      const next = arr[lo]
      const replied = next != null && next - at <= winMs
      if (replied) repliedN++
      const kind = String(r.kind || 'topic')
      const k = byKind[kind] ?? (byKind[kind] = { kind, sent: 0, replied: 0 })
      k.sent++; if (replied) k.replied++
      const pk = String(r.peer)
      const p = byPeer[pk] ?? (byPeer[pk] = { peer: pk, sent: 0, replied: 0 })
      p.sent++; if (replied) p.replied++
      rows.push({ at, peer: pk, kind, replied, waitMin: replied ? Math.round((next - at) / 60000) : null, text: String(r.text || '').slice(0, 60) })
    }
    const rate = (x) => (x.sent > 0 ? Math.round((x.replied / x.sent) * 1000) / 1000 : null)
    for (const x of Object.values(byKind)) x.rate = rate(x)
    for (const x of Object.values(byPeer)) x.rate = rate(x)
    return {
      days: dN,
      windowMin: wN,
      now,
      total: recent.length,
      replied: repliedN,
      rate: recent.length ? Math.round((repliedN / recent.length) * 1000) / 1000 : null,
      byKind: Object.values(byKind).sort((a, b) => b.sent - a.sent),
      byPeer: Object.values(byPeer).sort((a, b) => b.sent - a.sent).slice(0, 12),
      recent: rows.slice(-12).reverse()
    }
  },

  /**
   * 群话量档位建议（2026-12-24 Phase2）：翻牌（sample）后 10 分钟内有没有人接话。
   * 数据：talk-stats.json 近 7 天 { sample, engaged }；样本 ≥8 才给建议，否则「样本不足」。
   */
  talkAdvice ({ days = 7 } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const ts = this._readJson(path.join(dataDir, 'talk-stats.json')) || {}
    const win = Math.max(1, Math.min(14, Number(days) || 7))
    const dk = (t) => { const d = new Date(t); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` }
    const now = Date.now()
    const from = dk(now - (win - 1) * 86400000)
    const agg = {}
    for (const [num, dmap] of Object.entries(ts.days || {})) {
      const a = agg[num] ?? (agg[num] = { sample: 0, engaged: 0, total: 0, activeDays: 0 })
      for (const [day, r] of Object.entries(dmap || {})) {
        if (day < from) continue
        a.activeDays++
        a.sample += Number(r?.sample || 0)
        a.engaged += Number(r?.engaged || 0)
        a.total += Number(r?.total || 0)
      }
    }
    const TALK_LEVELS = { 安静: 0.6, 照旧: 1, 活跃: 1.6, 很活跃: 2.2 }
    const gateCfg = cfg && cfg.gate && typeof cfg.gate === 'object' ? cfg.gate : {}
    const talkMap = gateCfg.groupTalk && typeof gateCfg.groupTalk === 'object' ? gateCfg.groupTalk : {}
    const selfDb = this._readJson(path.join(dataDir, 'self-will.json')) || {}
    const out = {}
    for (const [num, a] of Object.entries(agg)) {
      let curLevel = '照旧'
      for (const [k, v] of Object.entries(talkMap)) {
        if (String(k).split('@')[0] !== num) continue
        if (typeof v === 'number') curLevel = '自定义'
        else { const nm = String(v ?? '').trim(); curLevel = TALK_LEVELS[nm] != null ? nm : '照旧' }
        break
      }
      const swRec = selfDb[`${num}@chatroom`] || selfDb[num] || null
      const swActive = Boolean(swRec && now < Number(swRec.until || 0))
      const rate = a.sample > 0 ? a.engaged / a.sample : null
      const enough = a.sample >= 8
      let suggested = null
      let reason = ''
      if (!enough) {
        reason = `翻牌样本不足（${a.sample}/8）`
      } else if (rate < 0.15) { suggested = '安静'; reason = `接话率 ${(rate * 100).toFixed(0)}% 偏低，少开口` } else if (rate < 0.35) { suggested = '照旧'; reason = `接话率 ${(rate * 100).toFixed(0)}%，保持默认` } else if (rate < 0.55) { suggested = '活跃'; reason = `接话率 ${(rate * 100).toFixed(0)}%，可适当多翻牌` } else { suggested = '很活跃'; reason = `接话率 ${(rate * 100).toFixed(0)}%，大家愿意接话` }
      out[`group:${num}@chatroom`] = {
        num,
        days: win,
        sample: a.sample,
        engaged: a.engaged,
        total: a.total,
        activeDays: a.activeDays,
        rate: rate == null ? null : Math.round(rate * 1000) / 1000,
        enough,
        current: { level: curLevel, factor: TALK_LEVELS[curLevel] ?? 1, selfActive: swActive, selfChoice: swActive ? String(swRec.choice || '照旧') : '' },
        suggested: suggested ? { level: suggested, factor: TALK_LEVELS[suggested] } : null,
        reason
      }
    }
    return { days: win, now, groups: out }
  },

  /** 事实冲突 / 知识更新列表（2026-12-23 Phase1 尾巴）：profile.json 的 conflicts / updates */
  factIssues ({ limit = 30 } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const pf = this._readJson(path.join(dataDir, 'profile.json')) || {}
    const conflicts = []
    const updates = []
    for (const [peer, rec] of Object.entries(pf)) {
      if (!rec || typeof rec !== 'object') continue
      for (const c of (Array.isArray(rec.conflicts) ? rec.conflicts : [])) {
        conflicts.push({ peer, k: String(c?.k ?? ''), a: String(c?.a ?? ''), b: String(c?.b ?? ''), at: Number(c?.at) || 0, reason: String(c?.reason || '') })
      }
      for (const u of (Array.isArray(rec.updates) ? rec.updates : [])) {
        updates.push({ peer, k: String(u?.k ?? ''), from: String(u?.from ?? ''), to: String(u?.to ?? ''), at: Number(u?.at) || 0 })
      }
    }
    conflicts.sort((x, y) => (y.at || 0) - (x.at || 0))
    updates.sort((x, y) => (y.at || 0) - (x.at || 0))
    const dg = this._readJson(path.join(dataDir, 'digests.json')) || {}
    let digestLow = 0
    let digestTotal = 0
    for (const rec of Object.values(dg)) {
      for (const d of (Array.isArray(rec?.days) ? rec.days : [])) {
        if (!d?.text) continue
        digestTotal++
        if (d.audit && d.audit.ok === false && !d.audit.fallback) digestLow++
      }
    }
    const lim = Math.max(1, Math.min(100, Number(limit) || 30))
    return {
      conflicts: conflicts.slice(0, lim),
      updates: updates.slice(0, 12),
      conflictTotal: conflicts.length,
      updateTotal: updates.length,
      digestLow,
      digestTotal
    }
  },

  memoryGroups () {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const digests = this._readJson(path.join(dataDir, 'digests.json')) || {}
    const safe = (x) => String(x).replace(/[^a-zA-Z0-9_-]/g, '_')
    const dirs = [path.join(dataDir, 'raw'), this._historyDir(cfg)]
    const byPeer = new Map()

    const addRows = (peer, rows, source) => {
      if (!String(peer).startsWith('group:')) return
      let item = byPeer.get(peer)
      if (!item) {
        item = {
          peer,
          name: this._peerName(peer).replace(/@chatroom/g, ''),
          rawMessages: 0,
          historyMessages: 0,
          speakers: new Map(),
          firstAt: 0,
          lastAt: 0,
          bytes: 0,
          seen: new Set(),
          sources: new Set()
        }
        byPeer.set(peer, item)
      }
      item.sources.add(source)
      for (const r of rows) {
        const text = String(r?.text ?? '').trim()
        if (!text || !['user', 'assistant'].includes(r.role)) continue
        const key = `${r.role}|${Number(r.t) || 0}|${text.slice(0, 40)}`
        if (item.seen.has(key)) continue
        item.seen.add(key)
        if (source === 'raw') item.rawMessages++
        else item.historyMessages++
        const t = Number(r.t) || 0
        if (t) {
          item.firstAt = item.firstAt ? Math.min(item.firstAt, t) : t
          item.lastAt = Math.max(item.lastAt, t)
        }
        if (r.role === 'user') {
          const who = String(r.sender || r.uid || '').trim() || '未知'
          item.speakers.set(who, (item.speakers.get(who) || 0) + 1)
        }
      }
    }

    for (const dir of dirs) {
      let names = []
      try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')) } catch { names = [] }
      for (const name of names) {
        const file = path.join(dir, name)
        let rows = []
        try {
          rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
            try { return JSON.parse(line) } catch { return null }
          }).filter(Boolean)
        } catch { continue }
        const peer = String(rows.find((r) => r?.peer)?.peer || '')
        if (!peer.startsWith('group:')) continue
        addRows(peer, rows, dir === dirs[0] ? 'raw' : 'history')
        if (dir === dirs[0]) {
          const it = byPeer.get(peer)
          try { it.bytes += fs.statSync(file).size } catch { /* 忽略 */ }
        }
      }
    }

    const now = Date.now()
    // 2026-12-23：群话量（群档位 + 她自定的 selfwill）与今日唤醒归因（gate-stats.json）。
    const gateCfg = cfg && cfg.gate && typeof cfg.gate === 'object' ? cfg.gate : {}
    const talkMap = gateCfg.groupTalk && typeof gateCfg.groupTalk === 'object' ? gateCfg.groupTalk : {}
    const TALK_LEVELS = { 安静: 0.6, 照旧: 1, 活跃: 1.6, 很活跃: 2.2 }
    const selfDb = this._readJson(path.join(dataDir, 'self-will.json')) || {}
    const gs = this._readJson(path.join(dataDir, 'gate-stats.json')) || {}
    const nowD = new Date(now)
    const todayStr = nowD.getFullYear() + '-' + String(nowD.getMonth() + 1).padStart(2, '0') + '-' + String(nowD.getDate()).padStart(2, '0')
    const wakeToday = String(gs.day || '') === todayStr && gs.groups && typeof gs.groups === 'object' ? gs.groups : {}
    const groups = [...byPeer.values()].map((it) => {
      const d = digests[it.peer]?.days
      const digestDays = Array.isArray(d) ? d.filter((x) => x?.text).length : 0
      const lastDigest = Array.isArray(d) && d.length ? d[d.length - 1] : null
      const top = [...it.speakers.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name, n]) => ({ name, n }))
      const gaps = []
      if (!it.rawMessages) gaps.push('no_raw')
      if (!digestDays) gaps.push('no_digest')
      if (it.lastAt && now - it.lastAt > 7 * 86400000) gaps.push('stale_7d')
      if (!it.speakers.size) gaps.push('no_speaker')
      // 话量：她自己定过（selfwill）就显示她的；没定过显示群档位（gate.groupTalk）；都没有=照旧。
      const num = String(it.peer).replace(/^group:/, '').split('@')[0]
      const swKey = String(it.peer).replace(/^group:/, '')
      const swRec = selfDb[swKey] || selfDb[num] || null
      const swActive = Boolean(swRec && now < Number(swRec.until || 0))
      let cfgTalk = null
      for (const [k, v] of Object.entries(talkMap)) {
        if (String(k).split('@')[0] !== num) continue
        if (typeof v === 'number' && Number.isFinite(v)) cfgTalk = { level: '自定义', factor: Math.max(0.3, Math.min(3, v)) }
        else {
          const nm = String(v ?? '').trim()
          cfgTalk = { level: TALK_LEVELS[nm] != null ? nm : '照旧', factor: TALK_LEVELS[nm] || 1 }
        }
        break
      }
      const talk = swActive
        ? { source: 'self', level: String(swRec.choice || '照旧'), factor: Number(swRec.mult) || 1, until: Number(swRec.until) || 0 }
        : cfgTalk
          ? { source: 'group', level: cfgTalk.level, factor: cfgTalk.factor }
          : { source: 'default', level: '照旧', factor: 1 }
      if (swActive) talk.configured = cfgTalk || null
      // 2026-12-23：群记忆页的档位调节需要知道「群档位现在配的是什么」（不论她是否在生效）
      talk.groupSetting = cfgTalk ? { level: cfgTalk.level, factor: cfgTalk.factor } : null
      if (swRec && !swActive) talk.selfExpired = { choice: String(swRec.choice || ''), until: Number(swRec.until) || 0 }
      const w = wakeToday[num]
      const wake = w ? { total: Number(w.total) || 0, wake: Number(w.wake) || 0, byReason: w.byReason || {} } : null
      return {
        peer: it.peer,
        name: it.name,
        rawMessages: it.rawMessages,
        historyMessages: it.historyMessages,
        bytes: it.bytes,
        speakers: it.speakers.size,
        top,
        firstAt: it.firstAt,
        lastAt: it.lastAt,
        digestDays,
        lastDigestLabel: String(lastDigest?.label || ''),
        lastDigestDay: String(lastDigest?.day || ''),
        lastDigestText: String(lastDigest?.text || '').slice(0, 90),
        lastDigestAudit: lastDigest?.audit || null,
        gaps,
        talk,
        wake,
        sources: [...it.sources]
      }
    }).sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))

    return {
      at: now,
      summary: {
        total: groups.length,
        withRaw: groups.filter((g) => g.rawMessages > 0).length,
        withDigest: groups.filter((g) => g.digestDays > 0).length,
        gaps: groups.filter((g) => g.gaps.length).length
      },
      groups
    }
  },

  /**
   * 对话质量采样（只读）：从 bot 写的 quality.jsonl 聚合硬信号。
   * 后台不参与判定，只做统计展示——判定逻辑在 core/quality.js。
   */
  memoryQuality () {
    const dir = this._dataDir(this._cfg())
    let rows = []
    try {
      rows = fs.readFileSync(path.join(dir, 'quality.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l) } catch { return null }
      }).filter(Boolean)
    } catch { /* 没有采样文件不算错，继续读关系事件 */ }
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000
    rows = rows.filter((r) => Number(r?.t) >= cutoff)
    const cnt = (k) => rows.filter((r) => r[k] === true).length
    const byQ = new Map()
    for (const r of rows) {
      const k = String(r.qhash ?? '')
      if (!k) continue
      if (!byQ.has(k)) byQ.set(k, [])
      byQ.get(k).push(r)
    }
    const repeated = [...byQ.entries()]
      .filter(([, v]) => v.length >= 2)
      .map(([k, v]) => ({ qhash: k, n: v.length, spread: new Set(v.map((r) => r.answer)).size, last: Math.max(...v.map((r) => Number(r.t) || 0)) }))
      .sort((a, b) => b.n - a.n || b.spread - a.spread)
      .slice(0, 20)
    // 关系跃迁事件（独立文件，与质量采样无关，但同页展示省一个 tab）
    let relation = []
    try {
      relation = fs.readFileSync(path.join(dir, 'relation-story.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l) } catch { return null }
      }).filter(Boolean).filter((r) => Number(r?.t) >= Date.now() - 90 * 24 * 3600 * 1000).reverse().slice(0, 40)
    } catch {}

    // 失败流水（独立文件）：她想说但没说/出错降级的事件
    let failures = []
    try {
      failures = fs.readFileSync(path.join(dir, 'failure-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => {
        try { return JSON.parse(l) } catch { return null }
      }).filter(Boolean).filter((r) => Number(r?.t) >= Date.now() - 30 * 24 * 3600 * 1000).reverse().slice(0, 60)
    } catch {}

    // ── 2026-12-04：记仇账本 / 看法（会变的）/ 通道健康 / 自检（全部只读）──
    // 数据形态跟 core/grudge.js、core/beliefs.js、core/trial.js 对齐，
    // 衰减与三档判定在这里重算（YingPanel 进程读不到 lumi 的模块，只读文件）。
    const extras = this._lumiExtras(dir)

    // ── 成长曲线（2026-12-06）：本周 vs 上周的信号率对比 ──
    // "学了"不等于"改了"。学习的最终证据只能是行为变化：套话率/过短率/复读率随时间下降。
    // 与 core/quality.js 的 summary.trend 同口径（YingPanel 进程读不到 lumi 模块，这里重算）。
    const nowT = Date.now()
    const rateOf = (rs) => {
      const m = rs.length
      if (!m) return null
      return {
        total: m,
        clicheRate: Math.round(rs.filter((x) => x.cliche === true).length / m * 1000) / 1000,
        shortRate: Math.round(rs.filter((x) => x.tooShort === true).length / m * 1000) / 1000,
        repeatRate: Math.round(rs.filter((x) => x.repeat === true).length / m * 1000) / 1000,
      }
    }
    const trend = {
      thisWeek: rateOf(rows.filter((r) => Number(r.t) >= nowT - 7 * 24 * 3600 * 1000)),
      lastWeek: rateOf(rows.filter((r) => Number(r.t) >= nowT - 14 * 24 * 3600 * 1000 && Number(r.t) < nowT - 7 * 24 * 3600 * 1000)),
    }

    // ── B站足迹（2026-12-08）：她在评论区说过什么、有没有人回她/@她、@别人功能跑没跑 ──
    // 数据源：bili-comment.json（biliComment 模块写的发送记录，带 bvid）+ bili-echo.jsonl
    // （biliAt 写的"被看见"流水）+ bili-at.json（@别人 的自动状态）。
    // 主人诉求：「账号上看不到她任何评论」——B站主页确实不显示评论历史，这里给她建一份。
    const bili = (() => {
      try {
        const cdb = this._readJson(path.join(dir, 'bili-comment.json')) || {}
        const sent = (Array.isArray(cdb.sent) ? cdb.sent : [])
          .filter((x) => x && x.text)
          .sort((a, b) => Number(b.at) - Number(a.at))
          .slice(0, 40)
          .map((x) => ({
            at: Number(x.at) || 0,
            title: String(x.title || '').slice(0, 40),
            text: String(x.text || '').slice(0, 120),
            bvid: String(x.bvid || ''),
            url: x.bvid ? `https://www.bilibili.com/video/${x.bvid}` : '',
            state: String(x.state || x.result || '')
          }))
        let echo = []
        try {
          echo = fs.readFileSync(path.join(dir, 'bili-echo.jsonl'), 'utf8').trim().split('\n').filter(Boolean)
            .map((l) => { try { return JSON.parse(l) } catch { return null } })
            .filter(Boolean).slice(-30).reverse()
            .map((x) => ({ at: Number(x.t) || 0, kind: String(x.kind || ''), text: String(x.text || '').slice(0, 100), from: String(x.from || x.user || '') }))
        } catch { echo = [] }
        const atDb = this._readJson(path.join(dir, 'bili-at.json')) || {}
        return {
          sent,
          echo,
          at: {
            day: String(atDb.day || ''),
            auto: Number(atDb.auto) || 0,
            draft: Number(atDb.draft) || 0,
            lastAutoAt: Number(atDb.lastAutoAt) || 0
          }
        }
      } catch { return { sent: [], echo: [], at: { auto: 0, draft: 0 } } }
    })()

    return {
      total: rows.length,
      tooShort: cnt('tooShort'),
      cliche: cnt('cliche'),
      repeat: cnt('repeat'),
      driftRisk: repeated.filter((x) => x.spread >= 2).length,
      repeated,
      recent: rows.slice(-80).reverse(),
      relation,
      failures,
      days: 7,
      trend,
      bili,
      ...extras,
    }
  },

  /**
   * 内核新机制的只读视图（2026-12-04）。
   * 跟 sync_lumi.py 同一条边界：只导出计数、分数、≤40 字片段，不读聊天原文与日记正文。
   * 衰减公式统一走 core/decay.js，与内核同一份实现，不再两边各算各的。
   */
  _lumiExtras (dir) {
    const read = (f, fb) => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { return fb }
    }
    const now = Date.now()
    const DAY = DAY_MS

    // 昵称映射（grudge/trial 的 key 是 uid，页面上要给人话）
    const namesMap = {}
    try {
      const nm = read('names.json', {})
      for (const [uid, v] of Object.entries(nm ?? {})) namesMap[uid] = String(v?.nick ?? '')
    } catch { /* 没有昵称表就显示 id */ }

    // 记仇账本：level 是写入值，按半衰期（90/30/10/3 天）算到当前；和解后 ×0.3 且衰减快十倍
    const grudge = []
    const gd = read('grudge.json', {})
    for (const [who, rec] of Object.entries(gd)) {
      if (String(who).startsWith('_')) continue
      const l = Number(rec?.level) || 0
      const days = Math.max(0, (now - Number(rec?.at ?? now)) / DAY)
      // 跟内核 levelOf 同一份（含和解后 ×0.3），不再本地内联
      const level = grudgeLevel(rec, now)
      grudge.push({
        who,
        name: namesMap[who] || who,
        level: Number(level.toFixed(3)),
        peak: Number(rec?.peak) || 0,
        what: String(rec?.what ?? '').slice(0, 30),
        hits: Number(rec?.hits) || 0,
        days: Math.round(days),
        forgiven: rec?.forgiven === true,
        apologies: Array.isArray(rec?.apologies) ? rec.apologies.slice(-3) : [],
      })
    }
    grudge.sort((a, b) => b.level - a.level)

    // 道歉教训库（2026-12-04）：主人点破过的"这种道歉不算真心"。
    // 跟 core/grudge.js 同一套衰减：半年减半、一年失效（只展示有效罚值）。
    const lessons = []
    for (const [i, L] of (Array.isArray(gd._lessons) ? gd._lessons : []).entries()) {
      const alive = lessonAlive(L?.at, now)
      if (!alive) continue                              // 一年后不再压人，不展示
      const { ageDays, decay } = alive
      const penalty = (Number(L?.penalty) || 0.35) * decay
      let who = String(L?.who ?? '')
      if (who) who = namesMap[who] || who
      lessons.push({
        idx: i + 1,
        kw: Array.isArray(L?.kw) ? L.kw.join('、') : '（只认人）',
        who: who || '任何人',
        penalty: Number(penalty.toFixed(3)),
        decayed: decay < 1,
        count: Number(L?.count) || 1,
        days: Math.round(ageDays),
        from: String(L?.from ?? ''),
      })
    }
    lessons.sort((a, b) => b.penalty - a.penalty)

    // 看法：四态（一向 / 他说的 / 目前 / 以前松动）
    const beliefs = []
    const bl = read('beliefs.json', { core: [], normal: [] })
    for (const [list, isCore] of [[bl.core, true], [bl.normal, false]]) {
      for (const b of (Array.isArray(list) ? list : [])) {
        const chal = Array.isArray(b.challenges) ? b.challenges : []
        const ownerSaid = b.source === 'owner-said' && (Number(b.used || 0) < 3 || (now - Number(b.at ?? 0)) / DAY < 1)
        beliefs.push({
          v: String(b.v ?? '').slice(0, 50),
          core: !!isCore,
          source: b.source === 'owner-said' ? '他说的' : (b.source === 'derived' ? '自己炼的' : ''),
          ownerSaid,
          used: Number(b.used) || 0,
          challenges: chal.length,
          doubt: !!b.doubt && !isCore,
          lastQuote: chal.length ? String(chal[chal.length - 1].quote ?? '').slice(0, 30) : '',
          at: Number(b.at) || 0,
          // 生长数值：调用 core/decay.js，与内核 growthStats 同一份实现。
          weight: Number(b.weight ?? 1),
          effective: beliefWeight({ ...b, core: isCore }, now),
          idleDays: Math.round(beliefIdleDays(b, now)),
          shedding: isShedding({ ...b, core: isCore }, now),
          // probes（2026-12-05）：换说法数量 + 一条样本。「换个说法也想得起来」的储备量。
          probes: Array.isArray(b.probes) ? b.probes.length : 0,
          probeSample: Array.isArray(b.probes) && b.probes.length ? String(b.probes[0]).slice(0, 24) : '',
        })
      }
    }
    beliefs.sort((a, b) => (b.challenges - a.challenges) || (b.used - a.used))

    // 通道健康：近 7 天成功率（低的排前面）
    const trial = []
    const tr = read('trial.json', {})
    for (const [k, row] of Object.entries(tr)) {
      const rows = (row?.rows ?? []).filter((r) => now - Number(r?.t) < 7 * DAY)
      if (!rows.length) continue
      const ok = rows.filter((r) => r.ok).length
      const ms = rows.map((r) => Number(r.ms) || 0).filter((x) => x > 0)
      trial.push({
        key: k,
        tries: rows.length,
        ok,
        rate: Number((ok / rows.length).toFixed(2)),
        avgMs: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null,
        lastDetail: String(row?.lastDetail ?? '').slice(0, 40),
      })
    }
    trial.sort((a, b) => a.rate - b.rate)

    // 自检：最新一份报告（plugins/lumi/docs/selfcheck/<date>.json）
    let selfcheck = null
    try {
      const scDir = path.join(dir, '..', '..', 'plugins', 'lumi', 'docs', 'selfcheck')
      const files = fs.readdirSync(scDir).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort()
      if (files.length) {
        const last = files[files.length - 1]
        const j = JSON.parse(fs.readFileSync(path.join(scDir, last), 'utf8'))
        selfcheck = {
          date: last.replace('.json', ''),
          ok: j.ok,
          errors: j.errors,
          warns: j.warns,
          top: (j.violations ?? []).slice(0, 5).map((x) => ({ id: x.id, level: x.level, msg: String(x.msg).slice(0, 60) })),
        }
      }
    } catch { /* 没有报告不算错 */ }

    // 价值判断：挂起待标的 + 主人教过的经验（2026-12-04）
    const vd = read('value.json', {})
    const nameOf = (uid) => (uid ? (namesMap[uid] || uid) : '任何人')
    const valuePending = (Array.isArray(vd.pending) ? vd.pending : [])
      .map((p) => ({
        id: String(p?.id ?? ''),
        who: nameOf(String(p?.who ?? '')),
        text: String(p?.text ?? '').slice(0, 60),
        guess: Number(p?.guess) || 0,
        confidence: Number(p?.confidence) || 0,
        basis: String(p?.basis ?? '').slice(0, 40),
        days: Math.round(Math.max(0, (now - Number(p?.at ?? now)) / DAY)),
      }))
      .sort((a, b) => b.confidence - a.confidence)
    const valueLessons = (Array.isArray(vd.lessons) ? vd.lessons : [])
      .map((L) => ({
        id: String(L?.at ?? L?.text ?? ''),
        who: nameOf(String(L?.who ?? '')),
        text: String(L?.text ?? '').slice(0, 60),
        good: Number(L?.good) || 0,
        from: String(L?.from ?? ''),
        days: Math.round(Math.max(0, (now - Number(L?.at ?? now)) / DAY)),
      }))
      .sort((a, b) => b.days - a.days)

    // 表达经验（T1 差分学习，2026-12-05）：learn.json 只读。
    // 原则（≥3 次同类差分压成）排前，未压成的经验按最近排后；
    // evidence 里是聊天片段，这里只出计数，不读原文（跟 sync_lumi.py 同一条边界）。
    const ld = read('learn.json', { experiences: [], principles: [], metrics: {} })
    const learnData = {
      principles: (Array.isArray(ld.principles) ? ld.principles : [])
        .filter((p) => p.status === 'active')
        .sort((a, b) => (Number(b.confidence ?? 0) - Number(a.confidence ?? 0)) || (Number(b.count ?? 0) - Number(a.count ?? 0)))
        .slice(0, 12)
        .map((p) => ({
          rule: String(p.rule ?? ''),
          confidence: Number(p.confidence ?? 0),
          count: Number(p.count ?? 0),
          wins: Number(p.wins) || 0,
          losses: Number(p.losses) || 0,
          anti: Array.isArray(p.antiCases) ? p.antiCases.length : 0,
          days: Math.round(Math.max(0, (now - Number(p.at ?? now)) / DAY)),
        })),
      experiences: (Array.isArray(ld.experiences) ? ld.experiences : [])
        .filter((e) => e.status === 'active' && e.src !== 'teach')
        .sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
        .slice(0, 12)
        .map((e) => ({
          src: String(e.src ?? ''),
          move: String(e.move ?? ''),
          anti: String(e.anti ?? ''),
          scene: String(e.scene ?? '').slice(0, 20),
          confidence: Number(e.confidence ?? 0),
          evidence: Array.isArray(e.evidence) ? e.evidence.length : 0,
          hits: Number(e.hits) || 0,
          wins: Number(e.wins) || 0,
          losses: Number(e.losses) || 0,
          antiCases: Array.isArray(e.antiCases) ? e.antiCases.length : 0,
          moves: Array.isArray(e.moves) ? e.moves.length : 1,
          days: Math.round(Math.max(0, (now - Number(e.at ?? now)) / DAY)),
        })),
      // 主人亲口教的（2026-12-06）：和差分学的分开列——一个是明确指令，一个是自己猜的规律。
      // 只出「什么情形 → 怎么回」，不读会话原文。
      teachings: (Array.isArray(ld.experiences) ? ld.experiences : [])
        .filter((e) => e.status === 'active' && e.src === 'teach')
        .sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
        .slice(0, 12)
        .map((e) => ({
          cue: String(e.cue ?? '').slice(0, 30),
          reply: String(e.reply ?? '').slice(0, 40),
          hits: Number(e.hits) || 0,
          days: Math.round(Math.max(0, (now - Number(e.at ?? now)) / DAY)),
        })),
      metrics: ld.metrics && typeof ld.metrics === 'object' ? ld.metrics : {},      // 没认出可学做法的改稿样本（2026-12-06 加）：用来补 diffToExperience 的规则。
      // 只出前后摘要——跟 evidence 同一条边界，都是"她写过什么"，不是别人说的。
      noSignalSamples: (Array.isArray(ld.noSignalSamples) ? ld.noSignalSamples : [])
        .slice(-6)
        .reverse()
        .map((s) => ({
          draft: String(s.draft ?? '').slice(0, 60),
          final: String(s.final ?? '').slice(0, 60),
          scene: String(s.scene ?? ''),
          days: Math.round(Math.max(0, (now - Number(s.at ?? now)) / DAY)),
        })),
    }

    // 记忆档案（T2 压扁 + T3 纲层，2026-12-05）：profile.json 只读。
    // 压扁判定走 decay.js 的 factSquashed——与内核 describe/touchFact 同一份公式。
    const pd = read('profile.json', {})
    const profiles = []
    for (const [key, rec] of Object.entries(pd)) {
      if (!key.startsWith('person:') || !rec || typeof rec !== 'object') continue
      const uid = key.slice('person:'.length)
      const facts = Array.isArray(rec.facts) ? rec.facts : []
      const turns = Number(rec.turns) || 0
      if (!facts.length && !turns) continue
      const times = facts.map((f) => Number(f?.first) || Number(f?.at) || 0).filter((x) => x > 0)
      const first = times.length ? Math.min(...times) : 0
      const sq = facts.filter((f) => factSquashed(f, now))
      const revived = facts.filter((f) => Number(f?.revivedAt) > 0)
      // 纲层的话题分布（T3，2026-12-05）：与内核 outlineBlock 同口径——
      // k 分类计数 top3，≥3 条算「老话题」；loops/rel 计数一并列出。
      const byKind = new Map()
      for (const f of facts) {
        const k = String(f?.k ?? '').trim()
        if (k) byKind.set(k, (byKind.get(k) ?? 0) + 1)
      }
      const topics = [...byKind.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([k, n]) => ({ k, n, old: n >= 3 }))
      profiles.push({
        uid,
        name: namesMap[uid] || uid.slice(0, 12),
        days: first ? Math.max(1, Math.round((now - first) / DAY)) : 0,
        turns,
        facts: facts.length,
        topics,
        loops: Array.isArray(rec.loops) ? rec.loops.length : 0,
        rel: Array.isArray(rec.rel) ? rec.rel.length : 0,
        squashed: sq.length,
        squashedSample: sq.slice(0, 2).map((f) => `${String(f?.k ?? '')}：${String(f?.v ?? '').slice(0, 16)}`),
        revived: revived.length,
        lastRevive: revived.length ? Math.max(...revived.map((f) => Number(f.revivedAt))) : 0,
      })
    }
    profiles.sort((a, b) => (b.turns - a.turns) || (b.facts - a.facts))

    // 网络自学（net.js，2026-12-05）：net.json 只读。试学期 = 用出去没被改才转正。
    const nd = read('net.json', { items: [], metrics: {} })
    const netItems = (Array.isArray(nd.items) ? nd.items : [])
      .filter((x) => x.status !== 'dead')
      .sort((a, b) => Number(b.at ?? 0) - Number(a.at ?? 0))
      .slice(0, 8)
      .map((x) => ({
        v: String(x.v ?? '').slice(0, 40),
        status: String(x.status ?? 'trial'),
        platform: String(x.src?.platform ?? ''),
        confidence: Number(x.confidence ?? 0),
        used: Number(x.used) || 0,
        injected: Number(x.injected) || 0,
        days: Math.round(Math.max(0, (now - Number(x.at ?? now)) / DAY)),
      }))
    const netMetrics = nd.metrics && typeof nd.metrics === 'object' ? nd.metrics : {}

    // 老师日审（2026-12-06）：异源模型每天挑她回复里"一眼 AI"的句子，只诊断不改稿。
    // 双老师复核（2026-12-07）：老师 1 主审、老师 2 复核，双确认才留；vetoed = 被否掉的。
    // 2026-12-07 04:35 补「审核进程」：主人要能看到它审过几次、审了哪些、挑出率、双老师分歧——
    // 审核不可见 = 等于没工作（老师 12-06 21:00 曾因材料不足静默跳过，没人知道）。
    const tRows = (() => {
      // teacher.jsonl 是 JSONL（一行一条），不能用上面 read() 的 JSON.parse 整段解析——
      // 那会必然抛错、静默返回空数组（2026-12-07 发现：teacher 区块一直显示"审过 0 次"）
      try {
        return fs.readFileSync(path.join(dir, 'teacher.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => {
          try { return JSON.parse(l) } catch { return null }
        }).filter(Boolean)
      } catch { return [] }
    })()
    const teacherRows = Array.isArray(tRows) ? tRows : []
    const tRecent = teacherRows.filter((r) => Number(r.at) >= now - 7 * DAY)
    const tCnt = new Map()
    for (const r of tRecent) {
      for (const it of (r.items ?? [])) tCnt.set(String(it.issue ?? ''), (tCnt.get(String(it.issue ?? '')) || 0) + 1)
    }
    const tLast = teacherRows.length ? teacherRows[teacherRows.length - 1] : null
    // 老师挑出的毛病有没有已经被采纳成经验（2026-12-15）：adoptIssue 落库时场景写的是
    // `老师挑出：<issue>`，靠这个回连。前端据此把「采纳」按钮换成「已采纳」。
    const teacherExps = (Array.isArray(ld.experiences) ? ld.experiences : [])
      .filter((e) => e && e.src === 'teacher' && e.status === 'active')
    const adoptedIssue = (issue) => teacherExps.some((e) => String(e.scene ?? '') === `老师挑出：${String(issue ?? '').slice(0, 20)}`)
    // 7 天进程合计：翻了多少条、挑出多少（挑出率）、双老师否掉多少（分歧率）
    const tSum = tRecent.reduce((a, r) => {
      a.count += Number(r.count) || 0
      a.flagged += Number(r.flagged) || 0
      a.vetoed += Number(r.vetoed) || 0
      a.samples += (r.items ?? []).length
      return a
    }, { count: 0, flagged: 0, vetoed: 0, samples: 0 })
    const teacherData = {
      runs: teacherRows.length,
      runs7d: tRecent.length,
      lastAt: tLast ? Number(tLast.at) : 0,
      lastCount: Number(tLast?.count) || 0,
      lastFlagged: Number(tLast?.flagged) || 0,
      lastVetoed: Number(tLast?.vetoed) || 0,
      // 7 天进程（审核进程条用）
      week: {
        count: tSum.count,
        flagged: tSum.flagged,
        vetoed: tSum.vetoed,
        flagRate: tSum.count ? Math.round(tSum.flagged / tSum.count * 1000) / 1000 : 0
      },
      issues: [...tCnt.entries()].sort((a, b) => b[1] - a[1]).map(([issue, n]) => ({ issue, n })),
      items: (tLast?.items ?? []).slice(0, 8).map((it) => ({
        issue: String(it.issue ?? ''),
        why: String(it.why ?? '').slice(0, 40),
        cue: String(it.cue ?? '').slice(0, 60),
        answer: String(it.answer ?? '').slice(0, 60),
        where: String(it.where ?? ''),
        adopted: adoptedIssue(it.issue),
      })),
      // 审核历史（最近 14 次，新的在前）：每次审了哪些材料、挑出什么、老师 2 为什么否了什么
      history: teacherRows.slice(-14).reverse().map((r) => ({
        at: Number(r.at) || 0,
        count: Number(r.count) || 0,
        flagged: Number(r.flagged) || 0,
        vetoed: Number(r.vetoed) || 0,
        issues: [...new Set((r.items ?? []).map((x) => String(x.issue ?? '')).filter(Boolean))],
        items: (r.items ?? []).slice(0, 8).map((it) => ({
          issue: String(it.issue ?? ''),
          why: String(it.why ?? '').slice(0, 50),
          cue: String(it.cue ?? '').slice(0, 50),
          answer: String(it.answer ?? '').slice(0, 60),
          where: String(it.where ?? '')
        })),
        vetoedItems: (r.vetoedItems ?? []).slice(0, 6).map((it) => ({
          issue: String(it.issue ?? ''),
          why: String(it.why ?? '').slice(0, 50),
          answer: String(it.answer ?? '').slice(0, 60),
          // 老师 2 的驳回理由（2026-12-07 补：主人要看"它凭什么否"）
          second: it.second ? {
            issue: String(it.second.issue ?? ''),
            why: String(it.second.why ?? '').slice(0, 50)
          } : null
        }))
      }))
    }

    // 走神/胡思乱想（2026-12-23）：只读计数与最近一条（≤80 字），不读种子素材
    const img = read('imagination.json', {})
    const imagination = {
      count: Number(img?.count) || 0,
      lastAt: Number(img?.lastAt) || 0,
      lastText: String(img?.last?.text || '').slice(0, 80),
      active: Boolean(img?.lastAt && now - Number(img.lastAt) <= 6 * 3600000)
    }

    return { grudge, lessons, valuePending, valueLessons, beliefs, trial, selfcheck, learn: learnData, profiles, net: { items: netItems, metrics: netMetrics }, teacher: teacherData, imagination }
  },

  /**
   * RP 总览（只读）：白名单、当前选角状态、各 uid 的记忆条数。
   * 和角色文件列表（assets.listRoleFiles）分开，页面各取一次拼起来。
   */
  memoryRp () {
    const dir = this._dataDir(this._cfg())
    const read = (f, fb) => {
      try { const v = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); return v && typeof v === 'object' ? v : fb } catch { return fb }
    }
    const cfg = read('rp-config.json', {})
    const state = read('rp-state.json', {})
    const users = Object.entries(state).map(([uid, v]) => {
      const dyn = String(v?.dynamic || '').trim()
      return {
        uid,
        role: dyn ? '@dynamic' : String(v?.role || ''),
        preview: dyn ? dyn.slice(0, 40) : '',
        since: Number(v?.since) || 0,
      }
    }).sort((a, b) => b.since - a.since)
    return {
      enabled: cfg.enabled !== false,
      allowedUsers: Array.isArray(cfg.allowedUsers) ? cfg.allowedUsers.map(String) : [],
      users,
    }
  },

  /**
   * 当前构建标记（只读）。从 Bot 根目录 logs/command.<今天>.log 里取最后一条
   * `[荧] build <时间> <描述>`。只是给人看的元信息，不参与任何判断。
   */
  memoryBuild () {
    const out = { build: '', at: 0, file: '' }
    try {
      const d = new Date()
      const p = (n) => String(n).padStart(2, '0')
      const ymd = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
      const file = path.join(this.root || path.dirname(this.dir), 'logs', `command.${ymd}.log`)
      if (!fs.existsSync(file)) return out
      const lines = fs.readFileSync(file, 'utf8').split('\n')
      for (let i = lines.length - 1; i >= 0; i--) {
        const m = lines[i].match(/\[荧\]\s+build\s+(\d{8}-\d{4})\s+(.+?)\]?\s*$/)
        if (!m) continue
        out.build = `build ${m[1]} ${m[2].replace(/\]$/, '').trim()}`
        const tm = lines[i].match(/^\[(\d\d):(\d\d):(\d\d)/)
        if (tm) {
          out.at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(tm[1]), Number(tm[2]), Number(tm[3])).getTime()
        }
        out.file = path.basename(file)
        break
      }
    } catch { /* 读不到就没有 */ }
    return out
  },

  /**
   * 禁记词总览（只读）。写入只走主人私聊命令 #荧 别说，后台不给写口，
   * 保持和 memory-brain 一样的门槛：删除是敏感操作，不在面板随便改。
   */
  memoryForget () {
    const cfg = this._cfg()
    const file = path.join(this._dataDir(cfg), 'forget.json')
    let db = { terms: [] }
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (raw && Array.isArray(raw.terms)) db = raw
    } catch { /* 还没有禁记词 */ }
    const terms = db.terms.map((x) => ({
      t: String(x?.t ?? ''),
      scope: String(x?.scope || ''),
      by: String(x?.by || ''),
      at: Number(x?.at) || 0,
    })).filter((x) => x.t).sort((a, b) => b.at - a.at)
    return {
      at: Number(db.at) || Date.now(),
      total: terms.length,
      terms,
    }
  },

  /**
   * 在场人物锚点的后台镜像：她认得谁、每人记得什么。
   *
   * 插件侧 core/who.js 每轮从 profile + names 实时拼一段给模型（不落盘），
   * 这里按同一口径把「认人」的结果读出来给人看，方便验证"群记忆不跟随"有没有修好。
   * 只读，不 import 插件代码（独立数据层），不改任何记忆。
   */
  memoryWho () {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const profile = this._readJson(path.join(dataDir, 'profile.json')) || {}
    const rows = []
    for (const [key, rec] of Object.entries(profile)) {
      const facts = Array.isArray(rec?.facts) ? rec.facts : []
      const loops = Array.isArray(rec?.loops) ? rec.loops : []
      if (!facts.length && !loops.length) continue
      const uid = String(key).startsWith('person:') ? String(key).slice(7) : ''
      const hints = facts
        .slice()
        .sort((a, b) => (Number(b?.importance) || 0) - (Number(a?.importance) || 0))
        .slice(0, 3)
        .map((f) => String(f?.v ?? '').replace(/\s+/g, ' ').slice(0, 18))
        .filter(Boolean)
      rows.push({
        key,
        uid,
        name: this._peerName(key),
        facts: facts.length,
        loops: loops.length,
        hints,
        lastAt: Math.max(0, ...facts.map((f) => Number(f?.at) || 0)),
      })
    }
    rows.sort((a, b) => b.facts - a.facts || b.lastAt - a.lastAt)
    return {
      at: Date.now(),
      total: rows.length,
      withHints: rows.filter((r) => r.hints.length).length,
      rows,
    }
  },

  /**
   * 说话方式层总览。只读。
   *
   * style.json 由插件侧 core/style.js 在事实抽取那一轮顺带刷新（6 小时冷却），
   * 沉淀「和某人/某群聊久了形成的说话形式习惯」。这里只把它读出来给人看：
   * 哪几个人有、各几条、上次什么时候更新的。数据和事实卡分开，不混进 profile。
   */
  memoryStyles () {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const db = this._readJson(path.join(dataDir, 'style.json')) || {}
    const rows = Object.entries(db).map(([peer, rec]) => ({
      peer,
      name: String(peer).startsWith('group:')
        ? this._peerName(peer).replace(/@chatroom/g, '')
        : this._peerName(peer),
      scene: String(peer).startsWith('group:') ? 'group' : 'private',
      items: Array.isArray(rec?.items)
        ? rec.items.map((x) => String(typeof x === 'string' ? x : x?.t ?? '').slice(0, 40)).filter(Boolean)
        : [],
      insights: Array.isArray(rec?.insights)
        ? rec.insights.map((x) => String(typeof x === 'string' ? x : x?.t ?? '').slice(0, 40)).filter(Boolean)
        : [],
      at: Number(rec?.at) || 0,
    })).sort((a, b) => b.at - a.at)
    return {
      at: Date.now(),
      total: rows.length,
      items: rows.reduce((n, r) => n + r.items.length, 0),
      insightCount: rows.reduce((n, r) => n + r.insights.length, 0),
      rows,
    }
  },

  /**
   * 召回缺口总览。只读。
   *
   * recall-log 一行是一轮注入，记的是四路召回的「搜到多少 / 剩多少」：
   *   len === 0                这一路没搜到          → miss
   *   len > 0 && after === 0   搜到了但被去重吃光    → dedup
   *   budget[].cut === true    搜到了但被预算裁掉    → cut
   * 面板只回答「哪一轮、哪一路、哪句话」，不补内容、不猜原因。
   * 和 memory-brain 借来的第三条原则：检索不到要暴露缺口，而不是假装记得。
   */
  memoryRecall ({ force = false } = {}) {
    if (!force && this._recallCache && Date.now() - (Number(this._recallCache.at) || 0) < 60000) {
      return this._recallCache.data
    }

    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const file = path.join(dataDir, 'recall-log.jsonl')
    let rows = []
    try {
      rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line) } catch { return null }
      }).filter(Boolean)
    } catch { /* 还没有召回日志就当 0 轮 */ }
    // 插件侧滚动保留 300 行；这里也只统计最新一段，避免旧版本口径混进来
    rows = rows.slice(-300)

    const ORDER = ['recall', 'timeline', 'past', 'old']
    const stat = () => ({ rounds: 0, hits: 0, empties: 0, deduped: 0, len: 0, after: 0 })
    const blocks = new Map(ORDER.map((n) => [n, stat()]))
    const summary = {
      rounds: rows.length,
      withAny: 0,
      allEmpty: 0,
      dedupLost: 0,
      cutRounds: 0,
      cutBlocks: 0,
      budgetLen: 0,
      budgetKept: 0,
      lastAt: 0
    }
    // 「多少轮被裁」会误导：90% 的轮次至少裁了一块，但整体只裁掉 10% 的字。
    // 真正该看的是每个块保留了多少、丢了多少字。
    // 「看法召回」的 K1 三因子（2026-12-04）：beliefs 每轮只召 1~2 条，
    // 四路统计看不到它，但"她为什么想起这句看法"恰恰是成长感的关键。
    const beliefStat = { rounds: 0, picked: 0, empty: 0, heated: 0, scored: 0, rel: 0, imp: 0, rec: 0, mixed: 0 }
    const beliefRows = []
    const budgetStats = new Map()
    const gaps = []
    const byPeer = new Map()
    const trend = new Map()
    const dayOf = (t) => {
      const d = new Date(t)
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    }
    let afterSum = 0

    for (const r of rows) {
      const at = Number(r.at) || 0
      const peer = String(r.peer || '')
      const scene = String(r.scene || '')
      const q = String(r.q || '').replace(/\s+/g, ' ').trim().slice(0, 120)
      const bs = Array.isArray(r.blocks) ? r.blocks : []
      const miss = []
      const dedup = []
      let after = 0

      for (const b of bs) {
        const name = String(b?.name || '')
        const len = Number(b?.len) || 0
        const kept = Number(b?.after) || 0
        after += kept
        let st = blocks.get(name)
        if (!st) { st = stat(); blocks.set(name, st) }
        st.rounds++
        st.len += len
        st.after += kept
        if (len > 0) st.hits++
        else { st.empties++; miss.push(name) }
        if (len > 0 && kept === 0) { st.deduped++; dedup.push(name) }
      }
      afterSum += after
      if (after > 0) summary.withAny++
      else summary.allEmpty++
      if (dedup.length) summary.dedupLost++

      const budget = Array.isArray(r.budget) ? r.budget : []
      const cut = []
      for (const b of budget) {
        const name = String(b?.name || '')
        const len = Number(b?.len) || 0
        const kept = Number(b?.kept) || 0
        summary.budgetLen += len
        summary.budgetKept += kept
        let bs = budgetStats.get(name)
        if (!bs) { bs = { name, rounds: 0, cut: 0, len: 0, kept: 0 }; budgetStats.set(name, bs) }
        bs.rounds++
        bs.len += len
        bs.kept += kept
        if (b?.cut) { bs.cut++; cut.push(name) }
      }
      if (cut.length) { summary.cutRounds++; summary.cutBlocks += cut.length }
      if (at > summary.lastAt) summary.lastAt = at

      // 一轮里四路全空 / 有被去重吃光的 / 缺了两路以上，才算值得看的缺口。
      // 单路 old 为空是常态（太久远没写过），不刷屏。
      const substantive = after === 0 || dedup.length > 0 || miss.length >= 2
      if (substantive) {
        gaps.push({ at, q, peer, scene, miss, dedup, cut, total: Number(r.total) || 0 })
      }

      const pkey = peer || scene || 'unknown'
      let p = byPeer.get(pkey)
      if (!p) {
        p = {
          peer: pkey,
          name: this._peerName(peer) || scene || '未知',
          rounds: 0,
          gaps: 0,
          empty: 0
        }
        byPeer.set(pkey, p)
      }
      p.rounds++
      if (substantive) p.gaps++
      if (after === 0) p.empty++

      if (at) {
        const day = dayOf(at)
        let t = trend.get(day)
        if (!t) { t = { day, rounds: 0, empty: 0, gap: 0 }; trend.set(day, t) }
        t.rounds++
        if (after === 0) t.empty++
        if (substantive) t.gap++
      }

      // 看法召回：日志里没有这个字段的轮次（旧版本写的）不算进分母
      const bf = r.beliefs && typeof r.beliefs === 'object' ? r.beliefs : null
      if (bf) {
        beliefStat.rounds++
        if (bf.skipped === 'heated') beliefStat.heated++
        const picked = Array.isArray(bf.picked) ? bf.picked : []
        if (picked.length) beliefStat.picked++
        else beliefStat.empty++
        for (const x of picked) {
          if (!Number.isFinite(Number(x?.mixed))) continue
          beliefStat.scored++
          beliefStat.rel += Number(x.rel) || 0
          beliefStat.imp += Number(x.imp) || 0
          beliefStat.rec += Number(x.rec) || 0
          beliefStat.mixed += Number(x.mixed) || 0
        }
        const top = Array.isArray(bf.top) ? bf.top : []
        beliefRows.push({
          at,
          q: String(bf.q || q || '').slice(0, 40),
          skipped: String(bf.skipped || ''),
          cand: Number(bf.cand) || 0,
          blocked: Number(bf.blocked) || 0,
          picked: picked.map((x) => ({ v: String(x?.v || '').slice(0, 30), mixed: Number(x?.mixed) || 0 })),
          top: top.slice(0, 3).map((x) => ({
            v: String(x?.v || '').slice(0, 30),
            lexical: Number(x?.lexical) || 0,
            rel: Number(x?.rel) || 0,
            imp: Number(x?.imp) || 0,
            rec: Number(x?.rec) || 0,
            mixed: Number(x?.mixed) || 0,
            hit: x?.hit === true
          }))
        })
      }
    }

    const orderOf = (n) => {
      const i = ORDER.indexOf(n)
      return i < 0 ? 99 : i
    }
    const blockRows = [...blocks.entries()].map(([name, st]) => ({
      name,
      rounds: st.rounds,
      hits: st.hits,
      empties: st.empties,
      deduped: st.deduped,
      avgLen: st.rounds ? Math.round(st.len / st.rounds) : 0,
      avgAfter: st.rounds ? Math.round(st.after / st.rounds) : 0,
      hitRate: st.rounds ? Math.round((st.hits / st.rounds) * 1000) / 10 : 0
    })).sort((a, b) => orderOf(a.name) - orderOf(b.name) || b.rounds - a.rounds)

    summary.avgAfter = rows.length ? Math.round(afterSum / rows.length) : 0
    summary.emptyRate = rows.length ? Math.round((summary.allEmpty / rows.length) * 1000) / 10 : 0
    // 保留率按字数算，不是按「有几轮裁过」算 —— 后者会把 10% 的裁剪说成 90%
    summary.keepRate = summary.budgetLen
      ? Math.round((summary.budgetKept / summary.budgetLen) * 1000) / 10
      : 0
    summary.cutChars = Math.max(0, summary.budgetLen - summary.budgetKept)

    const budgetRows = [...budgetStats.values()]
      .map((b) => ({
        ...b,
        avgLen: b.rounds ? Math.round(b.len / b.rounds) : 0,
        avgKept: b.rounds ? Math.round(b.kept / b.rounds) : 0,
        keepRate: b.len ? Math.round((b.kept / b.len) * 1000) / 10 : 0
      }))
      .filter((b) => b.cut > 0)
      .sort((a, b) => (b.len - b.kept) - (a.len - a.kept))
      .slice(0, 8)

    const result = {
      at: Date.now(),
      source: { file: 'recall-log.jsonl', rows: rows.length },
      summary,
      // 看法召回：她这轮想起了哪句、三因子各占多少、为什么是它
      beliefs: {
        rounds: beliefStat.rounds,
        picked: beliefStat.picked,
        empty: beliefStat.empty,
        heated: beliefStat.heated,
        hitRate: beliefStat.rounds ? Math.round((beliefStat.picked / beliefStat.rounds) * 1000) / 10 : 0,
        avg: beliefStat.scored
          ? {
              rel: Math.round((beliefStat.rel / beliefStat.scored) * 1000) / 1000,
              imp: Math.round((beliefStat.imp / beliefStat.scored) * 1000) / 1000,
              rec: Math.round((beliefStat.rec / beliefStat.scored) * 1000) / 1000,
              mixed: Math.round((beliefStat.mixed / beliefStat.scored) * 1000) / 1000
            }
          : null,
        recent: beliefRows.slice(-12).reverse()
      },
      blocks: blockRows,
      budget: budgetRows,
      gaps: gaps.reverse().slice(0, 40),
      peers: [...byPeer.values()]
        .map((p) => ({
          ...p,
          gapRate: p.rounds ? Math.round((p.gaps / p.rounds) * 1000) / 10 : 0
        }))
        .sort((a, b) => b.gaps - a.gaps || b.rounds - a.rounds)
        .slice(0, 12),
      trend: [...trend.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-14)
    }
    this._recallCache = { at: Date.now(), data: result }
    return result
  },

  /**
   * 事实 → 原话证据链。只读。
   *
   * 目标不是“再查一次相似文本”，而是回答：
   *   这条事实当时是按哪句原话抽出来的？那句话前后在聊什么？
   * 所以优先按 fact.src.q 在 raw/history 里找精确片段；找不到再按 src.sayAt
   * 找时间最近的那条用户消息。找不到就明确返回 source.ok=false / context=[]，
   * 不拿别的句子冒充出处。
   */
  memoryEvidence ({ peer, k, v } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const profile = this._readJson(path.join(dataDir, 'profile.json')) || {}
    const key = String(peer ?? '').trim()
    const wantK = String(k ?? '').trim()
    const wantV = String(v ?? '').trim()
    const rec = profile[key]
    const fact = (Array.isArray(rec?.facts) ? rec.facts : [])
      .find((f) => String(f?.k ?? '') === wantK && String(f?.v ?? '') === wantV)
    if (!fact) return { ok: false, error: '没有这条事实，可能已被改写或删除' }

    const src = fact.src && typeof fact.src === 'object' ? fact.src : null
    const quote = String(src?.q ?? '').trim()
    const sayAt = Number(src?.sayAt || src?.at || fact.at || 0)

    // 事实 scopes 里通常有具体会话；群优先，没有就用事实所在 key。
    const scopes = Array.isArray(fact.scopes) ? fact.scopes.map(String) : []
    const scope = scopes.find((x) => x.startsWith('group:')) ||
      scopes.find((x) => x.startsWith('private:')) ||
      (key.startsWith('person:') ? `private:${key.slice('person:'.length)}` : key)

    const safe = (x) => String(x).replace(/[^a-zA-Z0-9_-]/g, '_')
    const readRows = (dir, p) => {
      try {
        const file = path.join(dir, `${safe(p)}.jsonl`)
        if (!fs.existsSync(file)) return []
        return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
          try { return JSON.parse(line) } catch { return null }
        }).filter((x) => x && typeof x.text === 'string' && x.text.trim())
      } catch { return [] }
    }

    const candidates = [...new Set([scope, key].filter(Boolean))]
    const rows = []
    const seen = new Set()
    for (const p of candidates) {
      const merged = [
        ...readRows(path.join(dataDir, 'raw'), p),
        ...readRows(path.join(dataDir, 'history'), p)
      ]
      for (const r of merged) {
        const k2 = `${r.role}|${Number(r.t) || 0}|${String(r.text).slice(0, 40)}`
        if (seen.has(k2)) continue
        seen.add(k2)
        rows.push(r)
      }
    }
    rows.sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0))

    let idx = -1
    if (quote) {
      idx = rows.findIndex((r) => String(r.text).includes(quote))
    }
    if (idx < 0 && sayAt) {
      let best = Infinity
      rows.forEach((r, i) => {
        if (r.role !== 'user') return
        const d = Math.abs((Number(r.t) || 0) - sayAt)
        if (d < best && d < 10 * 60 * 1000) { best = d; idx = i }
      })
    }

    const context = idx >= 0
      ? rows.slice(Math.max(0, idx - 2), Math.min(rows.length, idx + 3)).map((r) => ({
        role: r.role === 'assistant' ? 'assistant' : 'user',
        sender: r.role === 'assistant' ? '荧' : String(r.sender || ''),
        t: Number(r.t) || 0,
        text: String(r.text).slice(0, 600)
      }))
      : []

    // 禁记词标记：这条事实/原话是否已被主人加入禁记清单。
    // 排查工具要能看出「为什么对话里不提它」，否则会以为证据链坏了。
    let forgotten = null
    try {
      const fg = this._readJson(path.join(dataDir, 'forget.json')) || {}
      const terms = (Array.isArray(fg.terms) ? fg.terms : [])
        .map((x) => String(x?.t ?? '').trim())
        .filter((t) => t.length >= 2)
      const norm = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase()
      const hit = terms.find((t) => norm(fact.v).includes(norm(t)) || norm(quote).includes(norm(t)))
      if (hit) forgotten = hit
    } catch { /* 没有禁记词清单就当没有 */ }

    return {
      ok: true,
      peer: key,
      forgotten,
      fact: {
        k: String(fact.k ?? '其他'),
        v: String(fact.v ?? ''),
        at: Number(fact.at) || 0,
        t: String(fact.t ?? ''),
        importance: Number(fact.importance) || 0,
        pinned: !!fact.pinned
      },
      source: src
        ? {
            quote,
            ok: typeof src.ok === 'boolean' ? src.ok : null,
            span: Array.isArray(src.span) ? src.span : null,
            sayAt,
            at: Number(src.at) || 0
          }
        : null,
      context,
      message: idx >= 0 ? String(rows[idx].text).slice(0, 600) : ''
    }
  },

  /**
   * 改一条事实：改文案 / 改重要度 / 钉住 / 删除。
   *
   * 这是整个面板唯一的写入口，和其余只读接口分开，便于审查。
   * 三条底线：
   *   1) 只认 profile.json 里已经存在的 peer —— 不能拿面板当"凭空造档案"的入口；
   *   2) 定位用 (k, v) 而不是只用 k —— 同一类现在可以有多条；
   *   3) 写盘 tmp + rename，和插件侧一致，别让她的进程读到半截 JSON。
   *
   * 插件侧 core/profile.js 现在会比对文件 mtime，这里存完她下一轮就能看到。
   */
  /**
   * 面板改写某一天的日记。格式纪律与生成器一致：≤3 行、每行 ≤60 字、总量 ≤400、
   * 不许出现「荧」（她的人设名，第三称呼会污染每一轮注入）。人类编辑是明改：
   * 落 editedBy:'panel'，她下次抽取/阅读时知道这篇被动过。
   */
  saveDiary ({ day, text } = {}) {
    const cfg = this._cfg()
    const db = this._readJson(path.join(this._dataDir(cfg), 'diary.json'))
    if (!db || !Array.isArray(db.days)) return { ok: false, error: '日记库不存在' }
    const key = String(day ?? '').trim()
    const idx = db.days.findIndex((d) => d.day === key)
    if (idx < 0) return { ok: false, error: '没有这一天的日记' }
    const body = String(text ?? '')
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 3)
      .map((l) => l.slice(0, 60))
    if (!body.length) return { ok: false, error: '内容不能为空' }
    if (body.some((l) => /荧/.test(l))) return { ok: false, error: '日记里不能出现「荧」（用「我」）' }
    db.days[idx] = { ...db.days[idx], text: body.join('\n'), editedAt: Date.now(), editedBy: 'panel' }
    const file = path.join(this._dataDir(cfg), 'diary.json')
    try {
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      return { ok: false, error: `写盘失败：${e?.message || e}` }
    }
    return { ok: true, day: key, chars: body.join('').length }
  },

  /**
   * 价值判断标注（2026-12-04）：后台把一条挂起标成好/不好，或直接教一句/删一条。
   * 只写 value.json，不碰她的账/好感/情绪——跟聊天命令 #荧 判 / #荧 教她 同一份数据。
   * 边界：不读聊天原文，只写主人给的标签和 ≤60 字片段。
   */
  valueWrite ({ action = 'settle', id = '', text = '', good = 0, who = '' } = {}) {
    const cfg = this._cfg()
    const file = path.join(this._dataDir(cfg), 'value.json')
    const db = this._readJson(file) || { lessons: [], pending: [] }
    if (!Array.isArray(db.lessons)) db.lessons = []
    if (!Array.isArray(db.pending)) db.pending = []
    const now = Date.now()
    const g = Number(good) >= 0 ? 1 : -1

    if (action === 'settle' || action === 'drop-pending') {
      const i = db.pending.findIndex((p) => String(p?.id) === String(id))
      if (i < 0) return { ok: false, error: '没有这条待定（可能刚被标过）' }
      const p = db.pending[i]
      if (action === 'drop-pending') {
        db.pending.splice(i, 1)
      } else {
        db.lessons.push({ text: String(p.text ?? '').slice(0, 60), who: String(p.who ?? ''), good: g, at: now, from: '主人标注' })
        if (db.lessons.length > 50) db.lessons = db.lessons.slice(-50)
        db.pending.splice(i, 1)
      }
    } else if (action === 'teach') {
      const t = String(text ?? '').trim().slice(0, 60)
      if (!t) return { ok: false, error: '没有内容' }
      const exist = db.lessons.find((L) => L.text === t && L.who === String(who ?? ''))
      if (exist) { exist.good = g; exist.at = now; exist.count = Number(exist.count ?? 1) + 1 }
      else db.lessons.push({ text: t, who: String(who ?? ''), good: g, at: now, from: '主人', count: 1 })
      if (db.lessons.length > 50) db.lessons = db.lessons.slice(-50)
    } else if (action === 'pend') {
      const t = String(text ?? '').trim().slice(0, 60)
      if (!t) return { ok: false, error: '没有内容' }
      if (db.pending.some((p) => p.text === t && p.who === String(who ?? ''))) return { ok: false, error: '已经挂着了' }
      db.pending.push({
        id: `pj_${now.toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
        who: String(who ?? ''), text: t, guess: 0, confidence: 0.3, basis: '主人从后台加的', at: now,
      })
      if (db.pending.length > 20) db.pending = db.pending.slice(-20)
    } else if (action === 'drop-lesson') {
      const i = db.lessons.findIndex((L) => String(L.at) === String(id))
      if (i < 0) return { ok: false, error: '没有这条经验' }
      db.lessons.splice(i, 1)
    } else {
      return { ok: false, error: '不认识的 action' }
    }

    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) { return { ok: false, error: `写盘失败：${e.message}` } }
    return { ok: true, pending: db.pending.length, lessons: db.lessons.length }
  },

  saveFact ({ peer, k, v, oldV, importance, pinned, valence, action = 'update' } = {}) {
    const cfg = this._cfg()
    const file = path.join(this._dataDir(cfg), 'profile.json')
    const db = this._readJson(file)
    if (!db || typeof db !== 'object') return { ok: false, error: '事实卡读不出来' }

    const key = String(peer ?? '')
    const rec = db[key]
    if (!rec || !Array.isArray(rec.facts)) return { ok: false, error: `没有这个档案：${key}` }

    const wantK = String(k ?? '').trim()
    const wantV = String(oldV ?? v ?? '').trim()
    let idx = rec.facts.findIndex((f) => String(f?.k) === wantK && String(f?.v) === wantV)
    if (idx < 0) {
      // 老前端只给了 k：只有当这类只有一条时才敢动
      const same = rec.facts.map((f, i) => (String(f?.k) === wantK ? i : -1)).filter((i) => i >= 0)
      if (same.length === 1) idx = same[0]
    }
    if (idx < 0) return { ok: false, error: '找不到这条事实（可能刚被她改过）' }

    const before = rec.facts[idx]
    if (action === 'delete') {
      rec.facts.splice(idx, 1)
      this._archiveFact(cfg, key, before, 'dropped')
      // 删除要留痕（和插件里的 tombstone.js 同一份格式）。
      // 只记"谁在什么时候删了哪一类"，不记原文——记原文等于没删，只是换个地方存。
      // 面板是最常用的删法，不补这一笔，"不可反悔"就漏了一大半。
      try {
        // day 用本地日期：toISOString 是 UTC，凌晨 0~8 点会记成前一天
        const now = new Date()
        const p2 = (n) => String(n).padStart(2, '0')
        fs.appendFileSync(
          path.join(this._dataDir(cfg), 'removed.jsonl'),
          JSON.stringify({
            at: now.getTime(),
            day: `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`,
            kind: 'fact',
            key: [key, wantK].filter(Boolean).join('·').slice(0, 60),
            by: 'panel',
            note: '面板删除',
          }) + '\n',
          'utf8'
        )
      } catch { /* 记不上不影响删除本身 */ }
    } else if (action === 'pin') {
      rec.facts[idx] = { ...before, pinned: true }
    } else if (action === 'unpin') {
      rec.facts[idx] = { ...before, pinned: false }
    } else {
      // 只改重要度时不传 v：沿用原值；显式传了空串才算"想清空"，拒绝
      const nextV = v === undefined ? String(before.v) : String(v).trim().slice(0, 200)
      if (!nextV) return { ok: false, error: '内容不能为空' }
      const nextImp = importance === undefined ? Number(before.importance) || 0.5 : Number(importance)
      rec.facts[idx] = {
        ...before,
        v: nextV,
        importance: Number.isFinite(nextImp) ? Math.max(0, Math.min(1, Math.round(nextImp * 100) / 100)) : 0.5,
        ...(pinned === undefined ? {} : { pinned: !!pinned }),
        // 情绪色彩可手动修正：传有限数字就夹到 [-1,1]，不传就不动
        ...(valence === undefined
          ? {}
          : { valence: Number.isFinite(Number(valence)) ? Math.max(-1, Math.min(1, Number(valence))) : null }),
        // 动过就记一笔，方便她下次抽取时知道这条是人改的
        editedAt: Date.now(),
        editedBy: 'panel',
      }
    }

    try {
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      return { ok: false, error: `写盘失败：${e?.message || e}` }
    }

    return { ok: true, facts: rec.facts.length, action }
  },

  /**
   * 删掉的事实落进副库（只追加不删），和 core/longterm.js 的落盘规则保持一致。
   * 写不进去不影响主流程——卡片里已经删掉了。
   */
  _archiveFact (cfg, peer, fact, reason = 'dropped') {
    try {
      const dir = path.join(this._dataDir(cfg), 'longterm')
      fs.mkdirSync(dir, { recursive: true })
      const name = String(peer).replace(/[^a-zA-Z0-9_@:-]/g, '_').replace(/:/g, '__')
      const d = new Date()
      const row = {
        k: String(fact?.k ?? '其他'),
        v: String(fact?.v ?? '').slice(0, 200),
        importance: Number(fact?.importance) || 0.5,
        reason,
        day: `${d.getMonth() + 1}月${d.getDate()}日`,
        at: Date.now(),
      }
      fs.appendFileSync(path.join(dir, `${name}.jsonl`), `${JSON.stringify(row)}\n`, 'utf8')
    } catch { /* 副库写不进去不影响主流程 */ }
  },

  /** 把「10月31日」解析成本年那一天；如果拼出来在未来，就当去年 */
  _parseDayLabel (label) {
    const m = String(label ?? '').match(/^(\d{1,2})月(\d{1,2})日$/)
    if (!m) return 0
    const now = new Date()
    let d = new Date(now.getFullYear(), Number(m[1]) - 1, Number(m[2]), 0, 0, 0, 0)
    if (d.getTime() > Date.now() + 86400000) d = new Date(now.getFullYear() - 1, Number(m[1]) - 1, Number(m[2]))
    return d.getTime() || 0
  },

  /**
   * 未完之事闭环：完成 / 放弃。从 rec.loops 摘除，落 loops-closed.json 留档。
   * 写盘走和 saveFact 相同的 tmp + rename 原子替换。
   */
  loopAction ({ peer, v, action = 'done' } = {}) {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const file = path.join(dataDir, 'profile.json')
    const db = this._readJson(file)
    if (!db || typeof db !== 'object') return { ok: false, error: '档案读不出来' }

    const key = String(peer ?? '')
    const rec = db[key]
    if (!rec || !Array.isArray(rec.loops)) return { ok: false, error: `没有这个档案：${key}` }

    const wantV = String(v ?? '').trim()
    const idx = rec.loops.findIndex((l) => String(l?.v) === wantV)
    if (idx < 0) return { ok: false, error: '这条未完之事不存在（可能已被处理）' }

    const [item] = rec.loops.splice(idx, 1)

    const cfile = path.join(dataDir, 'loops-closed.json')
    const closed = this._readJson(cfile) || []
    closed.unshift({
      peer: key,
      k: item?.k ?? '未完的事',
      v: item?.v ?? v,
      at: item?.at ?? 0,
      action: action === 'drop' ? 'drop' : 'done',
      t: Date.now(),
    })

    try {
      const tmp = `${cfile}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(closed.slice(0, 500), null, 2), 'utf8')
      fs.renameSync(tmp, cfile)
      const tmp2 = `${file}.tmp`
      fs.writeFileSync(tmp2, JSON.stringify(db, null, 2), 'utf8')
      fs.renameSync(tmp2, file)
    } catch (e) {
      return { ok: false, error: `写盘失败：${e?.message || e}` }
    }

    return { ok: true, left: rec.loops.length, action: action === 'drop' ? 'drop' : 'done' }
  },

  /**
   * 决策中枢留痕（P1 观察期 · dry-run）：<dataDir>/decision.jsonl
   * 每行 {at, mode, ok, action, reason, candidates[], executed}。
   * 她自己做的决定（每小时 12/52 分 tick 一次），P1 只记录不执行。
   */
  _agencyRows(cfg, limit = 80) {
    const f = path.join(this._dataDir(cfg), 'decision.jsonl')
    let rows = []
    try {
      rows = fs.readFileSync(f, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => { try { return JSON.parse(l) } catch { return null } })
        .filter((x) => x && typeof x === 'object')
    } catch { rows = [] }
    return rows.slice(-limit).reverse()
  },

  /** 决策时间线（后台「她的决定」页数据源） */
  agency({limit = 80} = {}) {
    const cfg = this._cfg()
    const rows = this._agencyRows(cfg, limit)
    // P1.5（2026-12-03）：评分是独立的 kind:'score' 行，这里合并回对应的决策
    const scoreMap = new Map()
    for (const x of rows) if (x && x.kind === 'score') scoreMap.set(Number(x.ref) || 0, x)
    const items = rows.filter((x) => x && x.kind !== 'score' && x.kind !== 'recon').map((x) => {
      const sc = scoreMap.get(Number(x.at) || 0)
      return {
        at: Number(x.at) || 0,
        ok: x.ok !== false,
        mode: String(x.mode || ''),
        action: String(x.action || ''),
        reason: String(x.reason || ''),
        candidates: Array.isArray(x.candidates) ? x.candidates.map(String) : [],
        executed: x.executed === true,
        score: sc ? { score: Math.max(1, Math.min(10, Number(sc.score) || 0)), why: String(sc.why || '').slice(0, 40) } : null,
      }
    })
    // 统计：决策分布 + 沉默率 + 失败数（观察期画像的雏形）
    const okRows = items.filter((x) => x.ok)
    const byAction = {}
    let silence = 0
    for (const x of okRows) {
      byAction[x.action] = (byAction[x.action] || 0) + 1
      if (x.action === 'silence') silence++
    }
    return {
      at: Date.now(),
      dryRun: true,
      total: items.length,
      okCount: okRows.length,
      silenceCount: silence,
      silenceRate: okRows.length ? Math.round((silence / okRows.length) * 100) : 0,
      byAction,
      // P1.5 对账：她选的和实际发生的是不是一回事（最近一次结算）
      recon: (() => {
        const r = rows.find((x) => x && x.kind === 'recon')
        if (!r) return null
        return {
          at: Number(r.at) || 0,
          total: Number(r.total) || 0,
          talkChosen: Number(r.talkChosen) || 0,
          talkMatched: Number(r.talkMatched) || 0,
          silentChosen: Number(r.silentChosen) || 0,
          silentViolated: Number(r.silentViolated) || 0,
          agreeRate: r.agreeRate == null ? null : Number(r.agreeRate),
          spokeCount: Number(r.spokeCount) || 0,
        }
      })(),
      scored: items.filter((x) => x.score).length,
      avgScore: (() => {
        const arr = items.map((x) => x.score).filter(Boolean)
        return arr.length ? Number((arr.reduce((sum, x) => sum + x.score, 0) / arr.length).toFixed(1)) : null
      })(),
      items,
    }
  },

  /**
   * 日报聚合（2026-12-03）：她的一天——刷到的视频/互动过的创作者/心情/日记。
   * 数据全来自已有落盘文件，本方法零写入。
   */
  _dailyReport(cfg, day) {
    const dd = this._dataDir(cfg)
    const watch = this._readJson(path.join(dd, 'watch.json')) || {}
    const social = this._readJson(path.join(dd, 'douyin-social.json')) || {}
    const mood = this._readJson(path.join(dd, 'mood.json')) || {}
    const diaryDb = this._readJson(path.join(dd, 'diary.json')) || {}
    // B 站主动评论记录（biliComment 模块写）：她自己在评论区说过的话
    const biliDb = this._readJson(path.join(dd, 'bili-comment.json')) || {}
    // 周记（weekly.js 写）：把一周的碎片连成一条线
    const weeklyDb = this._readJson(path.join(dd, 'weekly.json')) || {}
    const weekNow = weeklyDb.current || null
    const biliAll = Array.isArray(biliDb.sent) ? biliDb.sent : []
    // B站回声流水（biliAt 写）：谁回复了她/@了她——"被看见"的证据
    const echoRows = (() => {
      try {
        const f = path.join(dd, 'bili-echo.jsonl')
        if (!fs.existsSync(f)) return []
        return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean)
          .map((l) => { try { return JSON.parse(l) } catch { return null } })
          .filter(Boolean)
      } catch { return [] }
    })()

    const dayOf = (t) => { const d = new Date(Number(t) || 0); return `${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}` }
    const key = day || dayOf(Date.now())

    const videos = (Array.isArray(watch.items) ? watch.items : [])
      .filter((w) => dayOf(w.at) === key)
      .map((w) => ({ source: String(w.source || ''), v: String(w.v || ''), why: String(w.why || '') }))
    const socialSent = (Array.isArray(social.sent) ? social.sent : [])
      .filter((st) => dayOf(st.at) === key)
      .map((st) => ({ name: String(st.name || ''), text: String(st.text || ''), state: String(st.state || '') }))
    // 待批评论（social-pending.json：她自己写好、等主人确认才发的那条）
    const pendDb = this._readJson(path.join(dd, 'social-pending.json')) || {}
    const pend = pendDb.pending && typeof pendDb.pending === 'object'
      ? {
          text: String(pendDb.pending.text || ''),
          name: String(pendDb.pending.person?.nickname || pendDb.pending.name || ''),
          aweme: String(pendDb.pending.aweme_id || ''),
          at: Number(pendDb.at) || 0,
        }
      : null
    // 公开互动历史（最近 12 条，不限当天）：点赞/评论/待批——后台可追溯
    const history = (Array.isArray(social.sent) ? social.sent : [])
      .slice(-12)
      .reverse()
      .map((st) => ({
        at: Number(st.at) || 0,
        name: String(st.name || ''),
        text: String(st.text || ''),
        state: String(st.state || ''),
      }))
    const echoToday = echoRows.filter((e) => dayOf(e.at) === key).map((e) => ({ who: String(e.who || ''), text: String(e.text || ''), kind: String(e.kind || 'reply'), title: String(e.title || ''), at: Number(e.at) || 0 }))
    const echoRecent = echoRows.slice(-10).reverse().map((e) => ({ who: String(e.who || ''), text: String(e.text || ''), kind: String(e.kind || 'reply'), title: String(e.title || ''), at: Number(e.at) || 0 }))
    const biliToday = biliAll.filter((b) => dayOf(b.at) === key).map((b) => ({ title: String(b.title || ''), text: String(b.text || ''), at: Number(b.at) || 0, bvid: String(b.bvid || '') }))
    const biliRecent = biliAll.slice(-10).reverse().map((b) => ({ title: String(b.title || ''), text: String(b.text || ''), at: Number(b.at) || 0, bvid: String(b.bvid || '') }))
    // B站 UP 主关系（2026-12-03）：她在谁那儿说过话
    const biliUps = (() => {
      const by = new Map()
      for (const b of biliAll) {
        const up = String(b.up || '').trim()
        if (!up) continue
        const cur = by.get(up) || { name: up, count: 0, last: '', lastAt: 0 }
        cur.count++
        if (Number(b.at || 0) >= Number(cur.lastAt || 0)) { cur.lastAt = Number(b.at) || 0; cur.last = String(b.text || '') }
        by.set(up, cur)
      }
      return [...by.values()].sort((a, b) => b.count - a.count).slice(0, 8)
    })()
    const moodHist = (Array.isArray(mood.hist) ? mood.hist : []).filter((h) => dayOf(h.at) === key)
    const entry = (diaryDb.days || []).find((d) => String(d.day) === key)

    return {
      day: key,
      label: (entry && entry.label) || `${key.slice(4, 6)}月${key.slice(6, 8)}日`,
      videos,
      creators: socialSent,
      pending: pend,
      socialHistory: history,
      biliComments: biliToday,
      weekly: weekNow ? { week: String(weekNow.week || ''), text: String(weekNow.text || ''), at: Number(weekNow.at) || 0 } : null,
      echoes: echoToday,
      biliUps,
      echoRecent,
      biliRecent,
      mood: moodHist.map((h) => ({ v: Number(h.v) || 0, cause: String(h.cause || '') })),
      moodNow: Number(mood.valence) || 0,
      diary: entry ? String(entry.text) : '',
    }
  },

  /** 日报页数据源 */
  daily({ day = '' } = {}) {
    const cfg = this._cfg()
    return this._dailyReport(cfg, String(day || ''))
  },

  /** 日记页签：全部天数 + 统计（默认只回最近 60 篇，够看，也不至于一次搬空 10 年） */
  diary({limit = 60} = {}) {
    const cfg = this._cfg()
    const data = this._diary(cfg, limit)
    const yKey = dayKey(Date.now() - 86400000)
    return {
      at: Date.now(),
      ...data,
      // 她写的是「昨天」——所以要看昨天那篇在不在，今天这本本来就该是空的
      yesterday: yKey,
      yesterdayWritten: data.to === yKey,
    }
  },

  /** 长期记忆页签：按人/群分文件的副库，条数与 reason 分布 */
  longterm({limit = 24} = {}) {
    const cfg = this._cfg()
    return {at: Date.now(), ...this._longterm(cfg, {limit})}
  },

}

export default memory
