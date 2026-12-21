import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import {autowired, Service} from '#ying.framework'
import {_paths} from '#ying.platform'

/**
 * 游戏账号聚合服务（米游社 6 游戏 + 鸣潮库街区 + 终末地/异环）
 *
 * 数据来源：
 *  - 米游社：Bot 主库 MysUsers（ltuid / ck / uids JSON）+ admin.db account_status（CK 校验结果）
 *  - Stoken：Lotus-Plugin 的 data/users/*.yaml（account.stoken / game_roles），只读、只取布尔与昵称
 *  - 鸣潮：Redis `Yz:wavesJs:users` + `Yz:wavesJs:user:<qq>`（库街区 token 体系，与米游社无关）
 *  - 终末地：Endfield-Plugin/data/endUser.json（森空岛 cred + roles 列表）
 *  - 异环：NTE-Plugin/data/nteUser.json（塔吉多 refresh_token + bind_role_id）
 *
 * 安全：任何响应都不返回 CK / stoken / 第三方令牌原文，只返回是否已存与来源标记。
 */

const LOTUS_USER_DIR = path.join(_paths.pluginRoot, '..', 'Lotus-Plugin', 'data', 'users')
/**
 * 自动续期用的是 xiaoyao 的 SK 档案（stoken+mid），不是 Lotus 那份 stoken。
 * 两者是不同来源：Lotus 只服务它自己的签到，genshin 的 #刷新ck 读的是这里。
 * 所以"能不能自动续期"必须按这个目录判断，否则后台会显示已存 Stoken 却续不了。
 */
const XIAOYAO_SK_DIR = path.join(_paths.pluginRoot, '..', 'xiaoyao-cvs-plugin', 'data', 'yaml')
const WAVES_USERS_KEY = 'Yz:wavesJs:users'
const WAVES_USER_KEY = (qq) => `Yz:wavesJs:user:${qq}`
const CACHE_TTL = 60 * 1000

/** 游戏元数据（前端侧栏 / 卡片直接用这份，避免两端各写一遍） */
export const GAME_META = [
  {key: 'gs', name: '原神', en: 'GENSHIN IMPACT', char: '原', source: 'mihoyo', from: '#D9B443', to: '#B5881C', fg: '#2A1E00'},
  {key: 'sr', name: '崩坏：星穹铁道', en: 'HONKAI STAR RAIL', char: '星', source: 'mihoyo', from: '#717DFF', to: '#4A55D8', fg: '#FFFFFF'},
  {key: 'zzz', name: '绝区零', en: 'ZENLESS ZONE ZERO', char: '绝', source: 'mihoyo', from: '#F3D451', to: '#D8A62B', fg: '#231C00'},
  {key: 'wd', name: '未定事件簿', en: 'TEARS OF THEMIS', char: '未', source: 'mihoyo', from: '#F093BA', to: '#D06290', fg: '#2B0716'},
  {key: 'bh3', name: '崩坏3', en: 'HONKAI IMPACT 3RD', char: '崩', source: 'mihoyo', from: '#52C5F7', to: '#2E86C6', fg: '#04202E'},
  {key: 'bh2', name: '崩坏学园2', en: 'HONKAI GAKUEN 2', char: '学', source: 'mihoyo', from: '#6CCB8E', to: '#3D9961', fg: '#04210F'},
  {key: 'waves', name: '鸣潮', en: 'WUTHERING WAVES', char: '潮', source: 'waves', from: '#4FC3D9', to: '#2E86C6', fg: '#04222B'},
  {key: 'end', name: '明日方舟：终末地', en: 'ARKNIGHTS ENDFIELD', char: '终', source: 'end', from: '#E3E8EF', to: '#A6B0BE', fg: '#1B1F26'},
  {key: 'nte', name: '异环', en: 'NEVERNESS TO EVERNESS', char: '环', source: 'nte', from: '#8E6BF0', to: '#5B3FC8', fg: '#FFFFFF'},
  {key: 'ark', name: '明日方舟', en: 'ARKNIGHTS', char: '舟', source: 'ark', from: '#FFB23E', to: '#E08A1E', fg: '#1B1200'},
]

