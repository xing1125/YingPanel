import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 游戏账号接口（用户统计页的游戏绑定矩阵 + 账号页的游戏维度明细）
 *
 *  GET /api/admin/games/overview            各游戏绑定概览（含鸣潮）
 *  GET /api/admin/games/:game/accounts      某游戏的账号明细（含 UID/昵称/CK/SK 标记）
 *  GET /api/admin/games/stoken/report        Stoken 状态明细（来自 Lotus 档案，只读）
 */
export default class GameAccountController extends ApiController {

  gameAccountService = autowired('gameAccountService')

  adminService = autowired('adminService')

  constructor(yingApp) {
    super('/admin/games', yingApp)
  }

  registerRouters() {
    this.get('/overview', this.overview)
    this.get('/stoken/report', this.stokenReport)
    this.get('/by-user', this.byUser)
    this.get('/:game/accounts', this.accounts)
    // 一键批量续期（2026-12-09）：和定时任务走同一个 service 事件，逻辑全在 lumi 的 ckRefresh
    this.post('/ck/refresh', this.ckRefresh)
    // 续期进度 / 上次结果（板页「刷新统计」轮询这个）
    this.get('/ck/refresh/status', this.ckRefreshStatus)
  }

  /** GET /api/admin/games/ck/refresh/status —— 进行中进度 + 上次成功失败数 + 当前存活数 */
  async ckRefreshStatus() {
    try {
      return Result.ok(this.adminService.ckRefreshStatus())
    } catch (e) {
      return Result.error(e.message)
    }
  }

  /**
   * POST /api/admin/games/ck/refresh[?dry=true]
   * 派发 guoba.cron.service.ckRefresh，由 lumi 那边串行换票。
   * 返回只代表"已派发"——真结果去 lumi 日志 / #ck状态 / 主人私聊看。
   */
  async ckRefresh(req) {
    const raw = req.query?.dry ?? req.body?.dry ?? ''
    const dry = raw === true || String(raw) === 'true' || String(raw) === '1'
    // 可选：只刷指定的几个 ltuid（游戏账号总控页展开行里的「刷新CK」用）
    const rawList = req.body?.ltuids ?? req.query?.ltuids
    const ltuids = Array.isArray(rawList)
      ? rawList.map(Number).filter(Boolean).slice(0, 200)
      : (rawList ? String(rawList).split(',').map(Number).filter(Boolean).slice(0, 200) : [])
    const Bot = globalThis.Bot
    if (typeof Bot?.em !== 'function') return Result.error('Bot 未就绪，等它启动完再试')
    try {
      Bot.em('guoba.cron.service.ckRefresh', {
        // manual 表示"人主动点的"，订阅方据此绕过 6.5 天门控
        args: dry ? ['dry', 'manual'] : ['manual'],
        ltuids,
        task: { id: 'manual' },
        source: 'manual'
      })
      return Result.ok({ dispatched: true, dry, ltuids: ltuids.length, service: 'ckRefresh' })
    } catch (e) {
      return Result.error(e.message)
    }
  }

  /** 按微信用户聚合的全部游戏账号视图（统一管理/调度入口） */
  async byUser(req) {
    try {
      const {q = '', page = 1, size = 20, game = ''} = req.query || {}
      return Result.ok(await this.gameAccountService.byUser({q, page, size, game}))
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async overview(req) {
    try {
      const force = String(req.query?.force || '') === 'true'
      return Result.ok(await this.gameAccountService.overview(force))
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async accounts(req) {
    try {
      const game = String(req.params?.game || '').trim()
      const q = String(req.query?.q || '')
      return Result.ok(await this.gameAccountService.accounts(game, {q}))
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async stokenReport(req) {
    try {
      const game = String(req.query?.game || '').trim()
      return Result.ok(await this.gameAccountService.stokenReport(game))
    } catch (e) {
      return Result.error(e.message)
    }
  }
}
