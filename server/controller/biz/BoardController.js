import fs from 'node:fs'
import path from 'node:path'
import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * 自定义板块接口（免打包扩展 · 见 BoardService 头部说明）
 *
 * 页面 HTML 由 GET /page/:id 以同源 text/html 吐出；该路径在 TokenInterceptor 的
 * include 正则（^/api/.*）内，但 iframe 带不上 header，所以靠 query token 通过校验：
 *   frameSrc = /guoba/api/admin/boards/page/<id>?token=<jwt>
 * token 由菜单注入时用系统签发的长期令牌拼好（见 boardMenus.js）。
 */
export default class BoardController extends ApiController {

  boardService = autowired('boardService')

  boardPackageService = autowired('boardPackageService')

  realtimeService = autowired('boardRealtimeService')

  dbService = autowired('dbService')

  constructor(yingApp) {
    super('/admin/boards', yingApp)
    this._hits = new Map()
  }

  registerRouters() {
    this.get('/list', this.list)
    this.post('/save', this.save)
    this.post('/delete', this.remove)
    this.post('/toggle', this.toggle)
    this.get('/template/:kind', this.template)
    this.get('/page/:id', this.page)
    this.get('/asset/:name', this.asset)
    // Vue 板块组件脚本（ES Module，前端动态 import；只认 renderMode=vue 的板块）
    this.get('/vue/:id', this.vueScript)
    this.get('/assets', this.listAssets)
    this.get('/html/:id', this.getHtml)
    this.post('/html/:id', this.setHtml)
    this.get('/versions/:id', this.versions)
    this.get('/raw/:id', this.rawVersion)
    this.post('/restore/:id', this.restore)
    this.get('/health', this.health)
    // 板块插件包：导出为可分发 JSON / 从包导入（免打包扩展的正式协议）
    this.get('/package/:id', this.exportPackage)
    this.post('/package/import', this.importPackage)
    // 共享运行时：实时事件 + 统一数据代理
    this.get('/stream', this.stream)
    this.get('/data/:source', this.dataSource)
    this.get('/data-sources', this.dataSources)
    this.get('/realtime/status', this.realtimeStatus)
    this.post('/publish', this.publish)
  }

  /* ------------------------------ 写操作工具 ------------------------------ */

  _rateLimit(req, action, times = 12, windowMs = 60_000) {
    const key = action + ':' + (req.ip || req.socket?.remoteAddress || '')
    const now = Date.now()
    const arr = (this._hits.get(key) || []).filter((t) => now - t < windowMs)
    if (arr.length >= times) {
      this._hits.set(key, arr)
      return false
    }
    arr.push(now)
    this._hits.set(key, arr)
    return true
  }

  _ctx(req) {
    return {
      actor: String(req.user?.username || req.body?.actor || 'master'),
      ip: String(req.ip || req.socket?.remoteAddress || ''),
      ua: String(req.headers?.['user-agent'] || '').slice(0, 120),
    }
  }

  /* ------------------------------ 读 ------------------------------ */

  async list() {
    return Result.ok(this.boardService.list())
  }

  async health() {
    return Result.ok({ok: true, service: 'board', ts: Date.now()})
  }

  /* ------------------------------ 板块插件包 ------------------------------ */

  /** 导出板块为可分发 JSON 包（含它实际引用的自有静态资源） */
  async exportPackage(req) {
    try {
      const id = String(req.params?.id || '')
      return Result.ok(this.boardPackageService.exportBoard(id))
    } catch (e) {
      return Result.error(e.message || e)
    }
  }

  /** 导入板块包；overwrite=true 时覆盖同名板块 */
  async importPackage(req) {
    if (!this._rateLimit(req, 'board.package.import', 6, 60_000)) {
      return Result.error('操作过于频繁，请稍后再试')
    }
    const {pkg, overwrite, confirm} = req.body || {}
    if (confirm !== true && confirm !== 'true') return Result.error('请确认后导入')
    try {
      const r = this.boardPackageService.importBoard(pkg, {
        overwrite: overwrite === true || overwrite === 'true',
        ctx: this._ctx(req),
      })
      return Result.ok(r, `已导入板块「${r.id}」`)
    } catch (e) {
      return Result.error(e.message || e)
    }
  }