const MIHOYO_KEYS = GAME_META.filter((g) => g.source === 'mihoyo').map((g) => g.key)

function parseUids(json) {
  try {
    const obj = JSON.parse(json || '{}')
    const ret = {}
    for (const key of MIHOYO_KEYS) {
      const arr = obj[key]
      ret[key] = Array.isArray(arr) ? arr.filter(Boolean).map(String) : []
    }
    return ret
  } catch {
    return MIHOYO_KEYS.reduce((acc, k) => ({...acc, [k]: []}), {})
  }
}

function maskCk(ck) {
  const s = String(ck || '')
  if (!s) return ''
  // v2-only cookie（批量续期的产出）没有 ltoken=，只认 v1 会显示成空
  const matched = /(?:^|;\s*)(ltoken_v2|cookie_token_v2|cookie_token|ltoken)=([^;]+)/.exec(s)
  const name = matched ? matched[1] : ''
  const token = matched ? matched[2] : s
  if (!name) {
    if (token.length <= 12) return '****'
    return `${token.slice(0, 8)}****${token.slice(-4)}`
  }
  if (token.length <= 12) return `${name}=****`
  return `${name}=${token.slice(0, 8)}****${token.slice(-4)}`
}

export class GameAccountService extends Service {

  dbService = autowired('dbService')
  adminService = autowired('adminService')
  statsService = autowired('statsService')
  gameSignService = autowired('gameSignService')

  constructor(app) {
    super(app)
    this._lotusCache = null
    // stokenReport 每次全表扫 MysUsers，账号页 tab 会重复拉，按 game 分键做短缓存
    this._stokenReportCache = new Map()
    this._stokenReportTtlMs = 30_000
  }

  get db() {
    return this.dbService
  }

  /* ----------------------------- Lotus stoken 适配 ----------------------------- */

  /**
   * 读取 Lotus-Plugin 的用户档案，构建 ltuid -> {hasStoken, stuid, roles}
   * 只取「有没有 stoken」与游戏角色昵称/等级，绝不外泄 token 原文。
   */
  _lotusMap(force = false) {
    if (!force && this._lotusCache && Date.now() - this._lotusCache.ts < CACHE_TTL) {
      return this._lotusCache.map
    }
    const map = new Map()
    try {
      if (fs.existsSync(LOTUS_USER_DIR)) {
        const files = fs.readdirSync(LOTUS_USER_DIR).filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
        for (const file of files) {
          try {
            const raw = fs.readFileSync(path.join(LOTUS_USER_DIR, file), 'utf8')
            const doc = YAML.parse(raw) || {}
            const account = doc.account || {}
            const ltuid = String(account.ltuid || '').trim()
            if (!ltuid) continue
            const roles = {}
            for (const key of MIHOYO_KEYS) {
              const list = account.game_roles?.[key]
              if (Array.isArray(list)) {
                roles[key] = list.map((r) => ({
                  uid: String(r.uid || r.game_uid || ''),
                  nickname: String(r.nickname || ''),
                  level: String(r.level || ''),
                }))
              }
            }
            map.set(ltuid, {
              file,
              hasStoken: !!String(account.stoken || '').trim(),
              hasLtoken: !!String(account.ltoken || '').trim(),
              stuid: String(account.stuid || '').trim(),
              roles,
            })
          } catch {
            /* 单个档案损坏不影响整体 */
          }
        }
      }
    } catch (e) {
      logger?.warn?.(`[admin] 读取 Lotus 档案失败：${e.message}`)
    }
    this._lotusCache = {ts: Date.now(), map}
    return map
  }

  /* ----------------------------- xiaoyao SK（自动续期能力） ----------------------------- */

