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

/** 从 LumiData 拆出的「narrative」模块：纯方法对象，用 mixin 装到 prototype */
export const narrative = {

  /**
   * 她此刻的内在状态。数据来自 dataDir 下三个小文件：
   *   mood.json       { valence, cause, at }        当前心境值与触发原因
   *   habit.json      { habits: { key: {kind,hits,at,seen} } }  学到的口癖
   *   reflection.json { last, done: [{day, insights[]}] }       每日自省
   */
  self() {
    const dir = this._dataDir(this._cfg())
    const mood = this._readJson(path.join(dir, 'mood.json')) || {}
    const habitMap = this._readJson(path.join(dir, 'habit.json'))?.habits || {}
    const refl = this._readJson(path.join(dir, 'reflection.json')) || {}

    const habits = Object.entries(habitMap)
      .map(([key, v]) => ({key, kind: v?.kind || '', hits: v?.hits || 0, at: v?.at || 0}))
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 8)

    const lastDone = (refl.done || []).slice(-1)[0] || null
    return {
      mood: {
        valence: Number(mood.valence ?? 0),
        cause: mood.cause || '',
        at: mood.at || 0,
      },
      habits,
      reflection: {
        last: refl.last || 0,
        day: lastDone?.day || '',
        insights: lastDone?.insights || [],
      },
    }
  },

  /**
   * 今天：她这一天是怎么过的（面板用）。
   * 口径和插件里的 core/daylog.js 一致：说了几句、主动几次、早晚说过没、为什么安静。
   */
  day () {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const day = dayKey()
    const DROP = {
      'no-candidate': '没有够格的人',
      rest: '没得聊，歇着',
      'dice-miss': '掷骰子没中',
      'no-group-context': '群里没人说话',
      'group-hot': '群里正热，不想打断',
      'fabricated-action': '想说的是编的，撤了',
      'repeated-ask': '差点重复提问，撤了',
    }

    let mine = 0
    let theirs = 0
    let first = 0
    let last = 0
    let peers = 0
    try {
      const dir = path.join(dataDir, 'history')
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.jsonl')) continue
        let any = false
        for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
          if (!line) continue
          let r = null
          try { r = JSON.parse(line) } catch { continue }
          if (dayKey(r?.t) !== day) continue
          any = true
          if (r.role === 'assistant') mine++
          else theirs++
          const t = Number(r.t) || 0
          if (!first || (t && t < first)) first = t
          if (t > last) last = t
        }
        if (any) peers++
      }
    } catch { /* 没有 history 就当今天没说话 */ }

    const pro = this._readJson(path.join(dataDir, 'proactive.json')) || {}
    const greet = this._readJson(path.join(dataDir, 'greet.json')) || {}
    const marks = greet?.byDay?.[day] ?? {}
    const roll = pro?.lastRoll && dayKey(pro.lastRoll.at) === day ? pro.lastRoll : null

    let quiet = ''
    if (!mine) {
      if (roll && !roll.hit) quiet = DROP[roll.drop] || '主动那轮没成'
      else quiet = '今天一直没人说话'
    }

    return {
      at: Date.now(),
      day, mine, theirs, peers, first, last,
      proactive: {
        sent: pro.day === day ? Number(pro.sent) || 0 : 0,
        last: roll ? { hit: !!roll.hit, drop: String(roll.drop || ''), text: DROP[roll.drop] || '' } : null,
      },
      greet: {
        morning: Object.keys(marks).some((k) => k.startsWith('morning:')),
        night: Object.keys(marks).some((k) => k.startsWith('night:')),
      },
      quiet,
    }
  },

  /**
   * 「她的一天」聚合：计划 / 上课 / 心事 / 世界反馈 / 自我时间线 / 话题偏好 / 心情底子。
   * 有数据就返回，没数据给空数组——面板画空态，这里不编。
   * 口径按《交接-后台适配.md》：study.source 要区分 subtitle（真看到字幕）/ meta（只看了标题）。
   */
  life () {
    const cfg = this._cfg()
    const dataDir = this._dataDir(cfg)
    const read = (f) => this._readJson(path.join(dataDir, f))

    // 落盘名是 day-plan.json（core/plan.js）；兼容旧的 plan.json
    const planRaw = read('day-plan.json') || read('plan.json') || {}
    const studyRaw = read('study.json') || {}
    const selfmood = read('selfmood.json') || null
    // 此刻的心情在 mood.json（底子在 selfmood.json）。两个是两回事：
    // 底子一天算一次，此刻会被一句话打下去再慢慢弹回来。混成一个数会误导。
    const moodRaw = read('mood.json') || {}
    const wishRaw = read('wish.json') || {}
    const selftimeRaw = read('selftime.json') || {}
    const topicRaw = read('topic-weight.json') || {}

    // 她最近刷到的：摄入 cron 已写好的 watch.json 快照，生活页做轻量入口
    // （不重复摄入逻辑，也不搬记忆页那条可编辑的「她刷了啥」详情——那里才是全量 + 口味偏好）
    const watchRaw = read('watch.json') || {}
    // watch.json 是滚动累加的（含前几天）。2026-12-02 修：原实现只取今天，
    // 但摄入 cron 每天未必两源都有（今天只有抖音 6 条、B站 0 条），导致"各 6 条 = 12"的设计落空。
    // 2026-12-21 定版：**B站 / 抖音 / 微博 三行，每行 5 条**（三端日配额统一 5 条）。
    //   - B站/抖音来自 watch.json；微博来自 weibo-feed.jsonl 的 v1 帖子（kind=post+热评摘要），
    //     取最近 5 条；没抓到就空着，前端仍保留该行标题并显示"今天没刷"。
    const WATCH_PER_SRC = 5
    const watchItems = Array.isArray(watchRaw.items) ? watchRaw.items : []
    const bySource = {}
    for (const it of watchItems) {
      const k = String(it.source || 'unknown')
      ;(bySource[k] || (bySource[k] = [])).push(it)
    }
    // 微博帖子（只读学习源）→ 映射成 watch 卡片结构（source 用中文，前端直接显示"微博"）
    const weiboRows = (() => {
      try {
        const raw = fs.readFileSync(path.join(dataDir, 'weibo-feed.jsonl'), 'utf8')
        return raw.trim().split('\n').filter(Boolean)
          .map((l) => { try { return JSON.parse(l) } catch { return null } })
          .filter((r) => r && r.kind === 'post' && r.text)
          .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
          .slice(0, WATCH_PER_SRC)
          .map((r) => {
            const cmts = (Array.isArray(r.comments) ? r.comments : [])
              .map((c) => String(c && c.text || '').trim()).filter(Boolean)
            return {
              v: `微博 · ${String(r.q || '刷到')}`,
              title: String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 64),
              source: '微博',
              url: r.url ? String(r.url) : undefined,
              at: Number(r.at) || 0,
              content: (cmts.length ? '热评：' + cmts.slice(0, 2).join(' / ') : '').slice(0, 140),
              why: `在微博刷到的「${String(r.q || '话题')}」帖子`,
              day: r.at ? dayKey(Number(r.at)) : '',
              used: false
            }
          })
      } catch { return [] }
    })()
    if (weiboRows.length) bySource.weibo = weiboRows
    // 每个来源按时间倒序取最近 5 条；顺序固定 B站 → 抖音 → 微博（其他来源兜底跟后）
    const watchPicked = ['bilibili', 'douyin', 'weibo', ...Object.keys(bySource).filter((k) => !['bilibili', 'douyin', 'weibo'].includes(k))]
      .flatMap((k) => (bySource[k] || []).slice().sort((a, b) => Number(b.at || 0) - Number(a.at || 0)).slice(0, WATCH_PER_SRC))
    const watch = watchPicked
      .slice(0, WATCH_PER_SRC * 3)
      .map((it) => ({
        v: String(it.v || ''),
        title: it.title != null ? String(it.title) : undefined,
        source: String(it.source || ''),
        url: it.url != null ? String(it.url) : undefined,
        at: Number(it.at) || 0,
        // 生活页要回答「刷了啥、讲了什么」，所以带上摄入时写好的摘要与她点进去的理由
        content: String(it.content || '').slice(0, 160),
        why: String(it.why || '').slice(0, 60),
        day: String(it.day || ''),
        // used = 这条已经被她拿去主动开过口。刷了一堆一条没提，和刷了就聊，是两件事
        used: !!it.used,
      }))

    // 她的作品：atlas 目录里最新那张图。前端拿它做入口，也顺便报「几个人点亮了」
    const atlas = (() => {
      try {
        const dir = path.join(dataDir, 'atlas')
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
        let best = null
        let at = 0
        for (const f of files) {
          const p = path.join(dir, f)
          const st = fs.statSync(p)
          if (st.mtimeMs <= at) continue
          const raw = this._readJson(p)
          if (!raw?.book) continue
          at = st.mtimeMs
          best = {
            book: String(raw.book),
            nodes: Array.isArray(raw.nodes) ? raw.nodes.length : 0,
            met: Array.isArray(raw.nodes) ? raw.nodes.filter((n) => Number(n.met) > 0).length : 0,
            edges: Array.isArray(raw.edges) ? raw.edges.length : 0,
            pct: Number(raw.progress?.pct) || 0,
            at: Number(raw.generatedAt) || 0,
            url: '/guoba/lumi-cockpit/atlas.html',
          }
        }
        return best
      } catch {
        return null
      }
    })()

    // 在读：reading.json 是「一段段真读」的进度 + 她写下的原话；
    // 进度口径 = 已读字数 / 本书字数（manifest），没有书时不编书名，只报书架数量
    const readingRaw = read('reading.json') || {}
    const shelf = (() => {
      try {
        const raw = this._readJson(path.join(this.dir, 'books', 'manifest.json'))
        return Array.isArray(raw) ? raw : []
      } catch { return [] }
    })()
    const curBook = shelf.find((b) => String(b?.title) === String(readingRaw.title || '')) || null
    const bookChars = Number(curBook?.chars) || 0
    const bookOffset = Number(readingRaw.offset) || 0
    const reading = {
      title: String(readingRaw.title || ''),
      author: String(curBook?.author || ''),
      why: String(curBook?.why || ''),
      chars: bookChars,
      offset: bookOffset,
      pct: bookChars ? Math.min(100, Math.round((bookOffset / bookChars) * 1000) / 10) : 0,
      chunks: Math.floor(bookOffset / 1000),
      startedAt: Number(readingRaw.startedAt) || 0,
      lastAt: Number(readingRaw.lastAt) || 0,
      lines: (Array.isArray(readingRaw.lines) ? readingRaw.lines : [])
        .slice(-3)
        .reverse()
        .map((l) => ({ at: Number(l.at) || 0, line: String(l.line || '') })),
      dropped: (Array.isArray(readingRaw.dropped) ? readingRaw.dropped : []).length,
      finished: Number(readingRaw.finished) || 0,
      shelfCount: shelf.length,
      shelfNames: shelf.slice(0, 8).map((b) => String(b?.title || '')),
    }

    // 当前在做：和 core/plan.js 同口径（本地时间），面板不用再理解一遍
    const d = new Date()
    const h = d.getHours() + d.getMinutes() / 60
    const planItems = (Array.isArray(planRaw.items) ? planRaw.items : []).map((it) => ({
      from: Number(it.from) || 0,
      to: Number(it.to) || 0,
      what: String(it.what || ''),
      note: String(it.note || ''),
      // 这两个字段以前在后端被丢掉了：前端画得出 ✓/✗/? 和退出条件，
      // 但 API 从来没给过——于是标记永远不出现，stop 也永远看不见。
      done: it.done === true || it.done === false || it.done === 'skip' || it.done === '?' ? it.done : null,
      stop: String(it.stop || ''),
      now: h >= Number(it.from) && h < Number(it.to),
    }))
    const doing = planItems.find((x) => x.now) || null

    // 世界怎么回的：今天统计 + 最近三条（这是后果，不是分数）
    let world = { today: { replied: 0, noReply: 0 }, recent: [] }
    try {
      const rows = fs.readFileSync(path.join(dataDir, 'world.jsonl'), 'utf8')
        .split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l) } catch { return null } })
        .filter(Boolean)
      const today = rows.filter((r) => dayKey(r.at) === dayKey())
      world = {
        today: {
          replied: today.filter((r) => r.kind === 'replied').length,
          noReply: today.filter((r) => r.kind !== 'replied').length,
        },
        recent: rows.slice(-3).reverse().map((r) => ({
          at: Number(r.at) || 0,
          kind: String(r.kind || ''),
          mine: String(r.mine || '').slice(0, 48),
        })),
      }
    } catch { /* 没有 world.jsonl = 还没样本，不是错误 */ }

    const topics = Object.entries(topicRaw.weights || {})
      .map(([cat, v]) => ({ cat, w: Number(v?.v) || 0, at: Number(v?.at) || 0 }))
      .sort((a, b) => b.w - a.w)

    // 她喜欢看什么：两套口径摆在一起才有意义——
    //   实刷 = taste.json（video.writeTasteSnapshot 写的，占比合计 100%）
    //   设定 = config 的 video.interests（人设里写的方向）
    // 只放实刷会让人以为"她就这口味"，只放设定又会自信地骗自己；两个都放，差多少一眼看得出。
    const tasteRaw = read('taste.json') || {}
    const tasteItems = (Array.isArray(tasteRaw.items) ? tasteRaw.items : [])
      .map((t) => ({ topic: String(t.topic || ''), share: Number(t.share) || 0, n: Number(t.n) || 0, pm: Number(t.pm) || 0 }))
      .filter((t) => t.topic)
    const byTopic = new Map(tasteItems.map((t) => [t.topic, t]))
    // 配置里的名字是自然语言，和词表不一定同字：生活日常 → 生活；治愈没有对应类，只能记 0
    const ALIAS = { 生活日常: '生活' }
    const cfgInterests = Array.isArray(cfg.video?.interests) ? cfg.video.interests.map(String) : []
    const interestSet = cfgInterests.map((name) => {
      const key = ALIAS[name] !== undefined ? ALIAS[name] : name
      const hit = byTopic.get(key)
      return { name, share: hit ? hit.share : 0, n: hit ? hit.n : 0 }
    })
    const interest = {
      at: Number(tasteRaw.at) || 0,
      windowDays: Number(tasteRaw.windowDays) || 30,
      halfLife: Number(tasteRaw.halfLife) || 14,
      rows: Number(tasteRaw.rows) || 0,
      classified: Number(tasteRaw.classified) || 0,
      items: tasteItems,
      set: interestSet,
      // 设定里写了、她一次都没刷到的——这是"人设和现实的距离"，比任何百分比都值得看
      never: interestSet.filter((s) => !s.n).map((s) => s.name),
      // 她学到的反馈（哪类话题对方愿意接），topic-weight.json 还没生成时就是空
      learned: topics,
    }

    // 此刻心境：mood.json 的当前值 + 最近 7 天每天最后一个值（趋势）。
    // 只给读，不在这里算新的——算心境是 core/mood.js 的事，面板不重复一遍逻辑。
    const moodNow = {
      valence: Number(moodRaw.valence) || 0,
      cause: String(moodRaw.cause || ''),
      at: Number(moodRaw.at) || 0
    }
    const moodTrend = (() => {
      const hist = Array.isArray(moodRaw.hist) ? moodRaw.hist : []
      const byDay = new Map()
      for (const h of hist) {
        const at = Number(h?.at) || 0
        if (!at) continue
        byDay.set(dayKeyOf(at), Math.max(-1, Math.min(1, Number(h?.v) || 0)))
      }
      // 补今天：mood.json 的当前值可能还没写进 hist
      if (moodNow.at) byDay.set(dayKeyOf(moodNow.at), Math.max(-1, Math.min(1, moodNow.valence)))
      return [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-7)
        .map(([day, v]) => ({ day, v }))
    })()

    return {
      at: Date.now(),
      day: planRaw.day || dayKey(),
      // self：这几条是她早上自己想出来的，还是程序抽的。why/pick 是她当时的理由与搜索词，
      // 留痕用——面板要能看出"她自己排的"和"抽的"区别，否则这个改造在界面上等于没发生
      plan: {
        items: planItems,
        doing,
        self: !!planRaw.self,
        // 今天是什么日子：normal / light（减负）/ reset（重置）。
        // 不透传这两个字段，前端就永远画不出"今天允许自己少做点"——她崩了也看不出来。
        mode: String(planRaw.mode || 'normal'),
        reason: String(planRaw.reason || ''),
        why: String(planRaw.why?.aim || ''),
        query: String(planRaw.pick?.query || ''),
        book: String(planRaw.pick?.book || ''),
        lastResult: String(planRaw.lastArrange?.result || '')
      },
      study: { days: (Array.isArray(studyRaw.days) ? studyRaw.days : []).slice(-5).reverse() },
      wish: (Array.isArray(wishRaw.items) ? wishRaw.items : []).filter((x) => !x.done).slice(0, 5),
      world,
      selftime: (Array.isArray(selftimeRaw.entries) ? selftimeRaw.entries : []).slice(-6).reverse(),
      topics,
      interest,
      watch,
      reading,
      atlas,
      mood: {
        // 底子：一天算一次。此刻的心情在 mood.json，两个必须分开展示，混在一起会误导。
        base: selfmood
          ? {
              day: String(selfmood.day || ''),
              valence: Number(selfmood.valence) || 0,
              note: String(selfmood.note || ''),
              parts: Array.isArray(selfmood.parts) ? selfmood.parts : []
            }
          : null,
        // 此刻：被对话打出来的，6 小时半衰期衰减回底子
        now: moodNow,
        // 最近 7 天每天最后一个值：看的是"这几天她过得怎么样"，不是逐条事件
        trend: moodTrend
      },
      // 生活层增强（2026-12-02）：今日主线摘要 + 健康度信号。
      // 只读计算，不落盘、不编数据；前端 life-enhance.js 用它做展示。
      headline: this._lifeHeadline({ planRaw, moodNow, wishRaw: wishRaw, watchItems: watch }),
      health: this._lifeHealth({ todayWatch: watch, wishRaw: wishRaw, moodNow, moodTrend, planItems })
    }
  },

  /**
   * 今日主线：三句话以内说清「她今天在做什么 / 心情怎样 / 有没有惦记的事」。
   * 只用已有数据，缺失就不写那一句——不编。
   */
  _lifeHeadline ({ planRaw, moodNow, wishRaw, watchItems }) {
    const parts = []
    const doing = String(planRaw?.doing?.what || planRaw?.doing || '').trim()
    const mode = String(planRaw?.mode || 'normal')
    if (doing) parts.push(`正在做「${doing.slice(0, 24)}」`)
    else if (mode === 'light') parts.push('今天允许自己少做点')
    else if (mode === 'reset') parts.push('今天重置了节奏')
    const v = Number(moodNow?.valence)
    if (Number.isFinite(v) && v !== 0) parts.push(v > 0 ? '此刻心情不错' : '此刻有点低落')
    const wishes = Array.isArray(wishRaw?.items) ? wishRaw.items.filter((x) => !x.done) : []
    if (wishes.length) parts.push(`惦记着「${String(wishes[0]?.v || wishes[0]?.text || '').slice(0, 20)}」`)
    if ((watchItems || []).length) parts.push(`今天刷到 ${watchItems.length} 条`)
    return { text: parts.join(' · '), empty: parts.length === 0 }
  },

  /**
   * 生活层健康度：暴露可迭代的信号，不是打分。
   * 每项 {ok, label, hint}，ok=false 表示值得关注。
   */
  _lifeHealth ({ todayWatch, wishRaw, moodNow, moodTrend, planItems }) {
    const out = []
    const watched = (todayWatch || []).length
    const used = (todayWatch || []).filter((x) => !!x.used).length
    out.push({
      key: 'watch-use', ok: !(watched >= 6 && used === 0),
      label: '摄入→表达', hint: watched >= 6 && used === 0 ? `刷了 ${watched} 条，一条没拿去开口` : `${used}/${watched} 条被拿去开口`
    })
    const wishes = Array.isArray(wishRaw?.items) ? wishRaw.items.filter((x) => !x.done) : []
    out.push({
      key: 'wish', ok: wishes.length > 0,
      label: '心事沉淀', hint: wishes.length ? `${wishes.length} 件没做完的事` : '最近没有心事，可能没沉淀'
    })
    const trend = Array.isArray(moodTrend) ? moodTrend.slice(-3) : []
    const flat = trend.length === 3 && trend.every((t) => Math.abs(Number(t.v) || 0) < 0.05)
    out.push({
      key: 'mood', ok: !flat,
      label: '心情起伏', hint: flat ? '连续 3 天心情几乎持平' : '这几天心情有起伏'
    })
    const done = (planItems || []).filter((x) => x.done === true).length
    out.push({
      key: 'plan', ok: !((planItems || []).length >= 3 && done === 0),
      label: '计划推进', hint: (planItems || []).length >= 3 && done === 0 ? '排了几件事，一件没完成' : `${done}/${(planItems || []).length} 件已完成`
    })
    return out
  },

  /**
   * 说法演化：<dataDir>/drift.json → { traits:[已生效], items:[待批] }
   * 面板只做两件事：看、批准/驳回。判定逻辑在 lumi 里，这里只改状态。
   */
  drift () {
    const cfg = this._cfg()
    const db = this._readJson(path.join(this._dataDir(cfg), 'drift.json')) || {}
    const norm = (x) => ({
      id: String(x?.id || ''),
      kind: x?.kind === 'length' ? 'length' : 'wording',
      text: String(x?.text || ''),
      why: String(x?.why || ''),
      at: Number(x?.at) || 0,
      evidence: (Array.isArray(x?.evidence) ? x.evidence : [])
        .slice(0, 3).map((e) => String(e?.q || '')).filter(Boolean),
    })
    const traits = (Array.isArray(db.traits) ? db.traits : []).map(norm)
    const items = (Array.isArray(db.items) ? db.items : [])
      .filter((x) => x?.status === 'pending').map(norm)
    return { at: Date.now(), last: Number(db.last) || 0, max: 3, traits, items }
  },

  /** 批准 / 驳回一条说法演化。直接改写 drift.json（同 loopAction 的原子写） */
  driftAction ({ id, action } = {}) {
    const cfg = this._cfg()
    const file = path.join(this._dataDir(cfg), 'drift.json')
    const db = this._readJson(file) || { traits: [], items: [] }
    const key = String(id || '').trim()
    const item = (Array.isArray(db.items) ? db.items : []).find((x) => String(x?.id) === key)
    if (!item) return { ok: false, error: '没有这条' }
    if (item.status !== 'pending') return { ok: false, error: '已经处理过了' }

    const now = Date.now()
    if (action === 'reject') {
      item.status = 'rejected'
      item.doneAt = now
    } else if (action === 'approve') {
      const traits = Array.isArray(db.traits) ? db.traits : []
      if (traits.length >= 3) return { ok: false, error: '已经生效 3 条，先撤回一条' }
      db.traits = [...traits, {
        id: item.id,
        kind: item.kind,
        text: item.text,
        evidence: item.evidence ?? [],
        at: now,
      }]
      item.status = 'approved'
      item.doneAt = now
    } else {
      return { ok: false, error: '未知操作' }
    }

    try {
      const dir = path.dirname(file)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      return { ok: false, error: `写入失败：${e?.message || e}` }
    }
    return { ok: true }
  },

  /**
   * 老师待采纳 → 采纳（2026-12-15）：后台在「老师」清单上点一下「采纳」时调用。
   * 只往 dataDir()/teacher-adopt.json 追加一条 {id, issue, why, answer, by, at}；
   * lumi 那边每 15 秒一次的 cron（荧 后台采纳）会自己取走、调 learn.adoptIssue
   * 收成她的表达经验（跟 #荧 老师 采纳 <序号> 同一条路），结果记 teacher-adopt-log.jsonl。
   *
   * 为什么不直接改 learn.json：那份文件在 lumi 进程里有内存 cache，外面写了会被
   * 下一次 save 整份盖回去；而且规则表（ISSUE_RULES）只在 lumi 的 learn.js 一份。
   */
  teacherAdopt ({ issue = '', why = '', answer = '', by = 'panel' } = {}) {
    const cfg = this._cfg()
    const name = String(issue ?? '').trim()
    if (!name) return { ok: false, error: '缺少问题类型' }
    const file = path.join(this._dataDir(cfg), 'teacher-adopt.json')
    let db = this._readJson(file)
    if (!Array.isArray(db)) db = []
    db = db.filter((x) => x && typeof x === 'object')
    const now = Date.now()
    // 同一条 10 分钟内只排一次：防手快点两下、防刷新页面后重复点
    const dup = db.find((x) => String(x.issue ?? '') === name && Math.abs(now - Number(x.at ?? 0)) < 600000)
    if (dup) return { ok: true, queued: db.length, dup: true }
    db.push({
      id: `ad_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      issue: name.slice(0, 20),
      why: String(why ?? '').slice(0, 80),
      answer: String(answer ?? '').slice(0, 80),
      by: String(by ?? 'panel').slice(0, 24),
      at: now,
    })
    if (db.length > 30) db = db.slice(-30)
    try {
      const dir = path.dirname(file)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      const tmp = `${file}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } catch (e) {
      return { ok: false, error: `写入失败：${e?.message || e}` }
    }
    return { ok: true, queued: db.length, dup: false }
  },

}

export default narrative