  /* ------------------------------ 共享运行时 ------------------------------ */

  /** SSE 实时事件流：?topic=a,b 或 ?topic=* 订阅全部；?last= 断线续传位点 */
  async stream(req, res) {
    await this.realtimeService.start()
    const raw = String(req.query?.topic || '*')
    const topics = raw.split(',').map((s) => s.trim()).filter(Boolean)

    // 连接数上限：SSE 是长连接，超限时在建流前拒绝，避免异常重连刷满内存
    if (typeof this.realtimeService.sseFull === 'function' && this.realtimeService.sseFull()) {
      res.writeHead(503, {'content-type': 'text/plain; charset=utf-8'})
      res.end('too many clients')
      return Result.VOID
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    if (req.socket && typeof req.socket.setTimeout === 'function') req.socket.setTimeout(0)
    if (typeof res.setTimeout === 'function') res.setTimeout(0)
    res.write('retry: 2000\n\n')
    res.write(`data: ${JSON.stringify({type: 'open', topics, ts: Date.now()})}\n\n`)

    const id = this.realtimeService.addSse(res, req, topics)
    if (!id) { res.end(); return Result.VOID } // 并发下刚好被占满
    // 若带 last，补发之后缓存的事件（这里简单处理：告诉客户端当前位点）
    res.write(`data: ${JSON.stringify({type: 'ready', id, topics})}\n\n`)
    try { this.realtimeService.publish('board.client.connected', {id, topics}) } catch {}
    return Result.VOID
  }

  /** 统一数据代理：GET /data/:source?params... —— 全部只读 */
  async dataSource(req) {
    const source = String(req.params?.source || '')
    const params = {...(req.query || {})}
    delete params.token
    const out = await this.realtimeService.data(source, params)
    if (!out.ok) return Result.error(out.error)
    return Result.ok(out.data)
  }

  /** 列出所有可用数据源 */
  async dataSources() {
    return Result.ok({items: this.realtimeService.listSources()})
  }

  /** 实时通道状态（管理页诊断用） */
  async realtimeStatus() {
    return Result.ok(this.realtimeService.status())
  }

  /** 发布事件：板块页/插件主动广播（带 confirm + 限流 + 审计） */
  async publish(req) {
    if (!this._rateLimit(req, 'board.publish', 30, 60_000)) {
      return Result.error('操作过于频繁，请稍后再试')
    }
    const {topic, payload, confirm} = req.body || {}
    if (confirm !== true && confirm !== 'true') return Result.error('请确认后提交')
    const t = String(topic || '')
    if (!/^[a-z0-9_.:-]{1,64}$/i.test(t)) return Result.error('topic 非法')
    await this.realtimeService.start()
    const ev = await this.realtimeService.publishGlobal(t, payload)
    this.dbService?.writeAudit?.({
      actor: String(req.user?.username || ''),
      action: 'board.publish',
      target: t,
      detail: {payload},
      ip: String(req.ip || req.socket?.remoteAddress || ''),
    })
    return Result.ok(ev)
  }

  async template(req) {
    const kind = String(req.params?.kind || 'blank')
    return Result.ok({kind, html: this.boardService.template(kind)})
  }

  async versions(req) {
    const id = String(req.params?.id || '')
    return Result.ok({items: this.boardService.pageVersions(id)})
  }

  /** 读取某个历史备份的原文（供编辑器载入）。file 参数严格限定为 .bak.<时间戳> 文件 */
  async rawVersion(req, res) {
    const id = String(req.params?.id || '')
    const file = String(req.query?.file || '')
    const html = this.boardService.readPageVersion(id, file)
    if (html === null) return Result.error('历史版本不存在')
    res.set('Cache-Control', 'no-store')
    res.type('text/plain')
    res.send(html)
    return Result.VOID
  }

  async listAssets() {
    return Result.ok({items: this.boardService.listAssets()})
  }

  /** 内置静态资源（three.js 等），iframe 里的 importmap/CDN 兜底走这里 */
  async asset(req, res) {
    const name = String(req.params?.name || '')
    const a = this.boardService.asset(name)
    if (!a) return Result.error('资源不存在')
    res.set('Cache-Control', 'public, max-age=86400')
    res.type(a.type)
    res.send(a.content)
    return Result.VOID
  }

  /**
   * Vue 板块组件脚本（ES Module）。
   * 前端用 import(/* @vite-ignore *\/ url) 动态加载，JS 不能带自定义 header，
   * 故此路由公开（同 asset）；脚本本身不含数据，数据一律走带鉴权的 /data/:source。
   * 只有注册表里 renderMode=vue 且 enabled 的板块才会被吐出。
   */
  async vueScript(req, res) {
    const id = String(req.params?.id || '')
    const a = this.boardService.vueScript(id)
    if (!a) return Result.error('板块脚本不存在或未启用 Vue 模式')
    res.set('Cache-Control', 'no-cache')
    res.type(a.type)
    res.send(a.content)
    return Result.VOID
  }

  /**
   * 页面 HTML —— 同源 iframe 直接加载。
   * 注意：这里不走 Result.ok 包装，直接吐 text/html，否则 iframe 拿到的是 JSON。
   */
  async page(req, res) {
    const id = String(req.params?.id || '')
    let html = this.boardService.readPage(id)
    if (html === null) {
      html = this.boardService.template('blank')
    }
    res.set('Cache-Control', 'no-store')
    res.type('text/html')
    res.send(html)
    return Result.VOID
  }

  async getHtml(req) {
    const id = String(req.params?.id || '')
    const html = this.boardService.readPage(id)
    return Result.ok({id, html: html ?? this.boardService.template('blank'), exists: html !== null})
  }

  /* ------------------------------ 写 ------------------------------ */

  async save(req) {
    if (!this._rateLimit(req, 'board.save', 20, 60_000)) {
      return Result.error('操作过于频繁，请稍后再试')
    }
    const {board, confirm} = req.body || {}
    if (confirm !== true && confirm !== 'true') {
      return Result.error('请确认后提交')
    }
    try {
      return Result.ok(this.boardService.saveBoard(board, this._ctx(req)))
    } catch (e) {
      return Result.error(e.message || e)
    }
  }

  async remove(req) {
    if (!this._rateLimit(req, 'board.delete', 10, 60_000)) {
      return Result.error('操作过于频繁，请稍后再试')
    }
    const {id, confirm} = req.body || {}
    if (confirm !== true && confirm !== 'true') {
      return Result.error('请确认后提交')
    }
    try {
      return Result.ok(this.boardService.deleteBoard(id, this._ctx(req)))
    } catch (e) {
      return Result.error(e.message || e)
    }
  }

  async toggle(req) {
    if (!this._rateLimit(req, 'board.toggle', 20, 60_000)) {
      return Result.error('操作过于频繁，请稍后再试')
    }
    const {id, enabled, confirm} = req.body || {}
    if (confirm !== true && confirm !== 'true') {
      return Result.error('请确认后提交')
    }
    try {
      return Result.ok(this.boardService.toggleBoard(id, enabled, this._ctx(req)))
    } catch (e) {
      return Result.error(e.message || e)
    }
  }

  async setHtml(req) {
    if (!this._rateLimit(req, 'board.html.write', 30, 60_000)) {
      return Result.error('操作过于频繁，请稍后再试')
    }
    const {html, confirm} = req.body || {}
    if (confirm !== true && confirm !== 'true') {
      return Result.error('请确认后提交')
    }
    try {
      const id = String(req.params?.id || '')
      return Result.ok(this.boardService.writePage(id, html, this._ctx(req)))
    } catch (e) {
      return Result.error(e.message || e)
    }
  }

  async restore(req) {
    if (!this._rateLimit(req, 'board.restore', 10, 60_000)) {
      return Result.error('操作过于频繁，请稍后再试')
    }
    const {confirm} = req.body || {}
    if (confirm !== true && confirm !== 'true') {
      return Result.error('请确认后提交')
    }
    try {
      const id = String(req.params?.id || '')
      return Result.ok(this.boardService.restorePage(id, this._ctx(req)))
    } catch (e) {
      return Result.error(e.message || e)
    }
  }
}