  /**
   * 读 xiaoyao 的 SK 档案，构建 ltuid -> {file, userId}（只收带 mid 的，缺 mid 换不了票）。
   * 这决定"这条账号能不能被定时续期"，和 Lotus 的 stoken 是两套东西。
   */
  _xiaoyaoSkMap (force = false) {
    const now = Date.now()
    if (!force && this._skCache && now - this._skCache.ts < CACHE_TTL) return this._skCache.map
    const map = new Map()
    try {
      if (fs.existsSync(XIAOYAO_SK_DIR)) {
        const files = fs.readdirSync(XIAOYAO_SK_DIR).filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
        for (const file of files) {
          try {
            const doc = YAML.parse(fs.readFileSync(path.join(XIAOYAO_SK_DIR, file), 'utf8')) || {}
            for (const v of Object.values(doc)) {
              if (!v || typeof v !== 'object' || !v.stoken) continue
              const ltuid = String(v.stuid || v.ltuid || '').trim()
              if (!/^\d+$/.test(ltuid)) continue
              const mid = v.mid || v.ltmid_v2 || v.account_mid_v2 || ''
              if (!mid) continue
              map.set(ltuid, { file, userId: String(v.userId || '') })
            }
          } catch {
            /* 单个档案坏了不影响整体 */
          }
        }
      }
    } catch (e) {
      logger?.warn?.(`[admin] 读取 xiaoyao SK 档案失败：${e.message}`)
    }
    this._skCache = { ts: now, map }
    return map
  }

  /* ----------------------------- Redis（鸣潮） ----------------------------- */

  get _redis() {
    return globalThis.redis ?? null
  }

  /**
   * 鸣潮的绑定数据实际写在 redis 0 号库（wavesJs 插件侧独立连接），
   * 而面板主连接走 config 里的 db（当前是 1 号库）——这里补一个 0 号库旁路，
   * 读取时两库合并，换库前后绑定关系都能看到。
   */
  async _wavesRedis() {
    if (this._db0Client) return this._db0Client
    if (this._db0Failed) return null
    const main = this._redis
    // TRSS 的 redis 是 node-redis v4（Commander 风格），不在插件解析路径上——
    // 直接 duplicate() 主连接复制配置再切 0 号库，天然同款 API。
    if (!main || typeof main.duplicate !== 'function') {
      this._db0Failed = true
      return null
    }
    try {
      const clone = main.duplicate()
      if (typeof clone.connect === 'function') await clone.connect()
      try {
        await clone.select(0)
      } catch {
        /* 个别实现连接即默认库 */
      }
      this._db0Client = clone
      this._db0Client.on?.('error', () => {})
      logger?.mark?.('[admin] 鸣潮 0 号库旁路已建立（duplicate 主连接）')
      return this._db0Client
    } catch (e) {
      logger?.warn?.(`[admin] 鸣潮 0 号库旁路连接失败：${e.message}`)
      this._db0Failed = true
      return null
    }
  }

  async _sMembers(key) {
    const out = new Set()
    const main = this._redis
    if (main) {
      try {
        const fn = main.sMembers || main.smembers
        const res = await fn.call(main, key)
        ;(Array.isArray(res) ? res : []).forEach((v) => out.add(String(v)))
      } catch {}
    }
    try {
      const db0 = await this._wavesRedis()
      if (db0 && db0 !== main) {
        const fn = db0.sMembers || db0.smembers
        const res = await fn.call(db0, key)
        ;(Array.isArray(res) ? res : []).forEach((v) => out.add(String(v)))
      }
    } catch (e) {
      logger?.warn?.(`[admin] waves db0 smembers 异常：${e.message}`)
    }
    return [...out]
  }

  async _get(key) {
    const main = this._redis
    if (main) {
      try {
        const v = await main.get(key)
        if (v != null && v !== '') return v
      } catch {}
    }
    try {
      const db0 = await this._wavesRedis()
      if (db0 && db0 !== main) {
        return await db0.get(key)
      }
    } catch {}
    return null
  }

