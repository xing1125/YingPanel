import {Service, autowired} from '#ying.framework'

/**
 * 消息统计 · 日粒度快照（《荧底层建议》P2 / 数据层那一半）
 *
 * 问题：后台所有统计都是「当场扫 Redis」——消息趋势、群汇总、用户汇总各扫各的，
 * 而且**历史完全寄生在 Redis 的日期键上**：哪天键被清理/误删，趋势就断一截。
 *
 * 做法（和 SnapshotService 的战力快照同思路，落在 admin.db 里）：
 *   · 每小时醒一次，把「今天」的消息/群/用户/Redis 体量拍进 stats_daily（同一天覆盖写）；
 *   · 首次启动发现表里缺历史，就从实时趋势里回填（只能补 recv/send/total，群/用户是快照之后的）；
 *   · StatsService.getTrend 读的时候做合并：**历史天以快照为准，今天永远用实时**——
 *     这样口径统一成一份，Redis 键被清了历史也不丢。
 *
 * 安全底线（照抄 SnapshotService 的规矩）：任何异常在这里吃掉，只留 warn，绝不影响后台。
 */

const TICK_MS = 60 * 60 * 1000
const FIRST_DELAY_MS = 10 * 1000
/** 回填多少天的历史（对齐实时趋势的上限 120） */
const BACKFILL_DAYS = 120

function localToday() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export class StatsDailyService extends Service {

  statsService = autowired('statsService')
  dbService = autowired('dbService')

  constructor(app) {
    super(app)
    this._timer = null
    this._tableReady = false
  }

  /** 由 YingApplication 挂载完成后调用（幂等） */
  start() {
    if (this._timer) return
    this._timer = setInterval(() => this._safeTick(), TICK_MS)
    this._timer.unref?.()
    setTimeout(async () => {
      await this._safeTick()
      await this._safeBackfill()
    }, FIRST_DELAY_MS)?.unref?.()
  }

  stop() {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }

  _db() {
    const db = this.dbService.getAdminDb()
    if (!this._tableReady) {
      db.exec(`CREATE TABLE IF NOT EXISTS stats_daily (
        day TEXT PRIMARY KEY,
        recv INTEGER,
        send INTEGER,
        total INTEGER,
        group_count INTEGER,
        active_groups INTEGER,
        user_count INTEGER,
        active_users INTEGER,
        redis_keys INTEGER,
        namespaces INTEGER,
        created_at TEXT,
        updated_at TEXT
      )`)
      this._tableReady = true
    }
    return db
  }

  /** 当天的指标拍一行（同一天反复采集就是覆盖，天然只留最后一次） */
  async record() {
    const day = localToday()
    const [ov, usersRes, trendRes] = await Promise.all([
      this.statsService.getOverviewCards(),
      this.statsService.queryUsers({page: 1, size: 100000}).catch(() => null),
      this.statsService.getTrend(1),
    ])
    const todayPoint = (trendRes?.trend || []).find((t) => t.date === day) || {}
    /* 冷启动守卫：刚重启时聚合可能还没热出来（全 0）。
     * 写一行假 0 会把今天钉死在 0——宁缺一次，等下一个整点补。 */
    if (!todayPoint.total && !ov?.todayMsg && !ov?.groupCount) {
      logger?.mark?.(`[StatsDaily] 聚合未就绪，本次跳过（${day}）`)
      return null
    }
    const row = {
      day,
      recv: todayPoint.recv ?? null,
      send: todayPoint.send ?? null,
      total: todayPoint.total ?? ov?.todayMsg ?? null,
      group_count: ov?.groupCount ?? null,
      active_groups: ov?.activeToday ?? null,
      user_count: usersRes?.summary?.userCount ?? null,
      active_users: usersRes?.summary?.activeToday ?? null,
      redis_keys: ov?.redisKeys ?? null,
      namespaces: ov?.namespaces ?? null,
    }
    this._upsert(row)
    return row
  }

  _upsert(row) {
    const now = new Date().toISOString()
    this._db()
      .prepare(
        `INSERT INTO stats_daily (day, recv, send, total, group_count, active_groups, user_count, active_users, redis_keys, namespaces, created_at, updated_at)
         VALUES (@day, @recv, @send, @total, @group_count, @active_groups, @user_count, @active_users, @redis_keys, @namespaces, @now, @now)
         ON CONFLICT(day) DO UPDATE SET
           recv=@recv, send=@send, total=@total, group_count=@group_count, active_groups=@active_groups,
           user_count=@user_count, active_users=@active_users, redis_keys=@redis_keys, namespaces=@namespaces,
           updated_at=@now`,
      )
      .run({...row, now})
  }

  /**
   * 回填历史：实时趋势里有、表里没有的天，补 recv/send/total。
   * 群数/用户数这类「当下值」过去无法还原，留空——宁可缺列，不造数据。
   */
  async _safeBackfill() {
    try {
      const db = this._db()
      const known = new Set(db.prepare('SELECT day FROM stats_daily').all().map((r) => r.day))
      const res = await this.statsService.getTrend(BACKFILL_DAYS)
      const rows = (res?.trend || []).filter((t) => t.date && !known.has(t.date))
      if (!rows.length) return 0
      const ins = db.prepare(
        `INSERT OR IGNORE INTO stats_daily (day, recv, send, total, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      let n = 0
      const tx = db.transaction((list) => {
        for (const t of list) {
          n += ins.run(t.date, t.recv ?? null, t.send ?? null, t.total ?? null, new Date().toISOString(), new Date().toISOString()).changes
        }
      })
      tx(rows)
      if (n) logger?.mark?.(`[StatsDaily] 回填历史 ${n} 天`)
      return n
    } catch (e) {
      logger?.warn?.(`[StatsDaily] 回填失败：${e.message}`)
      return 0
    }
  }

  /** 给 getTrend 合并用：date -> {recv, send, total}（只查最近 days 天） */
  mapByDay(days = 120) {
    try {
      const rows = this._db()
        .prepare('SELECT day, recv, send, total FROM stats_daily ORDER BY day DESC LIMIT ?')
        .all(Math.max(1, Math.min(400, Number(days) || 120)))
      return new Map(rows.map((r) => [r.day, {recv: r.recv, send: r.send, total: r.total}]))
    } catch {
      return new Map()
    }
  }

  /** 明细列表（调试 / 以后做历史图表用） */
  list(days = 60) {
    return this._db()
      .prepare('SELECT * FROM stats_daily ORDER BY day DESC LIMIT ?')
      .all(Math.max(1, Math.min(400, Number(days) || 60)))
  }

  async _safeTick() {
    try {
      return await this.record()
    } catch (e) {
      logger?.warn?.(`[StatsDaily] 采集失败：${e.message}`)
    }
  }
}

export default StatsDailyService
