import fs from 'node:fs'
import path from 'node:path'
import {autowired, Service} from '#ying.framework'
import {_paths} from '#ying.platform'

/**
 * 终末地 / 异环 签到数据服务
 *
 * 数据源（两个插件各自落盘，本服务只读）：
 *  - 签到台账：`Endfield-Plugin/data/signLedger.jsonl`、`NTE-Plugin/data/signLedger.jsonl`
 *    每行：{t, time, date, qq, roleId, roleName, ok, status, msg, rewards:[{name,num}]}
 *  - 登录状态：`Endfield-Plugin/data/endUser.json`、`NTE-Plugin/data/nteUser.json`
 *  - 结果订阅：各自的 `data/signSubs.json`（{qq:true}）
 *
 * 输出形状与 WavesSignService 对齐，前端复用同一套面板骨架；
 * 台账为空时仍然返回 accounts / loggedIn / subs，让页面能显示「已接入、还没签到记录」。
 */

const GAME_SRC = {
  end: {
    key: 'end',
    name: '明日方舟：终末地',
    plugin: 'Endfield-Plugin',
    userFile: 'endUser.json',
    subsFile: 'signSubs.json',
    /** 判定「已登录」的字段：终末地看森空岛 cred */
    loginField: 'cred',
  },
  nte: {
    key: 'nte',
    name: '异环',
    plugin: 'NTE-Plugin',
    userFile: 'nteUser.json',
    subsFile: 'signSubs.json',
    /** 判定「已登录」的字段：异环看 refresh_token（登录态的根） */
    loginField: 'refresh_token',
  },
  ark: {
    key: 'ark',
    name: '明日方舟',
    plugin: 'arknights-uid',
    /** 森空岛账号按 QQ 分文件存放于 data/skland/<qq>.json，无单一 users 大表 */
    userDir: 'skland',
    /** 签到台账：由 #ak签到 命令追加写入 */
    ledger: 'skland/signLedger.jsonl',
    subsFile: null,
    /** 判定「已登录」的字段：森空岛 cred */
    loginField: 'cred',
  },
}

const GAME_KEYS = Object.keys(GAME_SRC)

export class GameSignService extends Service {

  statsService = autowired('statsService')

  constructor(app) {
    super(app)
    this.pluginsRoot = path.dirname(_paths.pluginRoot || path.join(_paths.data, '..', 'plugins'))
    this._cache = new Map()
  }

  /** 支持的游戏 key */
  get games() {
    return GAME_KEYS
  }

  _pathsOf(game) {
    const src = GAME_SRC[game]
    if (!src) return null
    const dir = path.join(this.pluginsRoot, src.plugin, 'data')
    return {
      dir,
      ledger: src.ledger ? path.join(dir, src.ledger) : path.join(dir, 'signLedger.jsonl'),
      user: src.userFile ? path.join(dir, src.userFile) : null,
      userDir: src.userDir ? path.join(dir, src.userDir) : null,
      subs: src.subsFile ? path.join(dir, src.subsFile) : null,
    }
  }

  /** 单文件 mtime+size，读不到记 0 */
  _stamp(file) {
    try {
      const st = fs.statSync(file)
      return st.mtimeMs + st.size
    } catch {
      return 0
    }
  }