  /** 鸣潮账号明细（每个 qq 下的账号数组） */
  async _wavesAccounts() {
    const list = []
    const qqs = await this._sMembers(WAVES_USERS_KEY)
    if (!qqs.length) return list
    const nameMap = this._nameMap()
    for (const qq of qqs) {
      const raw = await this._get(WAVES_USER_KEY(qq))
      if (!raw) continue
      let data
      try {
        data = JSON.parse(raw)
      } catch {
        continue
      }
      const accounts = Array.isArray(data?.accounts) ? data.accounts : []
      for (const a of accounts) {
        const uid = String(a?.uid || '').trim()
        if (!uid) continue
        list.push({
          qq: String(qq),
          bindName: nameMap.get(String(qq)) || '',
          kuroUid: String(a?.kuroUid || ''),
          uid,
          roleName: String(a?.roleName || ''),
          server: String(a?.serverId || ''),
          hasToken: !!String(a?.token || '').trim(),
          tokenStatus: String(a?.status || 'unknown'),
          current: String(data?.currentUid || '') === uid,
        })
      }
    }
    return list
  }

  _nameMap() {
    try {
      const map = this.statsService?.getUserNameMap?.()
      return map instanceof Map ? map : new Map()
    } catch {
      return new Map()
    }
  }

  /* ----------------------------- 概览 / 绑定矩阵 ----------------------------- */

  /**
   * 各游戏绑定概览（用户统计页的游戏卡网格 + 账号页侧栏计数）
   * @returns {{games: object[], accounts: number, users: number}}
   */
  async overview(force = false) {
    const bot = this.db.getBotDb()
    const lotus = this._lotusMap(force)
    const totalAccounts = bot ? bot.prepare('SELECT COUNT(*) AS n FROM MysUsers').get().n : 0
    const waves = await this._wavesAccounts()

    const games = GAME_META.map((meta) => {
      if (meta.source === 'end' || meta.source === 'nte' || meta.source === 'ark') {
        const g = this.gameSignService.getGameUsers(meta.key)
        const accountCount = g.loggedIn
        return {
          ...meta,
          uidCount: g.roles,
          accountCount,
          totalAccounts: g.accounts,
          rate: g.accounts ? Math.round((accountCount / g.accounts) * 100) : 0,
          ckSaved: accountCount,
          skSaved: 0,
          skSupported: false,
          /** 额外口径：登录人数 / 结果订阅人数（前端可用于副标题） */
          loginCount: accountCount,
          subCount: g.subs,
        }
      }
      if (meta.source === 'waves') {
        const accountSet = new Set(waves.map((w) => w.qq))
        const validToken = waves.filter((w) => w.hasToken && w.tokenStatus !== 'invalid').length
        return {
          ...meta,
          uidCount: waves.length,
          accountCount: accountSet.size,
          totalAccounts,
          rate: waves.length ? Math.round((validToken / waves.length) * 100) : 0,
          ckSaved: validToken,
          skSaved: 0,
          skSupported: false,
        }
      }
      let uidCount = 0
      let accountCount = 0
      let ckSaved = 0
      let skSaved = 0
      if (bot) {
        try {
          uidCount = bot
            .prepare(`SELECT COUNT(*) AS n FROM MysUsers m, json_each(m.uids) g, json_each(g.value) u
                      WHERE g.key = ? AND json_type(g.value) = 'array'`)
            .get(meta.key).n
        } catch {
          uidCount = 0
        }
        // 有该游戏 UID 的账号数 + 有 CK 的账号数
        const rows = bot
          .prepare(`SELECT ltuid, ck, json_extract(uids, '$.' || ?) AS arr FROM MysUsers WHERE json_array_length(json_extract(uids, '$.' || ?)) > 0`)
          .all(meta.key, meta.key)
        accountCount = rows.length
        for (const row of rows) {
          if (String(row.ck || '').trim()) ckSaved++
          if (lotus.get(String(row.ltuid))?.hasStoken) skSaved++
        }
      }
      return {
        ...meta,
        uidCount,
        accountCount,
        totalAccounts,
        rate: totalAccounts ? Math.round((accountCount / totalAccounts) * 100) : 0,
        ckSaved,
        skSaved,
        skSupported: true,
      }
    })

    return {games, accounts: totalAccounts, users: this._totalUsers(bot)}
  }

  _totalUsers(bot) {
    if (!bot) return 0
    try {
      return bot.prepare('SELECT COUNT(*) AS n FROM Users').get().n
    } catch {
      return 0
    }
  }

