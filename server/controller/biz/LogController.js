import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 运行日志中心接口（/api/admin/logs）
 *
 * 把 `app/logs` 下的运行流水与错误堆栈接到后台，省掉手动翻文件夹：
 *   GET  /files                      日志文件清单
 *   GET  /entries?file&lines&level&q 按级别 / 关键字取尾部条目
 *   GET  /summary                    今日错误数、最近一条错误、占用
 *   GET  /download?file              下载原始文件
 *   POST /clear  {file, confirm:true} 清空（写审计）
 *   GET  /stream?file&from&level&q   SSE 实时流（增量推送新写入的日志行）
 *
 * 只读为主；清空需要 confirm 且限流，gz 归档拒绝清空。
 */
export default class LogController extends ApiController {

  logService = autowired('logService')

  constructor(yingApp) {
    super('/admin/logs', yingApp)
    this._hits = new Map()
  }

  registerRouters() {
    this.get('/files', this.files)
    this.get('/entries', this.entries)
    this.get('/summary', this.summary)
    this.get('/download', this.download)
    this.post('/clear', this.clear)
    this.get('/stream', this.stream)
  }

  _ctx(req) {
    return {
      actor: String(req.user?.username || req.body?.actor || ''),
      ip: String(req.ip || req.socket?.remoteAddress || ''),
    }
  }

  _rateLimit(req, action, times = 10, windowMs = 60_000) {
    const key = `${action}:${req.ip || ''}`
    const now = Date.now()
    const list = (this._hits.get(key) || []).filter((t) => now - t < windowMs)
    if (list.length >= times) {
      return false
    }
    list.push(now)
    this._hits.set(key, list)
    if (this._hits.size > 300) {
      for (const [k, v] of this._hits) {
        if (!v.some((t) => now - t < windowMs)) {
          this._hits.delete(k)
        }
      }
    }
    return true
  }

  async files() {
    try {
      return Result.ok(this.logService.listFiles())
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async entries(req) {
    try {
      const data = this.logService.read({
        file: String(req.query?.file || ''),
        lines: Number(req.query?.lines) || 300,
        level: req.query?.level ? String(req.query.level) : '',
        q: req.query?.q ? String(req.query.q) : '',
      })
      return Result.ok(data)
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async summary() {
    try {
      return Result.ok(this.logService.summary())
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async download(req, res) {
    try {
      const {name, buffer, size, gz} = this.logService.download(String(req.query?.file || ''))
      res.setHeader('Content-Type', gz ? 'application/gzip' : 'text/plain; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"`)
      res.setHeader('Content-Length', String(size))
      res.send(buffer)
      return Result.VOID
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async clear(req) {
    const confirm = req.body?.confirm
    if (confirm !== true && confirm !== 'CLEAR' && confirm !== 'clear') {
      return Result.error('清空日志需要 confirm:true 确认')
    }
    if (!this._rateLimit(req, 'logClear', 6)) {
      return Result.error('操作过于频繁，请稍后再试')
    }
    try {
      return Result.ok(this.logService.clear(String(req.body?.file || ''), this._ctx(req)))
    } catch (e) {
      return Result.error(e.message)
    }
  }

  /**
   * SSE 实时日志流。
   * 先校验文件名（便于在写 SSE 头之前以普通错误响应返回），再写
   * text/event-stream 头；每 15s 发一次心跳保活，文件增长时推送
   * `data: {type:'entries',entries}`，被清空/轮转时推送 `{type:'reset'}`。
   * 连接关闭（req close/aborted）时清理尾部监听器并结束响应。返回 Result.VOID
   * 以保留 HTTP 连接（框架见到 VOID 不会调用 res.send）。
   */
  async stream(req, res) {
    const file = String(req.query?.file || '')
    const level = req.query?.level ? String(req.query.level) : ''
    const q = req.query?.q ? String(req.query.q) : ''
    const from = Number(req.query?.from) || 0

    // 先校验，便于在写 SSE 头之前用普通错误响应返回
    try {
      this.logService.validateFile(file)
    } catch (e) {
      return Result.error(e.message)
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    // 关闭底层超时，避免长连接被服务端掐断
    if (req.socket && typeof req.socket.setTimeout === 'function') {
      req.socket.setTimeout(0)
    }
    if (typeof res.setTimeout === 'function') {
      res.setTimeout(0)
    }
    res.write('retry: 3000\n\n')
    res.write(`data: ${JSON.stringify({ type: 'open', file, from })}\n\n`)

    const send = (obj) => {
      if (res.writableEnded) return
      res.write(`data: ${JSON.stringify(obj)}\n\n`)
    }

    let tail
    try {
      tail = this.logService.createTail(file, { level, q, from }, {
        onEntries: (entries) => send({ type: 'entries', entries }),
        onReset: () => send({ type: 'reset' }),
      })
    } catch (e) {
      send({ type: 'error', message: Result.sanitize(e.message || String(e)) })
      res.end()
      return Result.VOID
    }

    const heartbeat = setInterval(() => {
      if (res.writableEnded) return
      res.write(': ping\n\n')
    }, 15000)

    const cleanup = () => {
      clearInterval(heartbeat)
      try {
        tail.stop()
      } catch {
        /* ignore */
      }
      try {
        res.end()
      } catch {
        /* ignore */
      }
    }
    req.on('close', cleanup)
    req.on('aborted', cleanup)

    return Result.VOID
  }
}
