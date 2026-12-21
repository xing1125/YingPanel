import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

export class PermissionController extends ApiController {

  systemService = autowired('systemService')
  permService = autowired('permService')

  constructor(yingApp) {
    super('', yingApp)
  }

  registerRouters() {
    this.get('/getPermCode', this.getPermCode)
    this.get('/getMenuList', this.getMenuList)
  }

  // 获取用户权限（RBAC：返回角色操作码，前端按此禁用写操作按钮）
  async getPermCode(req) {
    // 无角色一律按最小权限处理，绝不默认 super
    const role = req.user?.role || 'viewer'
    let ops = []
    try {
      ops = this.permService?.permsOf?.(role) || []
    } catch (e) {
      logger?.error?.(`[荧] 读取权限码失败，按最小权限返回：${e?.message}`)
      ops = []
    }
    return Result.ok({
      permCode: ops,
      role,
      liteToken: this.systemService.getLiteToken(),
    })
  }

  // 菜单按角色过滤
  async getMenuList(req) {
    let menus = await this.systemService.queryMenus()
    const role = req.user?.role || 'viewer'
    try {
      menus = this.permService?.filterMenus?.(menus, role) || []
    } catch (e) {
      // 过滤失败不能再返回全量菜单（等于泄露高权限入口），改为只留无害的首页
      logger?.error?.(`[荧] 菜单过滤失败，降级为最小菜单：${e?.message}`)
      menus = (menus || []).filter((m) => m?.meta?.perm === 'home')
    }
    return Result.ok(menus)
  }
}