  /* ----------------------------- 单游戏账号明细 ----------------------------- */

  /**
   * 某游戏的账号列表（账号页手风琴）
   * @param {string} game gs/sr/zzz/wd/bh3/bh2/waves
   * @param {string} q    搜索：ltuid / 绑定标识 / UID / 角色名
   */
  async accounts(game, {q = ''} = {}) {
    const meta = GAME_META.find((g) => g.key === game)
    if (!meta) throw new Error(`未知游戏：${game}`)
    const keyword = String(q || '').trim().toLowerCase()

    if (meta.source === 'end' || meta.source === 'nte' || meta.source === 'ark') {
      return this._ledgerGameAccounts(meta, keyword)
    }

    if (meta.source === 'waves') {
      const waves = await this._wavesAccounts()
      let list = waves
      if (keyword) {
        list = list.filter((w) =>
          [w.uid, w.kuroUid, w.roleName, w.qq, w.bindName].some((v) => String(v || '').toLowerCase().includes(keyword)),
        )
      }
      list = [...list].sort((a, b) => Number(b.current) - Number(a.current) || a.uid.localeCompare(b.uid))
      return {
        game: meta.key,
        meta,
        total: list.length,
        list: list.map((w) => ({
          id: `waves:${w.qq}:${w.uid}`,
          ltuid: null,
          qq: w.qq,
          bindIds: [w.qq],
          bindNames: [w.bindName],
          uidCount: 1,
          hasCk: w.hasToken,
          hasSk: false,
          ckStatus: w.tokenStatus === 'invalid' ? 'expired' : w.hasToken ? 'ok' : 'unknown',
          ckMask: '',
          checkedAt: null,
          uids: [{
            uid: w.uid,
            nickname: w.roleName,
            level: '',
            kuroUid: w.kuroUid,
            server: w.server,
          }],
        })),
        hero: {
          uidCount: list.length,
          ckSaved: list.filter((w) => w.hasToken && w.tokenStatus !== 'invalid').length,
          skSaved: 0,
          skSupported: false,
          accountCount: new Set(list.map((w) => w.qq)).size,
        },
      }
    }

    const bot = this.db.getBotDb()
    const empty = {game: meta.key, meta, total: 0, list: [], hero: {uidCount: 0, ckSaved: 0, skSaved: 0, skSupported: true, accountCount: 0}}
    if (!bot) return empty

    const lotus = this._lotusMap()
    const skMap = this._xiaoyaoSkMap()
    const bindMap = this.adminService?._bindMap?.() || new Map()
    const nameMap = this._nameMap()

    let rows = []
    try {
      rows = bot
        .prepare(`SELECT ltuid, type, ck, device_fp, uids, updatedAt FROM MysUsers
                  WHERE json_array_length(json_extract(uids, '$.' || ?)) > 0
                  ORDER BY ltuid`)
        .all(meta.key)
    } catch (e) {
      logger?.warn?.(`[admin] 读取 ${meta.key} 账号失败：${e.message}`)
      return empty
    }

    const statusMap = this.adminService?._statusMap?.(rows.map((r) => Number(r.ltuid))) || new Map()
    let list = rows.map((row) => {
      const ltuid = Number(row.ltuid)
      const uids = parseUids(row.uids)[meta.key] || []
      const profile = lotus.get(String(ltuid))
      const st = statusMap.get(ltuid)
      const bindIds = bindMap.get(ltuid) || []
      return {
        id: `mys:${ltuid}`,
        ltuid,
        bindIds,
        bindNames: bindIds.map((id) => nameMap.get(id) || ''),
        uidCount: uids.length,
        hasCk: !!String(row.ck || '').trim(),
        hasSk: !!profile?.hasStoken,
        /** 能不能被定时任务自动续期（有 xiaoyao 的 stoken+mid 才行） */
        refreshable: skMap.has(String(ltuid)),
        ckStatus: st?.ck_status || 'unknown',
        ckMask: maskCk(row.ck),
        checkedAt: st?.checked_at || null,
        uids: uids.map((uid) => {
          const role = (profile?.roles?.[meta.key] || []).find((r) => r.uid === uid)
          return {
            uid,
            nickname: role?.nickname || '',
            level: role?.level || '',
          }
        }),
      }
    })

    if (keyword) {
      list = list.filter((a) =>
        [String(a.ltuid), ...a.bindIds, ...a.bindNames, ...a.uids.map((u) => `${u.uid} ${u.nickname}`)]
          .some((v) => String(v || '').toLowerCase().includes(keyword)),
      )
    }

    return {
      game: meta.key,
      meta,
      total: list.length,
      list,
      hero: {
        uidCount: list.reduce((n, a) => n + a.uidCount, 0),
        ckSaved: list.filter((a) => a.hasCk).length,
        skSaved: list.filter((a) => a.hasSk).length,
        /** 可自动续期条数：建议前端在这两个数不一致时提示"有 Stoken 但续不了" */
        refreshable: list.filter((a) => a.refreshable).length,
        skSupported: true,
        accountCount: list.length,
      },
    }
  }

