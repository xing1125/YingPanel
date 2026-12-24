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

/** 从 LumiData 拆出的「stats」模块：纯方法对象，用 mixin 装到 prototype */
export const stats = {

  _usage(cfg) {
    const file = path.join(this._dataDir(cfg), 'usage.json')
    const db = this._readJson(file) || {}
    const keys = Object.keys(db).sort().slice(-7)
    // usage.json 只记「有调用的那天」。趋势图要的是连续 7 天，缺的补 0，
    // 否则 7 天里只有一天有数据时，图上是孤零零一根柱子横在中间。
    const byDay = new Map(keys.map((day) => [day, {
      day,
      tokens: Number(db[day]?.tokens) || 0,
      calls: Number(db[day]?.calls) || 0,
    }]))
    const days = []
    for (let i = 6; i >= 0; i--) {
      const k = dayKey(Date.now() - i * 86400000)
      days.push(byDay.get(k) ?? {day: k, tokens: 0, calls: 0})
    }
    const today = db[dayKey()] ?? {}
    const used = Number(today.tokens) || 0
    const limit = Number(cfg?.budget?.enabled === false ? 0 : cfg?.budget?.dailyTokens) || 0
    const ratio = limit ? used / limit : 0
    const mode = !limit ? 'normal'
      : ratio >= (cfg?.budget?.stopAt ?? 0.98) ? 'stop'
        : ratio >= (cfg?.budget?.shortAt ?? 0.8) ? 'short' : 'normal'

    /** 把某天的 models 累加进 map */
    const collect = (rec, sink) => {
      const models = rec?.models
      if (!isObj(models)) return
      for (const [model, m] of Object.entries(models)) {
        const cur = sink.get(model) ?? {model, tokens: 0, calls: 0, tags: {}}
        cur.tokens += Number(m?.tokens) || 0
        cur.calls += Number(m?.calls) || 0
        if (isObj(m?.tags)) {
          for (const [t, c] of Object.entries(m.tags)) {
            cur.tags[t] = (Number(cur.tags[t]) || 0) + (Number(c) || 0)
          }
        }
        sink.set(model, cur)
      }
    }

    const all = new Map()
    for (const day of keys) collect(db[day], all)
    const todayMap = new Map()
    collect(today, todayMap)

    const totalTokens = [...all.values()].reduce((n, m) => n + m.tokens, 0)
    const models = [...all.values()]
      .map((m) => ({
        model: m.model,
        tokens: m.tokens,
        calls: m.calls,
        tags: m.tags,
        pct: totalTokens ? Math.round((m.tokens / totalTokens) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.calls - a.calls || b.tokens - a.tokens)

    const modelsToday = [...todayMap.values()]
      .map((m) => ({model: m.model, tokens: m.tokens, calls: m.calls, tags: m.tags}))
      .sort((a, b) => b.calls - a.calls)

    // 端点维度：primary 是主端点，其余都算「回退」（说明主端点挂了或超时）
    const tagMap = new Map()
    for (const m of all.values()) {
      for (const [t, c] of Object.entries(m.tags)) {
        tagMap.set(t, (tagMap.get(t) || 0) + (Number(c) || 0))
      }
    }
    const tags = [...tagMap.entries()]
      .map(([tag, calls]) => ({tag, calls}))
      .sort((a, b) => b.calls - a.calls)
    const fallback = tags.filter((t) => t.tag !== 'primary').reduce((n, t) => n + t.calls, 0)

    return {
      days,
      used,
      limit,
      ratio,
      mode,
      calls: Number(today.calls) || 0,
      cache: (() => {
        const cachedTokens = Number(today.cachedTokens) || 0
        const promptTokens = Number(today.promptTokens) || 0
        return {
          cachedTokens,
          promptTokens,
          hitCalls: Number(today.hitCalls) || 0,
          hitRate: promptTokens ? Math.round((cachedTokens / promptTokens) * 1000) / 1000 : 0,
        }
      })(),
      models,
      modelsToday,
      tags,
      fallback,
    }
  },

  /**
   * 一条 memory-log 记录里各字段的条数（抽取漏斗用）
   * {keep:[], loops:[], closed:[], drop:[], peer, t}
   */
  _funnel(cfg) {
    const file = path.join(this._dataDir(cfg), 'memory-log.jsonl')
    const out = {rounds: 0, keep: 0, loops: 0, closed: 0, drop: 0}
    let text = ''
    try {
      // 只读尾部，日志会一直增长
      const st = fs.statSync(file)
      const start = Math.max(0, st.size - 256 * 1024)
      const fd = fs.openSync(file, 'r')
      try {
        const buf = Buffer.alloc(st.size - start)
        fs.readSync(fd, buf, 0, buf.length, start)
        text = buf.toString('utf8')
        if (start > 0) text = text.slice(text.indexOf('\n') + 1)
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      return out
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        out.rounds++
        for (const k of ['keep', 'loops', 'closed', 'drop']) {
          if (Array.isArray(rec?.[k])) out[k] += rec[k].length
        }
      } catch { /* 坏行跳过 */ }
    }
    return out
  },

  /**
   * 摘要保留天数。以前这里写死 14，而 config.yaml 的 memory.digestDays 早就改成 365 —— 
   * 结果插件还记着，面板只显示两周。一律跟配置走。
   */
  _digestLimit(cfg) {
    const n = Number(cfg?.memory?.digestDays) || 0
    return n > 0 ? n : 365
  },

  /**
   * 两个补读队列，都是「对方说了、当时没接上」的消息：
   *   pending.json  她在场但没接上（超时 / 报错 / 额度掐断）→ 2 小时 TTL
   *   unread.json   她没错过、只是没被叫到的群聊           → 6 小时 TTL
   * 只数 TTL 内还认得回来的；过期的插件自己会扔，面板别拿来吓人。
   */
  _backlog(cfg) {
    const now = Date.now()
    const count = (file, ttl) => {
      const db = this._readJson(path.join(this._dataDir(cfg), file)) || {}
      let items = 0
      let peers = 0
      for (const list of Object.values(db)) {
        const fresh = (Array.isArray(list) ? list : [])
          .filter((x) => now - (Number(x?.at) || 0) < ttl)
        if (fresh.length) {
          peers++
          items += fresh.length
        }
      }
      return {items, peers}
    }
    return {
      pending: count('pending.json', 2 * 3600000),
      unread: count('unread.json', 6 * 3600000),
    }
  },

  /**
   * 告状与群动静。
   *
   * reports.json 是 notify.js 私聊发送失败时的留底（数组，插件侧最多 20 条、TTL 7 天）。
   * 她不会重试，等主人下次私聊时自己提一句 —— 所以积压条数是唯一的可见信号。
   *
   * gate.ambient* 是「私聊时顺便看一眼群里」的开关，纯环境感知，不调模型。
   */
  _notify(cfg) {
    const TTL = 7 * 86400000
    const now = Date.now()
    const raw = this._readJson(path.join(this._dataDir(cfg), 'reports.json'))
    const list = Array.isArray(raw) ? raw : []
    const live = list
      .filter((x) => x && now - (Number(x.at) || 0) < TTL)
      .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))

    const conf = cfg.affinity?.report ?? {}
    return {
      channel: String(conf.channel ?? 'off'),
      pending: live.length,
      total: list.length,
      ttlDays: TTL / 86400000,
      max: 20,
      items: live.map((x) => ({
        scene: String(x.scene ?? ''),
        groupName: String(x.groupName ?? ''),
        peerId: String(x.peerId ?? ''),
        quote: String(x.quote ?? ''),
        score: Number(x.score) || 0,
        at: Number(x.at) || 0,
      })),
      ambient: {
        enabled: cfg.gate?.ambient !== false,
        hours: Number(cfg.gate?.ambientHours ?? 3),
        groups: Number(cfg.gate?.ambientGroups ?? 2),
        lines: Number(cfg.gate?.ambientLines ?? 2),
      },
    }
  },

  /** 主动开口：今天发了几次 / 还差几次到上限 / 最后一次找的谁 */
  _proactive(cfg) {
    const p = cfg.proactive ?? {}
    const st = this._readJson(path.join(this._dataDir(cfg), 'proactive.json')) || {}
    const isToday = String(st.day ?? '') === dayKey()
    const sent = isToday ? (Number(st.sent) || 0) : 0
    const dailyMax = Number(p.dailyMax) || 2
    const last = Object.entries(st.last ?? {})
      .sort((a, b) => (Number(b[1]) || 0) - (Number(a[1]) || 0))[0] ?? ['', 0]
    const lastPeer = String(last[0] ?? '')
    // bot 的 fl/gl 拿不到时退回 names.json 的缓存名——私聊常常只有 wxid，那边反而有名字
    const [lastScene, lastId] = lastPeer.split(':')
    const lastName = lastPeer
      ? (lastScene === 'group' ? this._groupName(lastId) : this._nameOf(cfg, lastId))
      : ''
    return {
      enabled: !!p.enabled,
      windowStart: Number(p.windowStart ?? 9),
      windowEnd: Number(p.windowEnd ?? 23),
      dailyMax,
      sent,
      remaining: Math.max(0, dailyMax - sent),
      isToday,
      lastPeer,
      lastName,
      lastAt: Number(last[1]) || 0,
    }
  },

  overview() {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const owner = String(cfg.owner || '')
    const users = (cfg.gate?.users ?? []).map(String)
    const groups = (cfg.gate?.groups ?? []).map(String)

    let dirOk = false
    let dirWritable = false
    try {
      dirOk = fs.statSync(dataDir).isDirectory()
      fs.accessSync(dataDir, fs.constants.W_OK)
      dirWritable = true
    } catch {
      dirWritable = false
    }

    const chain = this._chain(cfg)
    const friends = this._friends()
    const groupList = this._groups()
    const peers = this._peers(cfg)
    const profile = this._readJson(path.join(dataDir, 'profile.json')) || {}
    const stickerCount = this._stickers(cfg)
    const stickerState = this._readJson(path.join(dataDir, 'sticker.json')) || {}
    const usage = this._usage(cfg)
    const backlog = this._backlog(cfg)
    const proactive = this._proactive(cfg)
    const notify = this._notify(cfg)
    const diary = this._diary(cfg, 1)
    const longterm = this._longterm(cfg, {limit: 1})

    let facts = 0
    let loops = 0
    for (const rec of Object.values(profile)) {
      facts += Array.isArray(rec?.facts) ? rec.facts.length : 0
      loops += Array.isArray(rec?.loops) ? rec.loops.length : 0
    }

    const checks = [
      {
        key: 'enabled',
        label: '插件已启用',
        level: cfg.enabled === false ? 'error' : 'ok',
        detail: cfg.enabled === false ? 'enabled: false，她不会说话' : '正常',
      },
      {
        key: 'owner',
        label: '主人 id',
        level: owner ? 'ok' : 'warn',
        detail: owner
          ? `${owner}${this._ownerHint(owner)}`
          : '未填：告状发不出去，好感度也不会锁定 100',
      },
      {
        key: 'gate.users',
        label: '私聊白名单',
        level: users.length ? 'ok' : 'warn',
        detail: users.length ? `${users.length} 人` : '为空：谁都不能唤醒她',
      },
      {
        key: 'gate.groups',
        label: '群白名单',
        level: groups.length ? 'ok' : 'warn',
        detail: groups.length ? `${groups.length} 个群` : '为空：群里不响应',
      },
      {
        key: 'llm',
        label: '模型端点',
        level: chain.some((t) => t.keyed) ? 'ok' : 'error',
        detail: chain.length
          ? chain.map((t) => `${t.tag}(${t.model}${t.keyed ? '' : '，无 key'})`).join(' → ')
          : '没有可用端点：检查 .env 的 DEEPSEEK_API_KEY',
      },
      {
        key: 'dataDir',
        label: '数据目录',
        level: !dirOk ? 'warn' : dirWritable ? 'ok' : 'error',
        detail: !dirOk ? `${dataDir}（还没创建，聊一句就有了）` : dirWritable ? dataDir : `${dataDir}（不可写）`,
      },
      {
        key: 'stickers',
        label: '表情包',
        level: stickerCount ? 'ok' : 'warn',
        detail: stickerCount ? `${stickerCount} 张，今日已发 ${Number(stickerState.count) || 0}/${cfg.stickers?.dailyMax ?? 30}` : 'stickers/ 里没有图片',
      },
      {
        key: 'backlog',
        label: '补读队列',
        level: backlog.pending.items ? 'warn' : 'ok',
        detail: backlog.pending.items
          ? `待接续 ${backlog.pending.items} 条（${backlog.pending.peers} 个会话）· 未读闲聊 ${backlog.unread.items} 条`
          : `无积压 · 未读闲聊 ${backlog.unread.items} 条（${backlog.unread.peers} 个会话）`,
      },
      {
        key: 'diary',
        label: '日记',
        level: diary.enabled === false ? 'warn' : diary.total ? 'ok' : 'warn',
        detail:
          diary.enabled === false
            ? '已关闭（diary.enabled: false），不写也不注入'
            : diary.total
              ? `${diary.total} 篇 · 最近 ${diary.days[0]?.label || diary.to} · 留 ${diary.keepDays} 天 · 注入近 ${diary.injectDays} 天`
              : `还没写过：次日第一次活动才补写昨天，昨天满 ${diary.minMessages} 条才写`,
      },
      {
        key: 'longterm',
        label: '长期记忆',
        level: longterm.enabled === false ? 'warn' : 'ok',
        detail:
          longterm.enabled === false
            ? '已关闭（longterm.enabled: false），不归档也不召回'
            : longterm.total
              ? `${longterm.total} 条 · ${longterm.peers} 个会话（顶掉 ${longterm.reasons.evicted} / 弃用 ${longterm.reasons.dropped} / 钉住 ${longterm.reasons.pinned}${longterm.sampled ? `，近 ${longterm.counted} 条取样` : ''}）`
              : '副库空着：事实卡被顶掉或被丢弃时才归档，只追加不删',
      },
      {
        key: 'budget',
        label: '今日预算',
        level: usage.mode === 'stop' ? 'error' : usage.mode === 'short' ? 'warn' : 'ok',
        detail: usage.limit ? `${usage.used}/${usage.limit}（${Math.round(usage.ratio * 100)}%，${usage.mode}）` : `今日 ${usage.used} token（不限）`,
      },
      {
        key: 'notify',
        label: '告状 / 群动静',
        level: notify.channel === 'off' || notify.pending ? 'warn' : 'ok',
        detail: [
          notify.channel === 'off' ? '告状通道关着（off）' : `告状走 ${notify.channel}`,
          notify.pending ? `${notify.pending} 条没送出去，等她下次私聊你时当面说` : '没有积压',
          notify.ambient.enabled
            ? `群动静 ${notify.ambient.hours}h / ${notify.ambient.groups} 群`
            : '群动静关着（私聊时看不到群里在聊什么）',
        ].join(' · '),
      },
    ]
    return {
      checks,
      cfg: {
        name: String(cfg.name || '荧'),
        enabled: cfg.enabled !== false,
        owner,
        ownerName: this._nameOf(cfg, owner),
        dataDir,
        dirOk,
        dirWritable,
        groupWake: String(cfg.gate?.groupWake ?? 'mention'),
        wakeProbability: Number(cfg.gate?.wakeProbability) || 0,
        delivery: String(cfg.reply?.delivery ?? 'auto'),
        maxChars: Number(cfg.reply?.maxChars) || 0,
        historyLimit: Number(cfg.memory?.historyLimit) || 0,
        temperature: Number(cfg.llm?.temperature) || 0,
        maxTokens: Number(cfg.llm?.maxTokens) || 0,
      },
      gate: {
        users,
        groups,
        usersDetail: users.map((id) => ({id, name: this._nameOf(cfg, id)})),
        groupsDetail: groups.map((id) => ({id, name: this._groupName(id)})),
      },
      llm: {chain},
      counts: {
        friends: friends.length,
        groups: groupList.length,
        peers: peers.length,
        privatePeers: peers.filter((p) => p.scene === 'private').length,
        groupPeers: peers.filter((p) => p.scene === 'group').length,
        facts,
        loops,
        stickers: stickerCount,
      },
      budget: usage,
      backlog,
      proactive,
      notify,
      // 日记 / 长期记忆的摘要（正文走 /diary、/longterm，概览里只放结论）
      diary: {
        enabled: diary.enabled,
        total: diary.total,
        keepDays: diary.keepDays,
        injectDays: diary.injectDays,
        minMessages: diary.minMessages,
        from: diary.from,
        to: diary.to,
        label: diary.days[0]?.label ?? '',
        lastAt: diary.lastAt,
      },
      longterm: {
        enabled: longterm.enabled,
        total: longterm.total,
        peers: longterm.peers,
        bytes: longterm.bytes,
        reasons: longterm.reasons,
        sampled: longterm.sampled,
        counted: longterm.counted,
        lastAt: longterm.lastAt,
      },
    }
  },

  /** 中文二字词，用来判"是不是同一件事"。和插件侧 words.js 不同源，只做粗略聚类。 */
  _bigrams (text) {
    const s = String(text ?? '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '')
    const out = new Set()
    for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2))
    return out
  },

  /**
   * 记忆星图：人 / 事实 / 未完的事，三种节点两种边。
   *
   * 边只有两类：归属（人 → 他名下那条）和同话题（两条事实共享一个"只有 2~4 条事实用到"的词）。
   * 共享太普遍的词不连（否则"觉得""什么"能把全图连成一片），只被一条用到的也不连。
   * 数据少的时候图就该是散的——不要为了好看放宽容。
   */
  /** 记忆大脑·实体抽取：跨事实 bigram 频率。无分词库，停用表过滤日常词。 */
  _topicEntities(profile) {
    const STOP = new Set(
      ('一个 什么 自己 他们 我们 你们 这个 那个 就是 还是 没有 不是 知道 觉得 现在 时候 ' +
       '这样 那样 有点 一下 不是 因为 但是 然后 可能 应该 直接 居然 竟然 突然 之后 以前 ' +
       '今天 昨天 明天 早上 晚上 中午 下午 凌晨 好像 反正 其实 确实 真的 不要 不用 ' +
       '不了 不能 不会 没有 就是 说好 说完 要我 称他 主人 这种 那种 多少 怎么 怎么办').split(/\s+/),
    )
    const grams = new Map()
    const addText = (text, ref) => {
      const t = String(text ?? '').replace(/[\s\p{P}\p{S}]+/gu, '')
      if (t.length < 4) return
      const seen = new Set()
      for (let i = 0; i + 2 <= t.length && i < 60; i++) {
        const g = t.slice(i, i + 2)
        if (STOP.has(g) || seen.has(g)) continue
        seen.add(g)
        const rec = grams.get(g) || { total: 0, refs: new Set() }
        rec.total += 1
        rec.refs.add(ref)
        grams.set(g, rec)
      }
    }
    for (const [peer, rec] of Object.entries(profile ?? {})) {
      for (const it of rec?.facts ?? []) addText(it?.v, `f:${peer}:${it?.v}`)
      for (const it of rec?.loops ?? []) addText(it?.v, `l:${peer}:${it?.v}`)
    }
    // 实体候选：出现在 ≥2 条不同记忆里的二元组，按热度取前 12
    const ents = [...grams.entries()]
      .filter(([, r]) => r.refs.size >= 2)
      .sort((a, b) => b[1].refs.size * 10 + b[1].total - (a[1].refs.size * 10 + a[1].total))
      .slice(0, 12)
      .map(([g, r]) => ({ name: g, refs: [...r.refs], total: r.total }))
    return ents
  },

  memoryGraph () {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const profile = this._readJson(path.join(dataDir, 'profile.json')) || {}

    const CATS = ['人', '称呼', '爱好', '口味', '其他', '未完的事']
    const catIndex = (k) => {
      const i = CATS.indexOf(k)
      return i < 0 ? CATS.indexOf('其他') : i
    }

    // 好感度：affinity.json 以 wxid 为键（无 person: 前缀），得分范围实测 -12..39
    const affinity = this._readJson(path.join(dataDir, 'affinity.json')) || {}
    const nodes = []
    const links = []
    const factIndex = []
    const entities = this._topicEntities(profile)
    const entityByName = new Map(entities.map((e, i) => [e.name, { eid: `e:${i}`, e }]))
    const byEntityNode = new Map()

    // 记忆覆盖率：见过的人（档案里存在）里有多少真的留下了事实。
    // 0 条事实的人不是「缺失」是「没发生」——他们不上图，但必须进这个分母，
    // 这个数掉下去说明她变钝，涨上去说明她真的在记人。
    const allPeers = Object.entries(profile)
    const seen = allPeers.length
    const withFacts = allPeers.filter(([, r]) => (Array.isArray(r?.facts) ? r.facts.length : 0) > 0).length
    const coverage = { seen, withFacts, ratio: seen ? Math.round((withFacts / seen) * 100) : 0 }

    // 证据健康：记忆链路升级后（原话层 + q 校验 + 老数据补核），星图也要能回答
    // 「这些星里多少有出处、多少没核实、多少压根没引用」。口径和 memoryHealth().evidence.source 一致。
    let factTotal = 0
    let srcVerified = 0
    let srcUnverified = 0
    let srcMissing = 0
    for (const [, r] of allPeers) {
      for (const it of (Array.isArray(r?.facts) ? r.facts : [])) {
        factTotal++
        if (it?.src?.ok === true) srcVerified++
        else if (it?.src?.ok === false) srcUnverified++
        else srcMissing++
      }
    }
    const evidence = {
      total: factTotal,
      verified: srcVerified,
      unverified: srcUnverified,
      missing: srcMissing,
      rate: factTotal ? Math.round((srcVerified / factTotal) * 1000) / 10 : 0
    }

    // 记忆空白名单：见过（档案里有人）但 0 事实 0 未完之事的真人（排除群）。
    // 这是「该提醒她去聊」的名单，比覆盖率本身更有行动价值。
    const blanks = []
    for (const [bpeer, brec] of allPeers) {
      if (String(bpeer).includes('@chatroom')) continue
      const bf = Array.isArray(brec?.facts) ? brec.facts.length : 0
      const bl = Array.isArray(brec?.loops) ? brec.loops.length : 0
      if (bf || bl) continue
      blanks.push({ peer: bpeer, name: this._peerName(bpeer), turns: Number(brec?.turns) || 0 })
    }
    blanks.sort((a, b) => b.turns - a.turns)

    for (const [peer, rec] of Object.entries(profile)) {
      const f = Array.isArray(rec?.facts) ? rec.facts : []
      const l = Array.isArray(rec?.loops) ? rec.loops : []
      // 只画有记忆的人：0 事实 0 未完之事的人不上图（没发生 ≠ 记坏了）
      if (!f.length && !l.length) continue

      const pid = `p:${peer}`
      // 群（xxx@chatroom）之前和真人一样画成「人」，读图会误解成「她记得某个人」
      const isGroup = String(peer).includes('@chatroom')
      const aff = Number(affinity[String(peer).replace(/^person:/, '')]?.score)
      const name = this._peerName(peer)
      // 星的大小 = 事实条数；星的亮度 = 带情绪的比例（渲染层读 raw.emoRatio）
      const emoCount = f.filter((it) => typeof it?.valence === 'number').length
      nodes.push({
        id: pid,
        name: isGroup ? `群·${name}` : name,
        category: 0,
        value: f.length,
        symbolSize: 10 + Math.min(24, f.length * 3.4),
        raw: {
          affinity: Number.isFinite(aff) ? aff : 0,
          isGroup,
          factCount: f.length,
          loopCount: l.length,
          emoCount,
          emoRatio: f.length ? emoCount / f.length : 0,
        },
      })

      f.forEach((it, i) => {
        const fid = `f:${peer}:${i}`
        const v = String(it?.v ?? '')
        // ok:false 的事实进不了对话（describe 已挡），星图也不该把它当有效记忆画亮。
        // 不删节点（还要能看到、能追溯），只降级并在 tooltip 标出。
        const demoted = it?.src?.ok === false
        nodes.push({
          id: fid,
          name: v.length > 14 ? `${v.slice(0, 14)}…` : v,
          category: catIndex(String(it?.k ?? '其他')),
          value: Number(it?.importance) || 0.3,
          symbolSize: demoted ? 4 : 4 + (Number(it?.importance) || 0.3) * 6,
          // 点开编辑要用的原始字段：k / v 一起构成定位（同类可能有多条，光 k 认不出是哪条）
          raw: {
            peer,
            k: String(it?.k ?? '其他'),
            v,
            importance: Number(it?.importance) || 0.3,
            pinned: !!it?.pinned,
            at: Number(it?.at) || 0,
            // 这条记忆是在哪说的：private / group:<room>。之前存着但没进图，星图上看不出来源
            scopes: Array.isArray(it?.scopes) ? it.scopes.slice(0, 4).map(String) : [],
            // 抽取管线已写入但一直没透出的三个字段（旧数据没有，新记忆自动带）
            valence: typeof it?.valence === 'number' ? it.valence : null,
            confidence: typeof it?.confidence === 'number' ? it.confidence : null,
            src: it?.src?.q ? String(it.src.q).slice(0, 60) : null,
            changedFrom: it?.changedFrom ? String(it.changedFrom).slice(0, 40) : null,
            // 提不提（#荧 别说 / 可以说）。scopes 管场合，say 管要不要主动说
            say: it?.say === 'never' ? 'never' : it?.say === 'ask' ? 'ask' : 'normal',
            // 出处核实状态：true=原话在聊天记录里定位到了；false=模型给的对不上；
            // null=没留引用（旧数据）。q 存在不等于已核实，这两个是分开的
            srcOk: typeof it?.src?.ok === 'boolean' ? it.src.ok : null,
            srcAt: Number(it?.src?.sayAt || it?.src?.at) || 0,
            // 出处没对上：进不了对话，星图上降级显示
            demoted,
          },
        })
        links.push({ source: pid, target: fid, value: 1, kind: 'owns', demoted })
        // 出处没对上的不参与话题聚类（它本来也进不了对话，不该污染话题网络）
        if (!demoted) factIndex.push({ id: fid, text: v, peer })
        for (const ent of entities) {
          if (!v.includes(ent.name)) continue
          const ekey = entityByName.get(ent.name).eid
          if (!byEntityNode.has(ekey)) {
            byEntityNode.set(ekey, true)
            nodes.push({ id: ekey, name: ent.name, category: 6, value: ent.refs.length, kind: 'entity' })
          }
          links.push({ source: ekey, target: fid, value: ent.refs.length, kind: 'mentions' })
        }
      })

      l.forEach((it, i) => {
        const lid = `l:${peer}:${i}`
        const v = String(it?.v ?? '')
        nodes.push({
          id: lid,
          name: v.length > 14 ? `${v.slice(0, 14)}…` : v,
          category: CATS.length - 1,
          value: Number(it?.importance) || 0.3,
          symbolSize: 4.5,
          // loops 之前不带 raw：前端拿不到重要度/时间，tooltip 只能显示默认 50%
          raw: {
            peer,
            k: '未完的事',
            v,
            importance: Number(it?.importance) || 0.3,
            pinned: false,
            at: Number(it?.at) || 0,
            scopes: Array.isArray(it?.scopes) ? it.scopes.slice(0, 4).map(String) : [],
          },
        })
        links.push({ source: pid, target: lid, value: 1, kind: 'owns' })
      })

      // 星座连线：同一个人身上跨类型的事，按时间连成故事线——
      // 「他在写代码」→「答应给我看」→「我说过不掺和」。有了连线才叫星座；
      // 同类事实是同一条记忆的改口，不连（改口已由 changedFrom 表达）。
      const seq = f
        .map((it, i) => ({ i, k: String(it?.k ?? '其他'), at: Number(it?.at) || 0, demoted: it?.src?.ok === false }))
        .filter((x) => !x.demoted)
        .sort((a, b) => a.at - b.at)
      for (let i = 1; i < seq.length; i++) {
        if (seq[i].k === seq[i - 1].k) continue
        links.push({ source: `f:${peer}:${seq[i - 1].i}`, target: `f:${peer}:${seq[i].i}`, value: 1, kind: 'chain' })
      }
    }

    // 同话题边：先统计每个二字词被几条事实用到，只留 2~4 条的（够特别又不孤立）
    const grams = factIndex.map((f) => this._bigrams(f.text))
    const df = new Map()
    for (const set of grams) for (const g of set) df.set(g, (df.get(g) || 0) + 1)

    for (let i = 0; i < factIndex.length; i++) {
      for (let j = i + 1; j < factIndex.length; j++) {
        let shared = 0
        for (const g of grams[i]) {
          const n = df.get(g) || 0
          if (n >= 2 && n <= 4 && grams[j].has(g)) shared++
        }
        if (shared >= 1) {
          links.push({
            source: factIndex[i].id,
            target: factIndex[j].id,
            value: shared,
            kind: 'topic',
          })
        }
      }
    }

    // 实体↔实体：两条记忆共提到同一实体 → 那两个实体关联
    const entityPairs = new Map()
    for (const e of entities) {
      for (const ref of e.refs) {
        for (const other of entities) {
          if (other.name === e.name) continue
          if (other.refs.includes(ref)) {
            const key = [e.name, other.name].sort().join('↔')
            entityPairs.set(key, (entityPairs.get(key) ?? 0) + 1)
          }
        }
      }
    }

    // 心境：valence -1..1，星图用它给银河上色（暖=正、冷=负）。mood.json 早就有，一直只在自我页用
    const moodRaw = this._readJson(path.join(dataDir, 'mood.json')) || {}
    const mood = { valence: Math.max(-1, Math.min(1, Number(moodRaw.valence) || 0)), at: Number(moodRaw.at) || 0 }

    return {
      nodes,
      links,
      categories: CATS,
      mood,
      coverage,
      evidence,
      blanks,
      entities: entities.map((e) => ({ name: e.name, total: e.total })),
      entityLinks: [...entityPairs.entries()]
        .filter(([, w]) => w >= 1)
        .map(([key, w]) => { const [a, b] = key.split('↔'); return { a, b, weight: w } }),
    }
  },

  /**
   * 聊天信息统计：好感榜 / 会话列表 / 事实卡 / 每日用量 / 最近对话。
   * 全部只读，条数都有上限，避免一次拉爆。
   */
  stats() {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const owner = String(cfg.owner || '')

    const affDb = this._readJson(path.join(dataDir, 'affinity.json')) || {}
    const affinity = Object.entries(affDb)
      .map(([id, r]) => {
        const isOwner = id === owner
        const score = isOwner ? 100 : Number(r?.score) || 0
        const level = this._level(score, isOwner)
        return {
          id,
          name: this._nameOf(cfg, id),
          score,
          level,
          label: this._label(level),
          tone: this._tone(level, isOwner),
          todayGain: Number(r?.todayGain) || 0,
          isOwner,
        }
      })
      .sort((a, b) => b.score - a.score)

    const profileDb = this._readJson(path.join(dataDir, 'profile.json')) || {}
    const peers = this._peers(cfg)

    const peerRows = peers.map((p) => {
      const rec = profileDb[p.peer]
      return {
        peer: p.peer,
        scene: p.scene,
        name: p.name,
        messages: this._lineCount(path.join(this._historyDir(cfg), p.file)),
        lastAt: p.lastAt,
        facts: Array.isArray(rec?.facts) ? rec.facts.length : 0,
        loops: Array.isArray(rec?.loops) ? rec.loops.length : 0,
      }
    })

    const cards = []
    const loops = []
    for (const [peer, rec] of Object.entries(profileDb)) {
      const name = this._peerName(peer)
      const facts = Array.isArray(rec?.facts) ? rec.facts : []
      if (facts.length) {
        cards.push({
          peer,
          name,
          items: [...facts]
            .sort((a, b) => (b.importance ?? 0.5) - (a.importance ?? 0.5))
            .slice(0, MAX_FACTS)
            .map((f) => ({
              k: String(f?.k ?? ''),
              v: String(f?.v ?? ''),
              t: String(f?.t ?? ''),
              importance: Number(f?.importance ?? 0.5),
              pinned: !!f?.pinned,
            })),
        })
      }
      for (const l of (Array.isArray(rec?.loops) ? rec.loops : []).slice(0, MAX_LOOPS)) {
        loops.push({peer, name, v: String(l?.v ?? ''), due: String(l?.due ?? ''), at: Number(l?.at) || 0})
      }
    }
    cards.sort((a, b) => b.items.length - a.items.length)

    const digestDb = this._readJson(path.join(dataDir, 'digests.json')) || {}
    const digests = Object.entries(digestDb)
      .map(([peer, rec]) => {
        const days = Array.isArray(rec?.days) ? rec.days : (rec?.day ? [rec] : [])
        return {
          peer,
          name: this._peerName(peer),
          days: days.slice(-this._digestLimit(cfg)).map((d) => ({
            day: String(d?.day ?? ''),
            label: String(d?.label ?? ''),
            text: String(d?.text ?? ''),
            n: Number(d?.n) || 0,
          })),
        }
      })
      .filter((d) => d.days.length)
      .sort((a, b) => (b.days[b.days.length - 1]?.day ?? '').localeCompare(a.days[a.days.length - 1]?.day ?? ''))

    // 最近对话：按会话取最后 6 条，最多 8 个会话
    const recent = peers.slice(0, 8).map((p) => ({
      peer: p.peer,
      name: p.name,
      rows: this._tail(path.join(this._historyDir(cfg), p.file), 6).map((r) => ({
        role: r.role === 'assistant' ? 'assistant' : 'user',
        who: r.role === 'assistant' ? String(cfg.name || '荧') : String(r.sender ?? '对方'),
        text: String(r.text ?? '').slice(0, 200),
        t: Number(r.t) || 0,
      })),
    }))

    return {
      affinity: affinity.slice(0, 50),
      peers: peerRows,
      cards,
      loops,
      digests,
      recent,
      usage: this._usage(cfg).days,
    }
  },

  /**
   * 图表数据 —— 面板上所有可视化都在这一份里拿。
   *
   * 每个会话只读尾部 400 条（256KB），够画 24 小时分布和每日量，也不会被大文件拖死。
   */
  metrics() {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const historyDir = this._historyDir(cfg)
    const owner = String(cfg.owner || '')
    const usage = this._usage(cfg)
    const peers = this._peers(cfg)

    /* ---------------- 消息：24 小时 / 每日 / 每会话 ---------------- */
    const byHour = new Array(24).fill(0)
    const dayMap = new Map()
    const peerRows = []
    let total = 0
    let chars = 0
    let counted = 0

    for (const p of peers) {
      const rows = this._tail(path.join(historyDir, p.file), 400, 256 * 1024)
      let n = 0
      for (const r of rows) {
        n++
        const t = Number(r.t) || 0
        if (t) {
          const d = new Date(t)
          if (!Number.isNaN(d.getTime())) {
            byHour[d.getHours()]++
            const k = dayKey(t)
            dayMap.set(k, (dayMap.get(k) || 0) + 1)
          }
        }
        chars += String(r.text ?? '').length
        counted++
      }
      total += n
      peerRows.push({peer: p.peer, name: p.name, scene: p.scene, count: n, lastAt: p.lastAt})
    }

    // 日期轴与用量对齐，缺的天补 0，折线才不断档
    const axis = usage.days.length
      ? usage.days.map((d) => d.day)
      : [...dayMap.keys()].sort().slice(-7)
    const byDay = axis.map((day) => ({day, count: dayMap.get(day) || 0}))

    const messageTop = [...peerRows].sort((a, b) => b.count - a.count).slice(0, 8)

    /* ---------------- 好感：6 段分布 + Top ---------------- */
    const affDb = this._readJson(path.join(dataDir, 'affinity.json')) || {}
    const affRows = Object.entries(affDb).map(([id, r]) => {
      const isOwner = id === owner
      const score = isOwner ? 100 : Number(r?.score) || 0
      const level = this._level(score, isOwner)
      return {
        id,
        name: this._nameOf(cfg, id),
        score,
        level,
        label: this._label(level),
        todayGain: Number(r?.todayGain) || 0,
        isOwner,
      }
    })

    // 36 档收成 6 段（+ 厌恶），柱子数才看得清
    const affBuckets = [
      {label: '厌恶', count: affRows.filter((a) => a.level === 0).length},
      ...GROUPS.map((g, i) => ({
        label: g,
        count: affRows.filter((a) => a.level >= i * 6 + 1 && a.level <= (i + 1) * 6).length,
      })),
    ]
    const affTop = [...affRows].sort((a, b) => b.score - a.score).slice(0, 8)
    const affAvg = affRows.length
      ? Math.round((affRows.reduce((n, a) => n + a.score, 0) / affRows.length) * 10) / 10
      : 0

    /* ---------------- 记忆：事实卡分布 / 抽取漏斗 / 摘要 ---------------- */
    const profileDb = this._readJson(path.join(dataDir, 'profile.json')) || {}
    const cardRows = []
    let facts = 0
    let loops = 0
    let turns = 0
    for (const [peer, rec] of Object.entries(profileDb)) {
      const f = Array.isArray(rec?.facts) ? rec.facts.length : 0
      const l = Array.isArray(rec?.loops) ? rec.loops.length : 0
      facts += f
      loops += l
      turns += Number(rec?.turns) || 0
      if (f) cardRows.push({peer, name: this._peerName(peer), count: f})
    }
    cardRows.sort((a, b) => b.count - a.count)

    const digestDb = this._readJson(path.join(dataDir, 'digests.json')) || {}
    let digestDays = 0
    for (const rec of Object.values(digestDb)) {
      const days = Array.isArray(rec?.days) ? rec.days : (rec?.day ? [rec] : [])
      digestDays += days.length
    }

    const funnel = this._funnel(cfg)

    /* ---------------- 表情 ---------------- */
    const stickerTotal = this._stickers(cfg)
    const stickerState = this._readJson(path.join(dataDir, 'sticker.json')) || {}
    const stickersToday = String(stickerState?.day ?? '') === dayKey()
      ? Number(stickerState?.count) || 0
      : 0

    /* ---------------- 关系 ---------------- */
    const friends = this._friends()
    const groupList = this._groups()
    const gateUsers = (cfg.gate?.users ?? []).map(String)
    const gateGroups = (cfg.gate?.groups ?? []).map(String)
    const fset = new Set(friends.map((f) => f.id))
    const gset = new Set(groupList.map((g) => g.id))

    return {
      at: Date.now(),
      usage: {
        days: usage.days,
        used: usage.used,
        calls: usage.calls,
        limit: usage.limit,
        ratio: usage.ratio,
        mode: usage.mode,
        models: usage.models,
        modelsToday: usage.modelsToday,
        tags: usage.tags,
        fallback: usage.fallback,
      },
      messages: {
        total,
        avgChars: counted ? Math.round(chars / counted) : 0,
        avgPerPeer: peerRows.length ? Math.round(total / peerRows.length) : 0,
        byDay,
        byHour: byHour.map((count, hour) => ({hour, count})),
        top: messageTop,
      },
      scenes: {
        private: peers.filter((p) => p.scene === 'private').length,
        group: peers.filter((p) => p.scene === 'group').length,
      },
      affinity: {
        total: affRows.length,
        avg: affAvg,
        buckets: affBuckets,
        top: affTop,
      },
      memory: {
        facts,
        loops,
        turns,
        digestDays,
        cards: cardRows.slice(0, 8),
        funnel,
      },
      stickers: {total: stickerTotal, today: stickersToday},
      relation: {
        friends: friends.length,
        groups: groupList.length,
        gateUsers: gateUsers.length,
        gateGroups: gateGroups.length,
        missingUsers: gateUsers.filter((u) => !fset.has(u)).length,
        missingGroups: gateGroups.filter((g) => !gset.has(g)).length,
      },
      llm: {chain: this._chain(cfg)},
    }
  },

  /**
   * 实时数：给前端轮询用，只碰内存和几个小文件，别在这里做全量扫描。
   */
  live() {
    const cfg = this._cfg()
    const usage = this._usage(cfg)
    const peers = this._peers(cfg)
    const bots = this._botEntries()
    const stickerState = this._readJson(path.join(this._dataDir(cfg), 'sticker.json')) || {}
    // 运行状态快照（index.js 定时写 perf.json）：cpu/内存——概览页「运行状态」卡数据源
    const perf = this._readJson(path.join(this._dataDir(cfg), 'perf.json')) || null

    let uptimeMs = 0
    for (const b of bots) {
      const ms = Number(b.uptimeMs) || 0
      if (ms > uptimeMs) uptimeMs = ms
    }

    return {
      at: Date.now(),
      online: bots.length > 0,
      uptimeMs,
      perf: perf ? {
        at: Number(perf.at) || 0,
        cpu: Number(perf.cpu) || 0,
        rssMb: Number(perf.rssMb) || 0,
        heapMb: Number(perf.heapMb) || 0,
        latency: perf.latency && typeof perf.latency === 'object' ? perf.latency : null,
      } : null,
      todayTokens: usage.used,
      todayCalls: usage.calls,
      cache: usage.cache,
      ratio: usage.ratio,
      mode: usage.mode,
      peers: peers.length,
      lastAt: peers[0]?.lastAt || 0,
      stickersToday: String(stickerState?.day ?? '') === dayKey() ? Number(stickerState?.count) || 0 : 0,
      models: usage.modelsToday.slice(0, 5),
    }
  },

}

export default stats
