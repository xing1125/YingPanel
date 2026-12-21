import {Service} from '#ying.framework'
import {_paths} from '#ying.platform'
import path from 'node:path'
import {pruneCrossDay, scanBackups, ymd} from '../../../utils/cleanupBuildBackups.js'

/**
 * 构建备份清理
 *
 * 后台每次「重新构建 + 部署」都会留一份整目录备份，一次十几 MB：
 *   · <root>/plugins/Guoba-Plugin/server/static.bak-*   部署前把整个 static 挪走
 *   · <root>/guoba-web-fork/dist.old-*                  构建前把旧 dist 挪走
 * 一天改几次界面就能堆到几百 MB，靠人手删永远会忘。
 *
 * 所以交给 Bot 自己收拾：后台挂载完成后起一个每小时醒一次的定时器，
 * **只删目录名日期早于今天的**，当天的一律保留（当天还要拿来回滚）。
 *
 * 三条安全底线：
 *   1. 只认这两个父目录 + 固定前缀，别的路径不碰
 *   2. 解析不出日期的目录跳过不删 —— 宁可留错，不可删错
 *   3. 所有异常在本服务内吃掉，只留一条 warn，绝不影响后台启动
 *
 * 判定与删除的纯逻辑在 server/utils/cleanupBuildBackups.js，方便离线探针直测。
 */

/** 每小时醒一次：跨天那一刻机器可能在忙或刚重启，用小时级轮询兜住 */
const TICK_MS = 60 * 60 * 1000

/** 启动后先等一会儿，避开启动高峰（那时正在读日志、连微信） */
const FIRST_DELAY_MS = 90 * 1000

/** 早于这个点不动手：凌晨重启时别把「昨天的备份」在用户还在看的时候删掉 */
const RUN_HOUR = 4

export class BuildBackupService extends Service {

  constructor(app) {
    super(app)
    this._timer = null
    this._lastDay = ''
  }

  /** 由 YingApplication 挂载完成后调用（幂等） */
  start() {
    if (this._timer) return
    this._timer = setInterval(() => this._safeRun(), TICK_MS)
    this._timer.unref?.()
    this._bootTimer = setTimeout(() => {
      this._bootTimer = null
      this._safeRun()
    }, FIRST_DELAY_MS)
    this._bootTimer?.unref?.()
  }

  /** 停止定时器（reload / 关停时调用） */
  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null }
    if (this._bootTimer) { clearTimeout(this._bootTimer); this._bootTimer = null }
  }

  /** 需要清理的两处：都从 _paths 推出来，不写死盘符 */
  roots() {
    return [
      // static.bak-* 就在 static 的上一层（server/）
      {dir: path.dirname(_paths.staticPath), prefix: /^static\.bak[-.]/},
      // dist.old-* 在前端源码仓库根目录
      {dir: path.join(_paths.root, 'guoba-web-fork'), prefix: /^dist\.old[-.]/},
    ]
  }

  /** 只列清单，不删。供人工核对 */
  inspect() {
    const today = ymd()
    const {drop, keep, unknown} = scanBackups(this.roots(), today)
    const sum = (arr) => arr.reduce((s, x) => s + x.size, 0)
    return {
      today,
      dropCount: drop.length,
      dropSize: sum(drop),
      keepCount: keep.length,
      keepSize: sum(keep),
      unknown,
    }
  }

  /** 立刻清一次（跳过时间判断），供手动触发 */
  runNow() {
    return this._run(true)
  }

  _safeRun() {
    try {
      this._run(false)
    } catch (e) {
      logger?.warn?.(`[Backup] 清理失败：${e.message}`)
    }
  }

  /**
   * @param {boolean} force 手动触发时跳过「几点 / 今天跑过没」的判断
   */
  _run(force = false) {
    const now = new Date()
    const today = ymd(now)
    if (!force) {
      if (now.getHours() < RUN_HOUR) return {ok: true, skipped: 'too-early'}
      if (this._lastDay === today) return {ok: true, skipped: 'already-done'}
    }

    const res = pruneCrossDay(this.roots(), today, (msg) => logger?.warn?.(`[Backup] ${msg}`))
    this._lastDay = today

    if (res.deleted.length) {
      const freed = `${(res.freed / 1024 / 1024).toFixed(1)}MB`
      logger?.mark?.(`[Backup] 清理跨天构建备份 ${res.deleted.length} 份，释放 ${freed}`)
    }
    return {ok: true, ...res}
  }
}