  /**
   * 终末地 / 异环账号明细：一个 QQ 一条，uids 取插件里已绑定的角色。
   * 这两款走各自的第三方登录态（森空岛 cred / 塔吉多 refresh_token），
   * 没有 CK / Stoken 体系，hasCk 在这里表示「登录态是否可用」。
   */
  _ledgerGameAccounts(meta, keyword) {
    const g = this.gameSignService.getGameUsers(meta.key)
    const nameMap = this._nameMap()
    let list = [...g.users.values()]
      .filter((u) => u.loggedIn || u.roleList.length)
      .map((u) => {
        const uids = u.roleList.map((r) => ({uid: r.uid, nickname: r.name, level: ''}))
        return {
          id: `${meta.key}:${u.qq}`,
          ltuid: null,
          qq: u.qq,
          bindIds: [u.qq],
          bindNames: [nameMap.get(u.qq) || ''],
          uidCount: uids.length,
          hasCk: u.loggedIn,
          hasSk: false,
          ckStatus: u.loggedIn ? (u.credStatus === 'invalid' ? 'expired' : 'ok') : 'unknown',
          ckMask: '',
          checkedAt: null,
          uids,
          autoSign: !!u.autoSign,
        }
      })
    if (keyword) {
      list = list.filter((a) =>
        [a.qq, ...a.bindNames, ...a.uids.map((x) => `${x.uid} ${x.nickname}`)].some((v) =>
          String(v || '').toLowerCase().includes(keyword),
        ),
      )
    }
    return {
      game: meta.key,
      meta,
      total: list.length,
      list,
      hero: {
        uidCount: list.reduce((n, a) => n + a.uidCount, 0),
        ckSaved: list.filter((a) => a.hasCk).length,
        skSaved: 0,
        skSupported: false,
        accountCount: list.length,
        loginCount: list.filter((a) => a.hasCk).length,
        subCount: g.subs,
      },
    }
  }

  /** Stoken 状态明细（账号页第三个 tab） */
  async stokenReport(game = '') {
    const cacheKey = String(game || '')
    const hit = this._stokenReportCache.get(cacheKey)
    if (hit && Date.now() - hit.ts < this._stokenReportTtlMs) return hit.data
    const lotus = this._lotusMap()
    const bot = this.db.getBotDb()
    const rows = []
    if (bot) {
      const list = bot.prepare('SELECT ltuid, uids FROM MysUsers ORDER BY ltuid').all()
      for (const row of list) {
        const ltuid = Number(row.ltuid)
        const profile = lotus.get(String(ltuid))
        const uids = parseUids(row.uids)
        if (game && !(uids[game] || []).length) continue
        rows.push({
          ltuid,
          hasStoken: !!profile?.hasStoken,
          hasLtoken: !!profile?.hasLtoken,
          stuid: profile?.stuid || '',
          source: profile ? 'Lotus-Plugin' : '',
          uids: game ? uids[game] : MIHOYO_KEYS.reduce((acc, k) => acc + (uids[k] || []).length, 0),
        })
      }
    }
    const result = {total: rows.length, saved: rows.filter((r) => r.hasStoken).length, list: rows}
    this._stokenReportCache.set(cacheKey, {ts: Date.now(), data: result})
    // 防止 game 参数被滥用导致缓存无限增长
    if (this._stokenReportCache.size > 20) this._stokenReportCache.clear()
    return result
  }

