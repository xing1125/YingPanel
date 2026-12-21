import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 后台控制台接口
 *
 * GET  /admin/console/status            Bot 在线状态与目标数
 * GET  /admin/console/targets          群/好友列表（?kind=group&keyword=）
 * POST /admin/console/send             以 Bot 身份发消息 {kind,id,text}
 * POST /admin/console/exec             模拟执行指令 {kind,id,cmd,deliver,asOwner,confirm}
 * GET  /admin/console/history          最近记录（?limit=30）
 */
export default class ConsoleController extends ApiController {

  consoleService = autowired('consoleService')
  dbService = autowired('dbService')

  constructor(yingApp) {
    super('/admin/console', yingApp)
    this._hits = new Map()
  }

  /** 危险操作二次确认：body.confirm 必须为 true */
  _confirmed(req) {
    return req.body?.confirm === true || req.body?.confirm === 'true' || req.body?.confirm === 'DELETE'
  }

  /** 简易限流：同 action + IP 在窗口内最多 times 次 */
  _rateLimit(req, action, times = 5, windowMs = 60_000) {
    const key = `${action}:${req.ip || req.socket?.remoteAddress || 'unknown'}`
    const now = Date.now()
    const list = (this._hits.get(key) || []).filter((t) => now - t < windowMs)
    if (list.length >= times) return false
    list.push(now)
    this._hits.set(key, list)
    if (this._hits.size > 500) {
      for (const [k, v] of this._hits) if (!v.some((t) => now - t < windowMs)) this._hits.delete(k)
    }
    return true
  }

  /** 操作审计：actor 取登录用户，不再硬编码 console */
  _audit(req, action, target, detail) {
    try {
      this.dbService?.writeAudit?.({
        actor: String(req.user?.username || req.body?.actor || 'console'),
        action,
        target: String(target ?? ''),
        detail: detail ?? '',
        ip: String(req.ip || req.socket?.remoteAddress || ''),
      })
    } catch { /* 审计失败不阻断主流程 */ }
  }

  registerRouters() {
    this.get('/status', this.status)
    this.get('/targets', this.targets)
    this.post('/send', this.send)
    this.post('/exec', this.exec)
    this.get('/history', this.history)
  }

  async status() {
    return Result.ok(await this.consoleService.status())
  }

  async targets(req) {
    const kind = String(req.query?.kind || 'group')
    const keyword = String(req.query?.keyword || '')
    try {
      return Result.ok(await this.consoleService.targets(kind, keyword))
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async send(req) {
    const {kind, id, text} = req.body || {}
    // 前端 send 无二次确认开关，不改前端契约；改为限流 + 审计（actor 取真实用户），
    // 权限层已把本接口提到 system:write（仅 super），风险已收紧。
    if (!this._rateLimit(req, 'console.send', 5)) return Result.error('操作过于频繁，请稍后再试')
    try {
      const data = await this.consoleService.send({kind, id, text})
      this._audit(req, 'console.send', `${kind}:${id}`, String(text ?? '').slice(0, 120))
      return Result.ok(data, '发送成功')
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async exec(req) {
    const {kind, id, cmd, deliver, asOwner, confirm, timeout} = req.body || {}
    if (!this._confirmed(req)) return Result.error('模拟执行指令属于高危操作，请确认后重试')
    if (!this._rateLimit(req, 'console.exec', 3)) return Result.error('操作过于频繁，请稍后再试')
    try {
      const data = await this.consoleService.exec({
        kind,
        id,
        cmd,
        deliver: deliver === true || deliver === 'true',
        asOwner: asOwner !== false && asOwner !== 'false',
        confirm: confirm === true || confirm === 'true',
        timeout: Number(timeout) || 15000,
      })
      this._audit(req, 'console.exec', `${kind}:${id}`, String(cmd ?? '').slice(0, 120))
      return Result.ok(data)
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async history(req) {
    const limit = Number(req.query?.limit) || 30
    return Result.ok(await this.consoleService.history(limit))
  }
}
