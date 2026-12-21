import { autowired, Result } from '#ying.framework'
import { ApiController } from '#ying.platform'

/**
 * ComWeChat 客户端运行接口（/api/admin/client）
 *
 *   GET /status            进程级监控快照（在线 / 运行时长 / 内存 / 线程 / 句柄 / CPU% / 注入）
 *   GET /logs              客户端日志文件清单
 *   GET /log?file&lines&level&q   尾部条目（带级别 / 关键字过滤）
 *   GET /log-stream?file&from&level&q   SSE 实时日志流
 *
 * 只读。SSE 实现照抄 LogController（写头 / 心跳 / 增量推送 / 关闭清理）。
 */
export default class ClientController extends ApiController {

  clientService = autowired('clientService')

  constructor(yingApp) {
    super('/admin/client', yingApp)
  }

  registerRouters() {
    this.get('/status', this.status)
    this.get('/logs', this.logs)
    this.get('/log', this.log)
    this.get('/log-stream', this.logStream)
  }

  async status() {
    try {
      return Result.ok(this.clientService.status())
    } catch (e) {
      return Result.error(`读取客户端状态失败：${e?.message || e}`)
    }
  }

  async logs() {
    try {
      return Result.ok(this.clientService.listLogs())
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async log(req) {
    try {
      const data = this.clientService.read({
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

  /**
   * SSE 实时日志流（与 LogController.stream 同构）。
   * 先校验文件名（便于在写 SSE 头之前以普通错误响应返回），再写
   * text/event-stream 头；每 15s 心跳保活，文件增长时推送
   * {type:'entries',entries}，被清空 / 轮转时推送 {type:'reset'}。
   */
  async logStream(req, res) {
    const file = String(req.query?.file || '')
    const level = req.query?.level ? String(req.query.level) : ''
    const q = req.query?.q ? String(req.query.q) : ''

    try {
      this.clientService.validateFile(file)
    } catch (e) {
      return Result.error(e.message)
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    if (req.socket && typeof req.socket.setTimeout === 'function') {
      req.socket.setTimeout(0)
    }
    if (typeof res.setTimeout === 'function') {
      res.setTimeout(0)
    }
    res.write('retry: 3000\n\n')
    res.write(`data: ${JSON.stringify({ type: 'open', file })}\n\n`)

    const send = (obj) => {
      if (res.writableEnded) return
      res.write(`data: ${JSON.stringify(obj)}\n\n`)
    }

    let tail
    try {
      tail = this.clientService.createTail(file, { level, q }, {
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