  /**
   * 按微信用户聚合：全部游戏的账号按绑定关系（bindIds）反转分组。
   * 一个用户 = 一个 wxid/qq；展开后能看到 TA 名下所有游戏的账号与凭据状态。
   * 写操作（删除/恢复/UID 编辑）复用 /api/admin/accounts/* 现有端点。
   */
  async byUser({q = '', page = 1, size = 20, game = ''} = {}) {
    page = Math.max(1, Number(page) || 1)
    size = Math.min(100, Math.max(5, Number(size) || 20))
    q = String(q || '').trim().toLowerCase()
    game = String(game || '').trim()

    // 指定游戏时只查这一款（响应更快），否则聚合全部
    const metas = game ? GAME_META.filter((m) => m.key === game) : GAME_META
    const byGame = []
    for (const meta of metas) {
      try {
        const r = await this.accounts(meta.key)
        byGame.push({meta, list: r.list || []})
      } catch (e) {
        // 单游戏读取失败不影响聚合，页面按缺失展示
      }
    }

    const users = new Map()
    const gameStats = {}
    for (const {meta, list} of byGame) {
      const stat = (gameStats[meta.key] = gameStats[meta.key] || {
        key: meta.key, name: meta.name, char: meta.char, from: meta.from, to: meta.to,
        accounts: 0, users: new Set(),
      })
      for (const acc of list) {
        stat.accounts++
        const ids = (Array.isArray(acc.bindIds) && acc.bindIds.length) ? acc.bindIds : ['__unbound__']
        ids.forEach((rawId, idx) => {
          const key = String(rawId)
          let u = users.get(key)
          if (!u) {
            u = {id: key, name: (acc.bindNames || [])[idx] || '', games: {}, accountCount: 0, okCount: 0, expiredCount: 0}
            users.set(key, u)
          }
          if (!u.name && (acc.bindNames || [])[idx]) u.name = acc.bindNames[idx]
          stat.users.add(key)
          const slot = (u.games[meta.key] = u.games[meta.key] || {
            key: meta.key, name: meta.name, char: meta.char, from: meta.from, to: meta.to, accounts: [],
          })
          slot.accounts.push({
            id: acc.id,
            ltuid: acc.ltuid ?? null,
            uidCount: acc.uidCount,
            hasCk: !!acc.hasCk,
            hasSk: !!acc.hasSk,
            ckStatus: acc.ckStatus || 'unknown',
            ckMask: acc.ckMask || '',
            checkedAt: acc.checkedAt || null,
            uids: (acc.uids || []).map((x) => ({uid: x.uid, nickname: x.nickname || '', level: x.level || ''})),
          })
          u.accountCount++
          if (acc.ckStatus === 'expired') u.expiredCount++
          else if (acc.hasCk || acc.hasSk || (acc.uids || []).length) u.okCount++
        })
      }
    }

    let arr = [...users.values()]
    for (const u of arr) {
      u.gameList = Object.values(u.games)
      u.gameCount = u.gameList.length
      delete u.games
    }
    if (q) {
      arr = arr.filter((u) => {
        const hay = [u.id, u.name, ...(u.gameList || []).flatMap((g) =>
          g.accounts.flatMap((a) => [String(a.ltuid ?? ''), ...a.uids.map((x) => x.uid)]))]
        return hay.some((v) => String(v || '').toLowerCase().includes(q))
      })
    }
    arr.sort((a, b) => b.accountCount - a.accountCount || String(a.id).localeCompare(String(b.id)))

    const gameStatsOut = {}
    for (const [k, v] of Object.entries(gameStats)) gameStatsOut[k] = {...v, users: v.users.size}

    return {
      at: Date.now(),
      total: arr.length,
      page,
      size,
      gameStats: gameStatsOut,
      users: arr.slice((page - 1) * size, page * size),
    }
  }
}
