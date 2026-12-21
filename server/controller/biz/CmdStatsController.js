import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 指令使用统计接口
 *
 * GET /admin/cmd-stats/list?days=7   最近 N 天指令/群/用户/插件排行
 */
export default class CmdStatsController extends ApiController {

  cmdStatsService = autowired('cmdStatsService')

  constructor(yingApp) {
    super('/admin/cmd-stats', yingApp)
  }

  registerRouters() {
    this.get('/list', this.list)
  }

  async list(req) {
    return Result.ok(await this.cmdStatsService.list({days: req.query?.days}))
  }
}
