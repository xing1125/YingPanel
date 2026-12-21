import fs from 'node:fs'
import path from 'node:path'

/**
 * 荧（lumi）面板数据层 —— 微博只读学习（weibo）轻模块（2026-12-20）。
 *
 * 数据源全部是 lumi 落盘文件（只读，不 import lumi 插件代码）：
 *   <dataDir>/weibo-state.json    运行态：day/reqCount/backoffUntil/v1Count/topicIdx 等
 *   <dataDir>/weibo-topics.json   最新一次安全热搜快照
 *   <dataDir>/weibo-feed.jsonl    流水：kind=hot 热搜 / kind=post 帖子（含热评）
 *   <dataDir>/net.json            自学池（取 src.platform === 'weibo' 的条目）
 *
 * 安全：weibo.cookie **绝不**从配置里读出返回——只给 hasCookie 布尔值。
 */

export const weibo = {
  weibo() {
    const cfg = this._cfg()
    const wc = cfg?.weibo ?? {}
    const dir = this._dataDir(cfg)
    const st = this._readJson(path.join(dir, 'weibo-state.json')) || {}
    const topicsSnap = this._readJson(path.join(dir, 'weibo-topics.json')) || null
    let feed = []
    try {
      const raw = fs.readFileSync(path.join(dir, 'weibo-feed.jsonl'), 'utf8')
      feed = raw.trim().split('\n').filter(Boolean)
        .map((l) => { try { return JSON.parse(l) } catch { return null } })
        .filter(Boolean)
    } catch { feed = [] }
    const posts = feed.filter((r) => r?.kind === 'post')
    const hots = feed.filter((r) => r?.kind === 'hot')
    const net = this._readJson(path.join(dir, 'net.json')) || {}
    const learned = (Array.isArray(net.items) ? net.items : [])
      .filter((x) => x?.src?.platform === 'weibo')
      .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
      .map((x) => ({
        v: String(x.v ?? ''), status: String(x.status ?? ''), used: Number(x.used) || 0,
        confidence: Number(x.confidence) || 0, at: Number(x.at) || 0,
        ref: String(x.src?.ref ?? ''), url: String(x.src?.url ?? '')
      }))

    const dayKey = (now = Date.now()) => {
      const d = new Date(now)
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    }
    const today = dayKey()
    const todayReq = st.day === today ? Number(st.reqCount) || 0 : 0
    const todayV1 = st.v1Day === today ? Number(st.v1Count) || 0 : 0

    // feed 倒序（新在前）并压字段：只给页面要用的
    const feedOut = feed.slice(-40).reverse().map((r) => r.kind === 'post'
      ? {
          kind: 'post', at: Number(r.at) || 0, q: String(r.q || ''), mid: String(r.mid || ''),
          author: String(r.author || ''), text: String(r.text || '').slice(0, 220),
          likes: Number(r.likes) || 0, comments: Number(r.comments) || 0, reposts: Number(r.reposts) || 0,
          url: String(r.url || ''),
          hotComments: (Array.isArray(r.comments) ? r.comments : []).slice(0, 3)
            .map((c) => ({ text: String(c.text || '').slice(0, 80), likes: Number(c.likes) || 0 }))
        }
      : {
          kind: 'hot', at: Number(r.at) || 0, word: String(r.word || ''),
          hot: Number(r.hot) || 0, rank: Number(r.rank) || 0,
          category: String(r.category || ''), label: String(r.label || ''),
          url: String(r.url || '')
        })

    return {
      at: Date.now(),
      status: {
        enabled: wc.enabled === true,
        mode: String(wc.mode || 'read'),
        hasCookie: String(wc.cookie || '').trim().length > 20,
        scheduleAt: String(wc.scheduleAt ?? '').trim(),
        intervalMin: Number(wc.intervalMin ?? 60) || 60,
        dailyMax: Number(wc.dailyMax ?? 40) || 40,
        todayReq,
        v1DailyMax: Number(wc.v1DailyMax ?? 2) || 0,
        todayV1,
        topics: Array.isArray(wc.topics) ? wc.topics.map(String) : [],
        lastRunAt: Number(st.lastRunAt) || 0,
        lastError: String(st.lastError || ''),
        backoffUntil: Number(st.backoffUntil) || 0,
        seenTopics: Object.keys(st.seen && typeof st.seen === 'object' ? st.seen : {}).length,
        seenPosts: Object.keys(st.seenPost && typeof st.seenPost === 'object' ? st.seenPost : {}).length,
        counts: { hot: hots.length, posts: posts.length }
      },
      topics: {
        at: Number(topicsSnap?.at) || 0,
        day: String(topicsSnap?.day || ''),
        items: Array.isArray(topicsSnap?.topics)
          ? topicsSnap.topics.slice(0, 20).map((x) => ({
              word: String(x.word || ''), hot: Number(x.hot) || 0, rank: Number(x.rank) || 0,
              category: String(x.category || ''), label: String(x.label || ''), url: String(x.url || '')
            }))
          : []
      },
      feed: feedOut,
      learned
    }
  }
}
