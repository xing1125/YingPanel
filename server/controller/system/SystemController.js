import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'
import {sleep} from '#ying.utils'

/**
 * 系统相关
 */
export class SystemController extends ApiController {

  systemService = autowired('systemService')
  dbService = autowired('dbService')

  constructor(yingApp) {
    super('/sys', yingApp)
    this._hits = new Map()
  }

  /** 简易限流：同 action + IP 在窗口内最多 times 次 */
  _rateLimit(req, action, times = 3, windowMs = 60_000) {
    const key = `${action}:${req.ip || req.socket?.remoteAddress || 'unknown'}`
    const now = Date.now()
    const list = (this._hits.get(key) || []).filter((t) => now - t < windowMs)
    if (list.length >= times) return false
    list.push(now)
    this._hits.set(key, list)
    return true
  }

  /** 写审计 */
  _audit(req, action, target, detail) {
    try {
      this.dbService?.writeAudit?.({
        actor: String(req.user?.username || ''),
        action,
        target: String(target ?? ''),
        detail: detail ?? '',
        ip: String(req.headers?.['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim(),
      })
    } catch {
      /* 审计失败不阻断主流程 */
    }
  }

  registerRouters() {
    this.post('/restart-guoba', this.doRestartGuoba)

    this.put('/fs/create-dir', this.putCreateDir)
    this.get('/fs/tree/root', this.getFsTreeRoot)
    this.get('/fs/tree/children', this.getFsTreeChildren)
  }

  async doRestartGuoba(req) {
    if (!this._rateLimit(req, 'sys.restart', 2, 120_000)) return Result.error('操作过于频繁，请稍后再试')
    this._audit(req, 'system.restart', 'ying')
    if (Ying && Ying.reload) {
      const r = await Promise.any([Ying.reload(), sleep(500)])
      // TRSS 共享端口模式下无法热重载（会关掉 Bot 主 server），reload 会拦截并返回 shared
      if (r && r.shared) {
        return Result.error('当前为共享端口模式，不支持热重载。请重启 Bot（pm2 restart TRSS-Yunzai）使改动生效')
      }
      return Result.ok({}, '荧后台重启成功~')
    } else {
      return Result.error({}, '荧后台服务异常，请手动重启！')
    }
  }

  async putCreateDir(req) {
    let {path, name} = req.body
    let result = await this.systemService.createDir(path, name)
    this._audit(req, 'system.mkdir', path + '/' + name)
    return Result.ok(result)
  }

  async getFsTreeRoot() {
    let result = await this.systemService.getFsTreeRoot()
    return Result.ok(result)
  }

  async getFsTreeChildren(req) {
    let {path} = req.query
    let result = await this.systemService.getFsTreeChildren(path)
    return Result.ok(result)
  }

}
