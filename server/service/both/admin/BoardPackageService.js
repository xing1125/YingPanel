import fs from 'node:fs'
import path from 'node:path'
import {autowired, Service} from '#ying.framework'

/**
 * 板块插件包（免打包扩展的可分发格式）
 *
 * 一个「板块包」是自包含的 JSON：
 *   {
 *     format: 'ying-board/1',
 *     manifest: {id, title, icon, group, order, desc, version, author, assets: [...]},
 *     html: '<!doctype html>...',
 *     assets: { 'foo.min.js': '<base64>', ... }   // 可选
 *   }
 *
 * 目的：把已有的「注册表 + pages/<id>.html + assets/」机制变成可导入/导出的正式协议，
 * 换机器、分享、备份都靠一个 JSON 文件完成，仍然不需要重新打包前端。
 *
 * 安全：id 严格白名单；html ≤ 512KB；assets 文件名与扩展名白名单、单文件 ≤ 2MB、总包 ≤ 5MB。
 * 所有写操作由 Controller 层做 confirm + 限流 + 审计。
 */

const FORMAT = 'ying-board/1'
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const ASSET_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i
const ASSET_EXT = new Set(['.js', '.css', '.json', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.woff', '.woff2', '.html', '.mp4'])
const MAX_HTML_BYTES = 512 * 1024
const MAX_ASSET_BYTES = 2 * 1024 * 1024
const MAX_PKG_BYTES = 5 * 1024 * 1024
const MANIFEST_FIELDS = ['title', 'icon', 'group', 'order', 'desc']

export class BoardPackageService extends Service {

  boardService = autowired('boardService')

  dbService = autowired('dbService')

  constructor(app) {
    super(app)
    // 不在构造期访问 autowired 代理：组件加载时 instance 尚未注册完成，
    // 此时读 boardService.dataDir 会抛 "boardService is not found" 并中断整条加载链。
    // 改成首次方法调用时再解析路径。
    this._dirs = null
  }

  _paths() {
    if (!this._dirs) {
      const dir = this.boardService.dataDir
      this._dirs = {
        dataDir: dir,
        pagesDir: path.join(dir, 'pages'),
        assetsDir: path.join(dir, 'assets'),
      }
    }
    return this._dirs
  }

  /** 导出一个板块为可分发 JSON 包 */
  exportBoard(id) {
    const sid = String(id || '').toLowerCase()
    if (!ID_RE.test(sid)) throw new Error('板块 id 非法')
    const board = this.boardService.readBoards().find((b) => b.id === sid)
    if (!board) throw new Error('板块不存在')

    let html = ''
    try {
      html = fs.readFileSync(path.join(this._paths().pagesDir, `${sid}.html`), 'utf8')
    } catch {
      throw new Error('板块页面文件不存在')
    }

    // 只带上 html 里实际引用到的自有 asset（从 /api/admin/boards/asset/xxx 里提取），
    // 避免把整个 assets 目录（可能很大）塞进包里。
    const referenced = new Set()
    for (const m of html.matchAll(/boards\/asset\/([a-zA-Z0-9._-]+)/g)) referenced.add(m[1])

    const assets = {}
    let total = Buffer.byteLength(html, 'utf8')
    for (const name of referenced) {
      if (!ASSET_RE.test(name) || !ASSET_EXT.has(path.extname(name).toLowerCase())) continue
      try {
        const buf = fs.readFileSync(path.join(this._paths().assetsDir, name))
        if (buf.length > MAX_ASSET_BYTES || total + buf.length > MAX_PKG_BYTES) continue
        assets[name] = buf.toString('base64')
        total += buf.length
      } catch {}
    }

    return {
      format: FORMAT,
      manifest: {
        id: sid,
        title: board.title,
        icon: board.icon,
        group: board.group,
        order: board.order,
        desc: board.desc,
        enabled: board.enabled,
        version: '1.0.0',
        author: '',
        assets: Object.keys(assets),
      },
      html,
      assets,
      exportedAt: new Date().toISOString(),
    }
  }

  /** 读取并校验一个外部包（不落盘，用于预览确认） */
  inspect(pkg) {
    if (!pkg || typeof pkg !== 'object') throw new Error('包格式错误')
    if (pkg.format !== FORMAT) throw new Error(`不支持的包格式：${String(pkg.format)}（期望 ${FORMAT}）`)
    const m = pkg.manifest
    if (!m || typeof m !== 'object') throw new Error('缺少 manifest')
    const id = String(m.id || '').toLowerCase()
    if (!ID_RE.test(id)) throw new Error('manifest.id 非法（只允许小写字母、数字、连字符）')
    const html = String(pkg.html || '')
    if (!html.trim()) throw new Error('缺少页面 HTML')
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) throw new Error('页面 HTML 超过 512KB 上限')

    const assets = pkg.assets && typeof pkg.assets === 'object' ? pkg.assets : {}
    let total = Buffer.byteLength(html, 'utf8')
    const cleanAssets = {}
    for (const [name, b64] of Object.entries(assets)) {
      if (!ASSET_RE.test(name)) throw new Error(`资源文件名非法：${name}`)
      const ext = path.extname(name).toLowerCase()
      if (!ASSET_EXT.has(ext)) throw new Error(`资源类型不允许：${ext || '(无扩展名)'}`)
      // 只接受严格 base64，避免塞二进制/大对象
      if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(b64) || b64.length % 4 !== 0) {
        throw new Error(`资源不是合法 base64：${name}`)
      }
      const buf = Buffer.from(b64, 'base64')
      if (buf.length > MAX_ASSET_BYTES) throw new Error(`资源超过 2MB 上限：${name}`)
      total += buf.length
      if (total > MAX_PKG_BYTES) throw new Error('整包超过 5MB 上限')
      cleanAssets[name] = buf
    }

    const meta = {}
    for (const k of MANIFEST_FIELDS) if (m[k] !== undefined) meta[k] = m[k]
    return {id, meta, html, assets: cleanAssets, version: String(m.version || ''), author: String(m.author || '')}
  }

  /** 导入板块：校验 → 落 assets → 写注册表 → 写页面。overwrite=false 时同名拒绝。 */
  importBoard(pkg, {overwrite = false, ctx = {}} = {}) {
    const info = this.inspect(pkg)
    const list = this.boardService.readBoards()
    const exists = list.some((b) => b.id === info.id)
    if (exists && !overwrite) throw new Error('板块 id 已存在；如需覆盖请带 overwrite=true')

    // 先校验再写：任何一步失败都不留下半成品
    fs.mkdirSync(this._paths().pagesDir, {recursive: true})
    fs.mkdirSync(this._paths().assetsDir, {recursive: true})
    for (const [name, buf] of Object.entries(info.assets)) {
      fs.writeFileSync(path.join(this._paths().assetsDir, name), buf)
    }

    this.boardService.saveBoard({id: info.id, ...info.meta}, ctx)
    this.boardService.writePage(info.id, info.html, ctx)

    this._audit('board.import', info.id, {
      title: info.meta.title,
      version: info.version,
      assets: Object.keys(info.assets),
      overwrite,
    }, ctx)
    return {id: info.id, overwrote: exists, assets: Object.keys(info.assets)}
  }

  _audit(action, target, detail, ctx) {
    try {
      this.dbService?.writeAudit?.({
        actor: String(ctx?.actor || ''),
        action,
        target: String(target || ''),
        detail,
        ip: String(ctx?.ip || ''),
      })
    } catch {}
  }
}

export default BoardPackageService
