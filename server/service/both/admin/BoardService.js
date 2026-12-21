import fs from 'node:fs'
import path from 'node:path'
import {autowired, Service} from '#ying.framework'
import {_paths} from '#ying.platform'

/**
 * 自定义板块（免打包扩展）
 *
 * 目标：后台里可视化新增菜单板块 + 在线编辑页面 HTML，全程不碰前端源码、不重新打包。
 *
 * 存储位置（关键）：
 *   <Guoba-Plugin>/data/boards/boards.json     板块注册表（id/title/icon/group/order/enabled）
 *   <Guoba-Plugin>/data/boards/pages/<id>.html 每个板块的页面内容
 *
 * 为什么不放 server/static：
 *   guoba-web-fork/deploy-to-guoba.sh 部署时会把整个 static 改名备份再新建，
 *   放里面的自定义页面会被冲掉。data/ 不受前端部署影响。
 *
 * 页面通过 Controller 的 /admin/boards/page/:id 以同源 text/html 吐出，
 * 菜单项 meta.frameSrc 指过去，iframe 加载；token 走 query（iframe 带不上 header）。
 *
 * 安全约束：
 *   - id 严格白名单 [a-z0-9][a-z0-9-]{0,39}，杜绝 ../ 逃逸
 *   - HTML 体积上限 512KB，注册表上限 100 条
 *   - 所有写操作由 Controller 层做 confirm + 限流 + 审计
 */

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const GROUPS = new Set(['overview', 'data', 'plugin', 'content', 'account', 'system'])
const MAX_BOARDS = 100
const MAX_HTML_BYTES = 512 * 1024
const DEFAULT_IDS = new Set(['board-mgr']) // 管理页自身，禁止删除/改 id

function normalizeBoard(raw, i) {
  const o = raw && typeof raw === 'object' ? raw : {}
  const id = String(o.id || '').trim().toLowerCase()
  const group = String(o.group || 'plugin').trim().toLowerCase()
  const icon = String(o.icon || 'gmg:puzzle').trim()
  return {
    id,
    title: String(o.title || id || '未命名板块').trim().slice(0, 40),
    icon: /^[a-z0-9:_-]{1,64}$/i.test(icon) ? icon : 'gmg:puzzle',
    group: GROUPS.has(group) ? group : 'plugin',
    order: Number.isFinite(Number(o.order)) ? Number(o.order) : 100 + i,
    enabled: o.enabled !== false,
    desc: String(o.desc || '').trim().slice(0, 120),
    // 渲染模式：iframe（默认，整页 HTML）或 vue（宿主内 Vue 组件，免 iframe）
    renderMode: o.renderMode === 'vue' ? 'vue' : 'iframe',
  }
}

export class BoardService extends Service {

  dbService = autowired('dbService')

  constructor(app) {
    super(app)
    // _paths.pluginRoot = .../plugins/Guoba-Plugin；data 目录在其下（与 admin.db 同级）
    this.dataDir = path.join(_paths.pluginRoot, 'data', 'boards')
    this.pagesDir = path.join(this.dataDir, 'pages')
    // 用户自定义静态资源（3D 模型 / 贴图 / 数据文件 / echarts），持久、不受前端打包影响
    this.assetsDir = path.join(this.dataDir, 'assets')
    this.runtimeDir = path.join(this.dataDir, 'runtime')
    this.cfgPath = path.join(this.dataDir, 'boards.json')
    this._cache = null // {mtimeMs, list} 文件 mtime 缓存，菜单每次请求都会读
    this._mtime = 0
  }

  _ensure() {
    fs.mkdirSync(this.pagesDir, {recursive: true})
    fs.mkdirSync(this.assetsDir, {recursive: true})
  }

