import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 插件快照统一通道（《荧底层建议》P2-9）
 *
 * 注意与既有的 SnapshotController（/admin/snapshots，战力趋势）区分：
 * 这里是「插件 → 后台」的数据快照约定通道。
 *
 * GET /admin/plugin-snapshot            谁在提供快照（含未落文件的声明者）
 * GET /admin/plugin-snapshot/:plugin    读一份快照（带 ageSec / fresh 元信息）
 *
 * 插件侧约定：把快照写到 data/<插件名>/snapshot.json，文件里带 "at"（ISO 时间）
 * 可选 "ttl"（秒）。详见 PluginSnapshotService 头注释。
 *
 * 坑：**处理器方法不能叫 `get`** —— 会把基类用来注册路由的 `this.get(path, handler)`
 * 一并遮蔽，registerRouters 里第一行就调到自己的处理器上（此时字段初始化还没跑完，
 * autowired 是 undefined），构造直接炸。所以这里叫 `snapshot`。
 */
export default class PluginSnapshotController extends ApiController {

  pluginSnapshotService = autowired('pluginSnapshotService')

  constructor(yingApp) {
    super('/admin/plugin-snapshot', yingApp)
  }

  registerRouters() {
    this.get('/', this.providers)
    this.get('/:plugin', this.snapshot)
  }

  async providers() {
    return Result.ok({providers: this.pluginSnapshotService.providers()})
  }

  async snapshot(req) {
    const name = String(req.params?.plugin || '')
    const res = this.pluginSnapshotService.get(name)
    if (!res.ok) return Result.error(`快照不可用（${res.error}）`)
    return Result.ok(res)
  }
}