  _readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return fallback
    }
  }

  /** 登录用户 + 订阅人数（各插件存储字段不同，这里统一成 accounts/loggedIn/roles） */
  _loadUsers(game) {
    const p = this._pathsOf(game)
    const src = GAME_SRC[game]
    // 构建 rawUsers：ark 按 QQ 分文件存放于 userDir；end/nte 用单一 userFile 的 users 大表
    let rawUsers = {}
    if (p && p.userDir) {
      try {
        const files = fs.readdirSync(p.userDir).filter((f) => f.endsWith('.json'))
        for (const f of files) {
          const qq = f.replace(/\.json$/, '')
          if (qq.startsWith('__')) continue
          try {
            rawUsers[qq] = JSON.parse(fs.readFileSync(path.join(p.userDir, f), 'utf8'))
          } catch {
            /* 单文件损坏不影响整体 */
          }
        }
      } catch {
        rawUsers = {}
      }
    } else if (p && p.user) {
      const doc = this._readJson(p.user, {users: {}})
      rawUsers = (doc && typeof doc.users === 'object' && doc.users) || {}
    }
    const users = new Map()
    let loggedIn = 0
    let roles = 0
    for (const [qq, u] of Object.entries(rawUsers)) {
      if (!u || typeof u !== 'object') continue
      // 跳过插件自测用的伪账号
      if (String(qq).startsWith('__')) continue
      const ok = !!String(u[src.loginField] || '').trim()
      if (ok) loggedIn += 1
      let roleList = []
      if (game === 'end' && Array.isArray(u.roles)) {
        roleList = u.roles
          .map((r) => ({uid: String(r?.uid || '').trim(), name: String(r?.nickName || r?.name || '').trim()}))
          .filter((r) => r.uid)
      } else if (game === 'nte') {
        const rid = String(u.bind_role_id || '').trim()
        if (rid) roleList = [{uid: rid, name: String(u.role_name || u.roleName || '').trim()}]
      } else if (game === 'ark') {
        const uid = String(u.arkUid || '').trim()
        if (uid) roleList = [{uid, name: String(u.nickName || '').trim()}]
      }
      roles += roleList.length
      const first = roleList[0]
      users.set(String(qq), {
        qq: String(qq),
        loggedIn: ok,
        /** 第三方服务端的失效标记（如异环 credStatus=invalid），透传给面板做红点 */
        credStatus: String(u.credStatus || ''),
        roleId: first ? first.uid : '',
        roleName: first ? first.name : '',
        roleList,
        autoSign: u.autoSign !== 'off',
        updatedAt: Number(u.updatedAt || u.lastCredRequestTime || u.access_token_ts || 0) || null,
      })
    }
    const subsDoc = p && p.subs ? this._readJson(p.subs, {}) : {}
    const subs = Object.keys(subsDoc || {}).filter((k) => subsDoc[k]).length
    return {users, accounts: users.size, loggedIn, roles, subs}
  }

  /** 对外：某游戏的登录用户汇总（账号页 / UID 页共用，避免重复读盘） */
  getGameUsers(game) {
    if (!GAME_SRC[game]) return {users: new Map(), accounts: 0, loggedIn: 0, roles: 0, subs: 0}
    return this._load(game).users
  }

  /** 读台账（按 mtime+size 缓存），展平成 records + 按日期分组 */
  _load(game) {
    const p = this._pathsOf(game)
    const empty = {
      records: [],
      days: new Map(),
      meta: {available: false, game, path: p ? p.ledger : '', records: 0},
    }
    if (!p) return empty
    const ledgerStamp = this._stamp(p.ledger)
    const userStamp = this._stamp(p.user) + this._stamp(p.subs)
    const key = `${ledgerStamp}:${userStamp}`
    const cached = this._cache.get(game)
    if (cached && cached.key === key) return cached.value

    const records = []
    const days = new Map()
    if (ledgerStamp) {
      let raw = ''
      try {
        raw = fs.readFileSync(p.ledger, 'utf8')
      } catch {
        raw = ''
      }
      for (const line of raw.split('\n')) {
        const s = line.trim()
        if (!s) continue
        let row
        try {
          row = JSON.parse(s)
        } catch {
          continue
        }
        const date = String(row.date || '').slice(0, 10)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue
        const status = ['ok', 'already', 'fail'].includes(row.status) ? row.status : row.ok ? 'ok' : 'fail'
        const rewards = (Array.isArray(row.rewards) ? row.rewards : [])
          .map((r) => ({name: String(r?.name || ''), num: Number(r?.num) || 0}))
          .filter((r) => r.name)
        const rec = {
          date,
          time: String(row.time || '00:00:00'),
          qq: String(row.qq || ''),
          name: String(row.roleName || ''),
          roleId: String(row.roleId || ''),
          status,
          ok: status !== 'fail',
          already: status === 'already',
          msg: String(row.msg || ''),
          rewards,
          rewardText: rewards.map((r) => `${r.name}×${r.num}`).join('、'),
        }
        records.push(rec)
        if (!days.has(date)) days.set(date, [])
        days.get(date).push(rec)
      }
      records.sort((a, b) => (a.date + a.time < b.date + b.time ? -1 : a.date + a.time > b.date + b.time ? 1 : 0))
    }

    const users = this._loadUsers(game)
    const dates = [...days.keys()].sort()
    const lastDate = dates[dates.length - 1] || null
    const lastRows = lastDate ? days.get(lastDate) : []
    const last = lastRows.length ? lastRows[lastRows.length - 1] : null

    const value = {
      records,
      days,
      users,
      meta: {
        available: records.length > 0,
        game,
        gameName: GAME_SRC[game].name,
        path: p.ledger,
        records: records.length,
        firstDate: dates[0] || null,
        lastDate,
        lastAt: last ? `${last.date} ${last.time}` : null,
        accounts: users.accounts,
        loggedIn: users.loggedIn,
        roles: users.roles,
        subs: users.subs,
        source: GAME_SRC[game].plugin,
      },
    }
    this._cache.set(game, {key, value})
    return value
  }

  _aggDay(list) {
    const users = new Set()
    let ok = 0
    let fail = 0
    let already = 0
    for (const r of list) {
      users.add(r.qq)
      if (r.ok) {
        ok += 1
        if (r.already) already += 1
      } else {
        fail += 1
      }
    }
    return {total: list.length, ok, fail, already, pending: 0, users: users.size}
  }

  /** 概览：今日 + 近 N 天趋势 + 最近流水 */
  getOverview(game, days = 14) {
    if (!GAME_SRC[game]) {
      return {available: false, meta: {available: false, game}, today: null, trend: [], recent: []}
    }
    const {records, days: byDate, meta} = this._load(game)
    if (!meta.available) {
      return {available: false, meta, today: null, trend: [], recent: [], summary: undefined}
    }
    const allDates = [...byDate.keys()].sort()
    const span = Math.max(1, Math.min(120, Number(days) || 14))
    const windowDates = allDates.slice(-span)

    const trend = windowDates.map((d) => ({date: d, ...this._aggDay(byDate.get(d))}))

    const todayDate = allDates[allDates.length - 1] || null
    const todayAgg = todayDate ? this._aggDay(byDate.get(todayDate)) : null
    const today = todayDate && todayAgg
      ? {...{date: todayDate}, ...todayAgg, rate: todayAgg.total ? Math.round((todayAgg.ok / todayAgg.total) * 1000) / 10 : 0}
      : null

    const recent = records.slice(-8).reverse().map((r) => ({
      time: `${r.date} ${r.time}`,
      date: r.date,
      qq: r.qq,
      name: r.name,
      roleId: r.roleId,
      ok: r.ok,
      status: r.status,
      rewardText: r.rewardText,
      msg: r.msg.slice(0, 200),
    }))

    return {
      available: true,
      meta,
      today,
      trend,
      recent,
      summary: {
        days: allDates.length,
        records: records.length,
        users: new Set(records.map((r) => r.qq)).size,
        avgOkRate: records.length ? Math.round((records.filter((r) => r.ok).length / records.length) * 1000) / 10 : 0,
      },
    }
  }

  /** 明细查询：日期 / 关键字 / 成败 */
  queryRecords(game, {date = '', q = '', ok = '', page = 1, size = 20} = {}) {
    if (!GAME_SRC[game]) return {total: 0, page: 1, size: 20, list: []}
    const {records} = this._load(game)
    const kw = String(q || '').trim().toLowerCase()
    let list = records
    if (date) list = list.filter((r) => r.date === String(date))
    if (ok === 'ok' || ok === '1') list = list.filter((r) => r.ok)
    else if (ok === 'fail' || ok === '0') list = list.filter((r) => !r.ok)

    // 补上昵称（台账里通常已有角色名，取不到时回退 QQ 昵称映射）
    const nameMap = this._qqNameMap()
    list = list.map((r) => ({...r, nick: r.name || nameMap.get(r.qq) || ''}))

    if (kw) {
      list = list.filter((r) =>
        [r.qq, r.nick, r.roleId, r.msg, r.rewardText, r.date].some((v) => String(v || '').toLowerCase().includes(kw)),
      )
    }
    const total = list.length
    const p = Math.max(1, Number(page) || 1)
    const s = Math.min(200, Math.max(5, Number(size) || 20))
    const start = (p - 1) * s
    return {total, page: p, size: s, list: list.slice().reverse().slice(start, start + s)}
  }

  /** 某一天的完整聚合（含账号列表） */
  getDay(game, date) {
    if (!GAME_SRC[game]) return {date: '', available: false, userList: []}
    const {days: byDate} = this._load(game)
    const d = String(date || '').slice(0, 10)
    const list = d ? byDate.get(d) || [] : []
    if (!list.length) return {date: d, available: false, userList: []}
    const agg = this._aggDay(list)
    const map = new Map()
    for (const r of list) {
      const prev = map.get(r.qq) || {
        qq: r.qq, name: '', roleId: '', ok: 0, fail: 0, already: 0, rewards: '', msg: '', status: 'ok',
      }
      if (r.name) prev.name = r.name
      if (r.roleId) prev.roleId = r.roleId
      if (r.ok) prev.ok += 1
      else prev.fail += 1
      if (r.already) prev.already += 1
      if (r.rewardText) prev.rewards = r.rewardText
      if (r.msg) prev.msg = r.msg
      prev.status = prev.fail ? (prev.ok ? 'partial' : 'fail') : 'ok'
      map.set(r.qq, prev)
    }
    return {
      date: d,
      available: true,
      ...agg,
      rate: agg.total ? Math.round((agg.ok / agg.total) * 1000) / 10 : 0,
      userList: [...map.values()].sort((a, b) => b.ok - a.ok || a.qq.localeCompare(b.qq)),
    }
  }

  /** QQ → 昵称（复用统计服务的用户昵称映射，取不到就空） */
  _qqNameMap() {
    try {
      const map = this.statsService?.getUserNameMap?.()
      return map instanceof Map ? map : new Map()
    } catch {
      return new Map()
    }
  }
}
