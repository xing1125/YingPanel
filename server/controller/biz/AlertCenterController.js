import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 统一告警中心接口
 *
 * GET /admin/alert-center/list   聚合签到/插件/系统三源告警
 */
export default class AlertCenterController extends ApiController {

  alertCenterService = autowired('alertCenterService')

  constructor(yingApp) {
    super('/admin/alert-center', yingApp)
  }

  registerRouters() {
    this.get('/list', this.list)
  }

  async list() {
    return Result.ok(await this.alertCenterService.list())
  }
}
