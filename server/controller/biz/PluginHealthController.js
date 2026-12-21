import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 插件健康度接口
 *
 * GET /admin/plugin-health/list   全量插件健康列表（加载状态/类数/数据体积）
 */
export default class PluginHealthController extends ApiController {

  pluginHealthService = autowired('pluginHealthService')

  constructor(yingApp) {
    super('/admin/plugin-health', yingApp)
  }

  registerRouters() {
    this.get('/list', this.list)
  }

  /** ?force=1 时清缓存重扫（前端「重新扫描」按钮） */
  async list(req) {
    const force = req.query?.force === '1' || req.query?.force === 'true'
    return Result.ok(await this.pluginHealthService.list(force))
  }
}