  /** 读注册表（mtime 缓存，外部直接改文件也能生效） */
  readBoards() {
    try {
      const st = fs.statSync(this.cfgPath)
      if (this._cache && st.mtimeMs === this._mtime) return this._cache
      const raw = JSON.parse(fs.readFileSync(this.cfgPath, 'utf8'))
      const list = Array.isArray(raw) ? raw.map(normalizeBoard).filter((b) => ID_RE.test(b.id)) : []
      this._cache = list
      this._mtime = st.mtimeMs
      return list
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        logger?.warn?.(`[Boards] 读取注册表失败，按空处理：${e?.message || e}`)
      }
      this._cache = []
      this._mtime = 0
      return []
    }
  }

  _writeBoards(list) {
    this._ensure()
    const tmp = this.cfgPath + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, this.cfgPath)
    this._cache = list
    try {
      this._mtime = fs.statSync(this.cfgPath).mtimeMs
    } catch {
      this._mtime = 0
    }
  }

  /** 给菜单注入用的启用项（按 order 排序） */
  enabledBoards() {
    return this.readBoards()
      .filter((b) => b.enabled)
      .sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id))
  }

  /** 列表：注册项 + 页面是否存在 + 体积 */
  list() {
    const items = this.readBoards().map((b) => {
      const p = this._pagePath(b.id)
      let bytes = 0
      try {
        bytes = fs.statSync(p).size
      } catch {}
      return {
        ...b,
        hasPage: bytes > 0,
        bytes,
        locked: DEFAULT_IDS.has(b.id),
        frameSrc: `/api/admin/boards/page/${b.id}`,
      }
    })
    return {
      items: items.sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id)),
      max: MAX_BOARDS,
      groups: [...GROUPS],
    }
  }

  _pagePath(id) {
    if (!ID_RE.test(String(id || ''))) throw new Error('板块 id 非法（只允许小写字母、数字、连字符）')
    return path.join(this.pagesDir, `${id}.html`)
  }

  /** Vue 板块脚本路径（data/boards/vue/<id>.js，与 pages 平级，不受前端部署影响） */
  _vuePath(id) {
    if (!ID_RE.test(String(id || ''))) throw new Error('板块 id 非法')
    return path.join(this.dataDir, 'vue', `${id}.js`)
  }

  /**
   * 取 Vue 板块组件脚本：返回 text/javascript 源码。
   * 只认注册表里 renderMode=vue 且 enabled 的板块，杜绝随便读 data 下的任意 js。
   */
  vueScript(id) {
    const sid = String(id || '').toLowerCase()
    if (!ID_RE.test(sid)) return null
    const board = this.readBoards().find((b) => b.id === sid)
    if (!board || board.renderMode !== 'vue' || !board.enabled) return null
    try {
      const p = this._vuePath(sid)
      const buf = fs.readFileSync(p)
      if (buf.length > MAX_HTML_BYTES) return null
      return {content: buf, type: 'text/javascript; charset=utf-8'}
    } catch {
      return null
    }
  }

  /**
   * 新增 / 更新板块元数据。id 一旦创建不可改（页面文件名绑定 id）。
   * 返回保存后的条目。
   */
  saveBoard(raw, ctx = {}) {
    const b = normalizeBoard(raw, 0)
    if (!ID_RE.test(b.id)) throw new Error('板块 id 非法（只允许小写字母、数字、连字符，首字符为字母或数字）')
    const list = this.readBoards()
    const idx = list.findIndex((x) => x.id === b.id)
    if (idx >= 0) {
      // 改名/换组/开关都允许；locked 项只许改标题外的展示字段？——管理页自身也允许改标题图标，禁止禁用
      const next = {...list[idx], ...b, id: b.id}
      if (DEFAULT_IDS.has(b.id)) next.enabled = true
      list[idx] = next
    } else {
      if (list.length >= MAX_BOARDS) throw new Error(`板块数量已达上限 ${MAX_BOARDS}`)
      list.push(b)
    }
    this._writeBoards(list)
    this._audit('board.save', b.id, {title: b.title, group: b.group, enabled: b.enabled}, ctx)
    return list.find((x) => x.id === b.id)
  }

  /** 删除板块：注册表移除 + 页面备份（不直接删文件，方便回滚） */
  deleteBoard(id, ctx = {}) {
    const sid = String(id || '').toLowerCase()
    if (DEFAULT_IDS.has(sid)) throw new Error('板块管理页不可删除')
    const list = this.readBoards()
    const next = list.filter((b) => b.id !== sid)
    if (next.length === list.length) throw new Error('板块不存在')
    this._writeBoards(next)
    try {
      const p = this._pagePath(sid)
      if (fs.existsSync(p)) {
        const bak = p + '.bak.' + Date.now()
        fs.renameSync(p, bak)
      }
    } catch {}
    this._audit('board.delete', sid, {}, ctx)
    return {id: sid}
  }

  /** 切换启用 */
  toggleBoard(id, enabled, ctx = {}) {
    const sid = String(id || '').toLowerCase()
    if (DEFAULT_IDS.has(sid) && enabled === false) throw new Error('板块管理页不可禁用')
    const list = this.readBoards()
    const idx = list.findIndex((b) => b.id === sid)
    if (idx < 0) throw new Error('板块不存在')
    list[idx].enabled = enabled !== false
    this._writeBoards(list)
    this._audit('board.toggle', sid, {enabled: list[idx].enabled}, ctx)
    return list[idx]
  }

  /** 读取页面 HTML；不存在时返回 null（由 Controller 决定 404 还是返回空壳） */
  readPage(id) {
    const p = this._pagePath(id)
    try {
      return fs.readFileSync(p, 'utf8')
    } catch (e) {
      if (e?.code === 'ENOENT') return null
      throw e
    }
  }

  /** 写入页面 HTML（写前备份旧版本） */
  writePage(id, html, ctx = {}) {
    const sid = String(id || '').toLowerCase()
    const list = this.readBoards()
    if (!list.some((b) => b.id === sid)) throw new Error('板块不存在，请先新增板块')
    const content = String(html ?? '')
    if (Buffer.byteLength(content, 'utf8') > MAX_HTML_BYTES) {
      throw new Error(`页面过大，上限 ${Math.round(MAX_HTML_BYTES / 1024)}KB`)
    }
    const p = this._pagePath(sid)
    this._ensure()
    try {
      if (fs.existsSync(p)) {
        const bak = p + '.bak.' + Date.now()
        fs.copyFileSync(p, bak)
        // 只留最近 5 份备份
        const baks = fs.readdirSync(this.pagesDir)
          .filter((f) => f.startsWith(`${sid}.html.bak.`))
          .sort()
        while (baks.length > 5) {
          try {
            fs.unlinkSync(path.join(this.pagesDir, baks.shift()))
          } catch {}
        }
      }
    } catch {}
    const tmp = p + '.tmp'
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, p)
    this._audit('board.page.write', sid, {bytes: Buffer.byteLength(content, 'utf8')}, ctx)
    return {id: sid, bytes: Buffer.byteLength(content, 'utf8')}
  }

  /** 读取某个历史备份的原文；file 必须严格是 <id>.html.bak.<数字>，杜绝路径逃逸 */
  readPageVersion(id, file) {
    let sid
    try {
      sid = String(id).toLowerCase()
      if (!ID_RE.test(sid)) return null
    } catch {
      return null
    }
    const name = String(file || '')
    const escaped = sid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (!new RegExp(`^${escaped}\\.html\\.bak\\.\\d+$`).test(name)) {
      return null
    }
    try {
      return fs.readFileSync(path.join(this.pagesDir, name), 'utf8')
    } catch {
      return null
    }
  }

  /** 恢复某个页面的上一份备份 */
  restorePage(id, ctx = {}) {
    const p = this._pagePath(id)
    const baks = fs.readdirSync(this.pagesDir)
      .filter((f) => path.basename(p) + '.bak.' === f.slice(0, f.lastIndexOf('.bak.') + 5))
      .sort()
      .reverse()
    if (!baks.length) throw new Error('没有可恢复的历史版本')
    const src = path.join(this.pagesDir, baks[0])
    const html = fs.readFileSync(src, 'utf8')
    fs.writeFileSync(p, html, 'utf8')
    this._audit('board.page.restore', String(id), {from: baks[0]}, ctx)
    return {id, bytes: Buffer.byteLength(html, 'utf8')}
  }

  /** 历史版本列表 */
  pageVersions(id) {
    const sid = String(id || '').toLowerCase()
    const prefix = `${sid}.html.bak.`
    try {
      return fs.readdirSync(this.pagesDir)
        .filter((f) => f.startsWith(prefix))
        .sort()
        .reverse()
        .slice(0, 10)
        .map((f) => ({name: f, size: fs.statSync(path.join(this.pagesDir, f)).size}))
    } catch {
      return []
    }
  }

  /**
 * 内置页面模板（新板块点「初始化模板」时用）
 *
 * 页面里的 three.js 走 /guoba/api/admin/boards/asset/three.module.js（内置资源，离线可用）。
 * asset 路由是公开静态资源（已在 TokenInterceptor exclude），页面里不写任何令牌——
 * 否则 liteToken 重启会变，存进文件必然过期。
 */
  template(kind = 'blank') {
    if (kind === '3d') {
      return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>三维板块</title>
<script src="/guoba/api/admin/boards/asset/board-runtime.js"></script>
<style>
  html,body{margin:0;height:100%;overflow:hidden;background:#0d1117;color:#d7e2f0;font:13px/1.6 system-ui,sans-serif}
  #c{display:block;width:100%;height:100%}
  .hud{position:fixed;left:14px;top:12px;padding:8px 12px;border-radius:10px;background:#ffffff12;border:1px solid #ffffff20;backdrop-filter:blur(8px);pointer-events:none}
  .hud b{color:#8ec7f3}
</style>
</head>
<body>
<div class="hud"><b>三维板块</b> · 拖动旋转 / 滚轮缩放</div>
<canvas id="c"></canvas>
<script type="importmap">
{"imports":{"three":"/guoba/api/admin/boards/asset/three.module.js"}}
</script>
<script type="module">
import * as THREE from 'three'
const cv = document.getElementById('c')
const renderer = new THREE.WebGLRenderer({canvas:cv, antialias:true})
renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
const scene = new THREE.Scene()
scene.background = new THREE.Color('#0d1117')
const cam = new THREE.PerspectiveCamera(50, 1, 0.1, 100)
cam.position.set(3, 2.4, 4)
scene.add(new THREE.AmbientLight(0xffffff, 0.7))
const light = new THREE.DirectionalLight(0x9fd0ff, 1.1); light.position.set(4, 6, 3); scene.add(light)
const grid = new THREE.GridHelper(20, 20, 0x2fc4b0, 0x2a3543); scene.add(grid)
const cube = new THREE.Mesh(new THREE.BoxGeometry(1.2,1.2,1.2), new THREE.MeshStandardMaterial({color:0x4f8fd8, roughness:0.35, metalness:0.2}))
cube.position.y = 0.6; scene.add(cube)
function resize(){const w=cv.clientWidth,h=cv.clientHeight;renderer.setSize(w,h,false);cam.aspect=w/h;cam.updateProjectionMatrix()}
addEventListener('resize', resize); resize()
let dragging=false, px=0, py=0, rx=0, ry=0
cv.addEventListener('pointerdown',e=>{dragging=true;px=e.clientX;py=e.clientY;cv.setPointerCapture(e.pointerId)})
cv.addEventListener('pointerup',()=>dragging=false)
cv.addEventListener('pointermove',e=>{if(!dragging)return;ry+=(e.clientX-px)*0.01;rx+=(e.clientY-py)*0.01;px=e.clientX;py=e.clientY})
cv.addEventListener('wheel',e=>{e.preventDefault();cam.position.multiplyScalar(1+Math.sign(e.deltaY)*0.08)},{passive:false})
(function loop(){requestAnimationFrame(loop);cube.rotation.y=ry;cube.rotation.x=rx;renderer.render(scene,cam)})()
</script>
</body>
</html>`
    }
    if (kind === 'table') {
      return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>数据板块</title>
<script src="/guoba/api/admin/boards/asset/board-runtime.js"></script>
<style>
  html,body{margin:0;padding:20px;background:#f6f8fb;color:#1f2733;font:13px/1.6 system-ui,sans-serif}
  body[data-theme=dark]{background:#0d1117;color:#d7e2f0}
  .card{background:#fff;border:1px solid #e6eaf0;border-radius:12px;padding:16px;max-width:900px;margin:0 auto}
  body[data-theme=dark] .card{background:#161b22;border-color:#2a3543}
  h2{margin:0 0 12px;font-size:15px}
  .kpi{display:flex;gap:12px;flex-wrap:wrap;margin:12px 0}
  .kpi div{background:var(--g-blue-soft,#eaf2fc);border-radius:9px;padding:10px 14px;min-width:110px}
  .kpi b{display:block;font-size:19px;color:var(--g-blue,#4f8fd8)}
  .kpi span{color:#8592a3;font-size:11px}
  .tip{margin-top:12px;color:#8592a3;font-size:12px}
  .live{display:inline-block;width:7px;height:7px;border-radius:50%;background:#2fa36b;margin-left:8px}
</style>
</head>
<body>
<div class="card">
  <h2>数据板块 <span class="live" id="dot"></span></h2>
  <div id="msg">正在读取数据…</div>
  <div class="kpi" id="kpi"></div>
  <p class="tip">BOARD.data 取统一数据源 · BOARD.stream 订阅实时变动 · 全程不用打包</p>
</div>
<script>
async function load(){
  const msg = document.getElementById('msg')
  try {
    // 统一数据代理：source 见 BOARD.data 白名单（stats:live / sign:realtime / sys:info …）
    const d = await BOARD.data('stats:overview', {}, {cacheMs: 5000})
    msg.textContent = '数据已更新：' + new Date().toLocaleTimeString()
    const box = document.getElementById('kpi')
    const obj = (d && typeof d === 'object') ? d : {}
    // 用 DOM API 构建，不拼 innerHTML：数据源的键/值可能含 < >，避免注入板块页面
    box.textContent = ''
    const keys = Object.keys(obj).slice(0, 6)
    if (!keys.length) {
      const d = document.createElement('div')
      const b = document.createElement('b'); b.textContent = 'OK'
      const s = document.createElement('span'); s.textContent = '已连通'
      d.appendChild(b); d.appendChild(s); box.appendChild(d)
    } else {
      for (const k of keys) {
        const d = document.createElement('div')
        const b = document.createElement('b')
        const v = obj[k]
        b.textContent = typeof v === 'number' ? v.toLocaleString() : String(v)
        const s = document.createElement('span'); s.textContent = k
        d.appendChild(b); d.appendChild(s); box.appendChild(d)
      }
    }
  } catch(e){ msg.textContent = '读取失败，请查看 Bot 运行日志' }
}
load()
setInterval(load, 30000)

// 订阅实时事件：任何板块 BOARD.bus.emit('data:changed') 都会触发这里刷新
BOARD.bus.on('data:changed', function(p){ BOARD.log('收到联动消息', p); load() })
BOARD.stream('board.*', function(ev){ BOARD.log('实时事件', ev.topic) })

// 主题跟随由 runtime 自动处理
</script>
</body>
</html>`
    }
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>新板块</title>
<script src="/guoba/api/admin/boards/asset/board-runtime.js"></script>
<style>
  html,body{margin:0;height:100%;display:grid;place-items:center;background:#f6f8fb;color:#1f2733;font:14px/1.7 system-ui,sans-serif}
  body[data-theme=dark]{background:#0d1117;color:#d7e2f0}
  .box{text-align:center} h1{font-size:22px;margin:0 0 8px} p{color:#8592a3;margin:0}
</style>
</head>
<body>
<div class="box"><h1>新板块</h1><p>在「板块管理」里点「编辑页面」写你自己的内容。</p></div>
<script>
// 主题跟随父面板：父页可用 postMessage({type:'guoba-theme',theme:'dark'}) 通知
addEventListener('message', e => { if(e.data?.type==='guoba-theme') document.body.dataset.theme = e.data.theme })
</script>
</body>
</html>`
  }

  /**
   * 内置静态资源（给板块页面用，如 three.js / echarts）。
   * 查找顺序：data/boards/assets/<name>（用户自有资源，可被覆盖）→ server/static/lumi-cockpit/assets/<name>（内置兜底）。
   * 白名单固定几个名字；用户想加自己的资源放 assets 目录即可，页面里用相对路径 ./assets/xxx 引用。
   * 返回 {content, type} 或 null。
   */
  asset(name) {
    const ALLOW = {
      'three.module.js': 'text/javascript; charset=utf-8',
      'echarts.min.js': 'text/javascript; charset=utf-8',
      'board-runtime.js': 'text/javascript; charset=utf-8',
    }
    const key = String(name || '')
    if (!Object.prototype.hasOwnProperty.call(ALLOW, key)) return null
    const candidates = [
      path.join(this.assetsDir, key),
    ]
    // 运行时脚本从 runtime/ 读（唯一真源，避免和 assets 里的副本不同步）
    if (key === 'board-runtime.js') candidates.unshift(path.join(this.runtimeDir, key))
    for (const p of candidates) {
      try {
        return {content: fs.readFileSync(p), type: ALLOW[key]}
      } catch {}
    }
    return null
  }

  /** 列出用户自有静态资源（供管理页展示，避免用户忘了文件放哪） */
  listAssets() {
    this._ensure()
    try {
      return fs.readdirSync(this.assetsDir)
        .filter((f) => !f.startsWith('.'))
        .map((f) => {
          const st = fs.statSync(path.join(this.assetsDir, f))
          return {name: f, bytes: st.size, isDir: st.isDirectory()}
        })
        .sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return []
    }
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
