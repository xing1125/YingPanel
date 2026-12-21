import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'
import {BotActions} from '#ying.utils'

/** Bot相关操作 */
export class BotController extends ApiController {

  dbService = autowired('dbService')

  constructor(yingApp) {
    super('/bot', yingApp)
    this._hits = new Map()
  }

  registerRouters() {
    this.post('/restart', this.doRestart)
  }

  async doRestart(req) {
    // 操作码已提到 system:write（仅 super）；这里补限流 + 审计
    const now = Date.now()
    const key = req.ip || req.socket?.remoteAddress || 'unknown'
    const list = (this._hits.get(key) || []).filter((t) => now - t < 120_000)
    if (list.length >= 2) return Result.error('操作过于频繁，请稍后再试')
    list.push(now)
    this._hits.set(key, list)
    try {
      this.dbService?.writeAudit?.({
        actor: String(req.user?.username || ''),
        action: 'system.restart',
        target: 'bot-process',
        detail: 'via /api/bot/restart',
        ip: String(req.ip || req.socket?.remoteAddress || ''),
      })
    } catch { /* 审计失败不阻断主流程 */ }
    await BotActions.doRestart()
    return Result.ok({}, '重启成功~')
  }

}
