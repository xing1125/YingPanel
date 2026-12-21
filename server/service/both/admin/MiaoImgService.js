import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {autowired, Service} from '#ying.framework'
import {_paths} from '#ying.platform'

/**
 * 喵喵面板图 / 角色图库管理服务
 *
 * ⚠️ 概念对齐（与 miao-plugin 源码一致，别再乱拆）：
 *
 *   miao 只有两条链路：
 *   1. 面板图   resources/profile/normal-character/<角色>/   → 只喂 `#角色面板`，不参与随机图
 *   2. 随机插画池 CharImg.getCardImg()                         → `#角色图片` / `#角色写真` / `#角色照片`
 *                                                              四个词同一条正则、同一个池，随机抽一张
 *
 *   插画池由 3 个落盘位置 + 2 份图包合并而成（此处称为「槽位 slot」）：
 *     root   character-img/<角色>/                  ← 插画根层
 *            + miao-res-plus/character-img/<角色>/  ← 扩展图包（与原层同权合并）
 *     upload character-img/<角色>/upload/           ← `#上传xx图片` 落点（miao 只认这一处）
 *     se     character-img/<角色>/se/
 *            + miao-res-plus/character-img/<角色>/se/
 *
 *   三个槽位聊天时混合抽取，"立绘/写真/小清新"只是落盘位置的区别，不是三套独立图库。
 *
 * 写入约定：
 *   - 只往 main（character-img / profile）写；miao-res-plus 是 git 图包，按只读处理
 *   - 文件名 = 内容 md5 去重；删除移入 temp/guoba-trash 回收站；全部写操作写审计
 */

const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** 角色图库的整体说明（前端直接展示，避免文案再各处硬编码） */
const GALLERY_NOTE = '根层 / 上传 / 私藏 三个位置在聊天时混合抽取，#角色图片 与 #角色写真 是同一个池'

export class MiaoImgService extends Service {

  dbService = autowired('dbService')

  constructor(app) {
    super(app)
    // _paths.pluginRoot = .../app/plugins/Guoba-Plugin → 同级 miao-plugin
    this.miaoRes = path.resolve(_paths.pluginRoot, '..', 'miao-plugin', 'resources')
    const R = this.miaoRes
    const local = path.join(R, 'character-img')
    const plus = path.join(R, 'miao-res-plus', 'character-img')

    /**
     * 槽位定义。sources 顺序 = 合并顺序，第一个 writable 的源是写入目标。
     * @type {Record<string,{label:string,note:string,exts:Set<string>,tag:string,sources:Array<{key:string,label:string,root:string,sub:string,writable:boolean}>}>}
     */
    this.slots = {
      profile: {
        label: '面板图',
        tag: 'panel',
        note: '只喂 #角色面板 的卡片背景，跟随机图无关',
        exts: IMG_EXT,
        sources: [
          {key: 'main', label: '官方', root: path.join(R, 'profile', 'normal-character'), sub: '', writable: true},
        ],
      },
      root: {
        label: '插画·根层',
        tag: 'pool',
        note: '插画池主库，与扩展图包合并后同权抽取',
        exts: IMG_EXT,
        sources: [
          {key: 'main', label: '本地', root: local, sub: '', writable: true},
          {key: 'plus', label: '扩展包', root: plus, sub: '', writable: false},
        ],
      },
      upload: {
        label: '我上传的',
        tag: 'pool',
        note: '#上传角色图片 的落点，miao 只在这里读上传图',
        exts: IMG_EXT,
        sources: [
          {key: 'main', label: '本地', root: local, sub: 'upload', writable: true},
        ],
      },
      se: {
        label: '私藏',
        tag: 'pool',
        note: '受 miao charPicSe 开关控制，关闭时不进池',
        exts: IMG_EXT,
        sources: [
          {key: 'main', label: '本地', root: local, sub: 'se', writable: true},
          {key: 'plus', label: '扩展包', root: plus, sub: 'se', writable: false},
        ],
      },
    }
    this.gallerySlots = ['root', 'upload', 'se']
    this.trashDir = path.resolve(_paths.pluginRoot, '..', '..', 'temp', 'guoba-trash')
    // miao 官方角色表缓存（进程内，meta 文件不会热更）
    this._metaCache = null
    // 目录计数缓存：{ key: {at, value} }，写操作后整体失效
    this._countCache = new Map()
    // 文件内容 md5 缓存（key = 路径|mtime）
    this._md5Cache = new Map()
  }

  /* ============================== 基础工具 ============================== */

  _slot(kind) {
    const key = String(kind || '').trim()
    const s = this.slots[key]
    if (!s) {
      throw new Error(`未知的图库类型 ${key || '(空)'}，只允许 ${Object.keys(this.slots).join(' / ')}`)
    }
    return {key, ...s}
  }

  /** 角色目录名校验（单段、合法字符） */
  _checkName(name) {
    const n = String(name || '').trim()
    if (!n || n === '.' || n === '..' || /[\\/:*?"<>|]/.test(n) || n.length > 60) {
      throw new Error(`角色名不合法：${name}`)
    }
    return n
  }

  /** 某个源下某角色的绝对目录 */
  _srcDir(src, name) {
    const base = path.join(src.root, name)
    return src.sub ? path.join(base, src.sub) : base
  }

  /** 绝对路径 → 相对 miaoRes 的 posix 路径（前端预览 / 定位用） */
  _resRel(abs) {
    return path.relative(this.miaoRes, abs).replace(/\\/g, '/')
  }

  /** 从槽位取源列表；不传 srcKey 则按定义顺序 */
  _sources(slot, srcKey) {
    if (!srcKey) {
      return slot.sources
    }
    const hit = slot.sources.find((s) => s.key === srcKey)
    if (!hit) {
      throw new Error(`未知的图包来源 ${srcKey}`)
    }
    return [hit]
  }

  /** 写入目标源（第一个 writable） */
  _writeSrc(slot) {
    const hit = slot.sources.find((s) => s.writable)
    if (!hit) {
      throw new Error(`${slot.label} 没有可写目录`)
    }
    return hit
  }

  /** 扫描目录内图片（不含子目录，与 miao 读取口径一致） */
  _imgsIn(dir, exts = null) {
    const out = []
    let entries = []
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true})
    } catch {
      return out
    }
    for (const e of entries) {
      if (!e.isFile()) {
        continue
      }
      const ext = path.extname(e.name).toLowerCase()
      if (!MIME[ext] || (exts && !exts.has(ext))) {
        continue
      }
      let st = null
      try {
        st = fs.statSync(path.join(dir, e.name))
      } catch {}
      out.push({
        name: e.name,
        size: st?.size ?? 0,
        mtime: st ? new Date(st.mtimeMs).toISOString() : null,
        ext,
      })
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
  }

  /** 判断两个文件是不是同一张图（先比大小，再比 md5；结果按路径+mtime 缓存） */
  _sameFile(a, b) {
    try {
      const sa = fs.statSync(a)
      const sb = fs.statSync(b)
      if (sa.size !== sb.size) {
        return false
      }
      const hash = (p, st) => {
        const key = `${p}|${st.mtimeMs}`
        const hit = this._md5Cache.get(key)
        if (hit) return hit
        const v = crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex')
        if (this._md5Cache.size > 4000) this._md5Cache.clear()
        this._md5Cache.set(key, v)
        return v
      }
      return hash(a, sa) === hash(b, sb)
    } catch {
      return false
    }
  }

  /** 槽位下某角色的合并图片列表（跨源合并，同名同内容的另一份标 dup） */
  _scan(slot, name) {
    const byName = new Map()
    const sources = []
    for (const src of slot.sources) {
      const dir = this._srcDir(src, name)
      const exists = fs.existsSync(dir)
      let n = 0
      if (exists) {
        for (const it of this._imgsIn(dir, slot.exts)) {
          n += 1
          const abs = path.join(dir, it.name)
          const rel = this._resRel(abs)
          const prev = byName.get(it.name)
          if (prev) {
            // 同名文件在另一个图包里也有一份：内容相同才算重复（会让抽中概率翻倍）
            if (!prev.dup && this._sameFile(prev._abs, abs)) {
              prev.dup = true
              prev.dupSrc = src.key
            }
            continue
          }
          byName.set(it.name, {...it, rel, src: src.key, srcLabel: src.label, ro: !src.writable, dup: false, _abs: abs})
        }
      }
      sources.push({key: src.key, label: src.label, writable: src.writable, exists, count: n, rel: this._resRel(dir)})
    }
    const list = [...byName.values()].map(({_abs, ...rest}) => rest)
    return {list: list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN')), sources}
  }

  /** 统计某槽位所有角色的图片数（缓存 30s，写操作时清空） */
  _counts(slot) {
    const hit = this._countCache.get(slot.key)
    if (hit && Date.now() - hit.at < 30_000) {
      return hit.value
    }
    /** @type {Map<string,{count:number,dup:number}>} */
    const map = new Map()
    for (const src of slot.sources) {
      let dirs = []
      try {
        dirs = fs.readdirSync(src.root, {withFileTypes: true}).filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      } catch {
        continue
      }
      for (const d of dirs) {
        const dir = this._srcDir(src, d.name)
        if (!fs.existsSync(dir)) {
          continue
        }
        const names = this._imgsIn(dir, slot.exts).map((i) => i.name)
        if (!names.length) {
          continue
        }
        const cur = map.get(d.name) || {count: 0, dup: 0, seen: new Map()}
        // default 是 miao 的兜底占位目录，两处各留一份是有意为之，不算重复
        const isFallback = d.name === 'default'
        for (const n of names) {
          const abs = path.join(dir, n)
          if (cur.seen.has(n)) {
            if (!isFallback && this._sameFile(cur.seen.get(n), abs)) {
              cur.dup += 1
            }
          } else {
            cur.seen.set(n, abs)
            cur.count += 1
          }
        }
        map.set(d.name, cur)
      }
    }
    const value = new Map()
    for (const [k, v] of map) {
      value.set(k, {count: v.count, dup: v.dup})
    }
    this._countCache.set(slot.key, {at: Date.now(), value})
    return value
  }

  _invalidate() {
    this._countCache.clear()
  }

  /** 该角色在整个插画池里的总张数（根层 + 上传 + 私藏） */
  _poolCount(name) {
    let n = 0
    for (const key of this.gallerySlots) {
      const c = this._counts(this._slot(key)).get(name)
      if (c) {
        n += c.count
      }
    }
    return n
  }

  /* ============================== 角色总表 ============================== */

  /**
   * 官方角色表（miao 的 meta）：原神 127 + 星铁 108，含星级与属性。
   * 属性原神是英文（cryo）、星铁是中文（冰），这里统一成中文。
   */
  _catalogMeta() {
    if (this._metaCache) return this._metaCache
    const map = new Map()
    const elemCn = {
      cryo: '冰', pyro: '火', hydro: '水', dendro: '草', electro: '雷',
      anemo: '风', geo: '岩', quantum: '量子', imaginary: '虚无',
      ice: '冰', fire: '火', wind: '风', physical: '物理', blast: '爆破',
      虚数: '虚无', multi: '多属性',
    }
    for (const [game, dir, label] of [
      ['gs', 'meta-gs', '原神'],
      ['sr', 'meta-sr', '星铁'],
    ]) {
      try {
        const file = path.join(this.miaoRes, dir, 'character', 'data.json')
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
        const list = Array.isArray(raw) ? raw : Object.values(raw)
        for (const c of list) {
          const name = String(c?.name || '').trim()
          if (!name) continue
          const e = String(c?.elem || '').trim()
          map.set(name, {
            name,
            game,
            gameLabel: label,
            star: Number(c?.star) || 0,
            elem: elemCn[e] || e,
          })
        }
      } catch {
        /* miao 没装或结构变了：这一段游戏就没有角色表 */
      }
    }
    this._metaCache = map
    return map
  }

  /**
   * 角色总表 = 官方角色（没图也列出来）+ 磁盘上的自定义目录。
   * count  = 当前槽位的张数
   * pool   = 该角色整个插画池的张数（仅 gallery 槽位有意义）
   */
  catalog(kind) {
    const slot = this._slot(kind)
    const counts = this._counts(slot)
    const meta = this._catalogMeta()
    const isGallery = this.gallerySlots.includes(slot.key)

    const list = []
    const seen = new Set()
    for (const [name, c] of counts) {
      const m = meta.get(name)
      list.push({
        name,
        count: c.count,
        dup: c.dup,
        pool: isGallery ? this._poolCount(name) : c.count,
        game: m?.game || '',
        gameLabel: m?.gameLabel || '',
        star: m?.star || 0,
        elem: m?.elem || '',
        custom: !m,
      })
      seen.add(name)
    }
    for (const m of meta.values()) {
      if (seen.has(m.name)) continue
      list.push({...m, count: 0, dup: 0, pool: 0, custom: false})
    }
    const order = (c) => (c.game === 'gs' ? 0 : c.game === 'sr' ? 1 : 2)
    list.sort((a, b) => {
      const g = order(a) - order(b)
      if (g !== 0) return g
      if (b.star !== a.star) return b.star - a.star
      return a.name.localeCompare(b.name, 'zh-Hans-CN')
    })

    const slotStats = {}
    for (const key of Object.keys(this.slots)) {
      let chars = 0
      let files = 0
      for (const c of this._counts(this._slot(key)).values()) {
        if (c.count > 0) {
          chars += 1
          files += c.count
        }
      }
      slotStats[key] = {chars, files}
    }

    return {
      kind: slot.key,
      label: slot.label,
      note: slot.note,
      galleryNote: GALLERY_NOTE,
      sources: slot.sources.map((s) => ({key: s.key, label: s.label, writable: s.writable, rel: this._resRel(s.root)})),
      list,
      stats: {
        gs: list.filter((c) => c.game === 'gs').length,
        sr: list.filter((c) => c.game === 'sr').length,
        custom: list.filter((c) => c.custom).length,
        total: list.length,
        withImages: list.filter((c) => c.count > 0).length,
        dupFiles: list.reduce((n, c) => n + (c.dup || 0), 0),
        slots: slotStats,
      },
    }
  }

  /** 有图的角色清单（保留旧接口，前端已改用 catalog） */
  characters(kind) {
    const data = this.catalog(kind)
    return {
      kind: data.kind,
      label: data.label,
      list: data.list.filter((c) => c.count > 0).map((c) => ({name: c.name, count: c.count})),
    }
  }

  /** 某角色图片列表（rel 相对 miaoRes，前端预览/删除用；dupTrim 标记重复副本） */
  list(kind, name) {
    const slot = this._slot(kind)
    const n = this._checkName(name)
    const {list, sources} = this._scan(slot, n)
    return {
      kind: slot.key,
      label: slot.label,
      note: slot.note,
      name: n,
      sources,
      pool: this.gallerySlots.includes(slot.key) ? this._poolCount(n) : list.length,
      list,
    }
  }

  /* ============================== 写操作 ============================== */

  /** 保存上传的图片（md5 命名去重，落到槽位可写源） */
  async save(kind, name, buffer, originalname = '', ctx = {}) {
    const slot = this._slot(kind)
    const src = this._writeSrc(slot)
    const n = this._checkName(name)
    const dir = this._srcDir(src, n)
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new Error('图片内容为空')
    }
    if (buffer.length > MAX_UPLOAD_BYTES) {
      throw new Error(`图片超过 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB，拒绝保存`)
    }
    const ext = path.extname(String(originalname || '')).toLowerCase()
    if (!slot.exts.has(ext)) {
      throw new Error(`不支持的图片格式 ${ext || '(无扩展名)'}，${slot.label}支持：${[...slot.exts].join(' ')}`)
    }
    fs.mkdirSync(dir, {recursive: true})
    const md5 = crypto.createHash('md5').update(buffer).digest('hex')
    const fileName = `${md5}${ext}`
    const target = path.join(dir, fileName)
    const existed = fs.existsSync(target)
    if (!existed) {
      fs.writeFileSync(target, buffer)
    }
    this._invalidate()
    this.dbService.writeAudit({
      ...ctx,
      action: 'miaoImg.upload',
      target: `miao/${slot.key}/${this._resRel(dir)}/${fileName}`,
      detail: {bytes: buffer.length, existed},
    })
    return {
      kind: slot.key,
      name: n,
      file: fileName,
      rel: this._resRel(target),
      existed,
      bytes: buffer.length,
    }
  }

  /**
   * 定位一张图片：优先按 rel 精确命中，否则用 file + src 在槽位内查找
   * @returns {{slot:object, src:object, dir:string, file:string, abs:string}}
   */
  _locate(kind, name, file, srcKey) {
    const slot = this._slot(kind)
    const n = this._checkName(name)
    const base = path.basename(String(file || ''))
    if (!base || base.includes('/') || base.includes('\\')) {
      throw new Error('文件名不合法')
    }
    const cands = []
    for (const src of this._sources(slot, srcKey)) {
      const dir = this._srcDir(src, n)
      const abs = path.join(dir, base)
      if (fs.existsSync(abs)) {
        cands.push({src, dir, abs})
      }
    }
    if (!cands.length) {
      throw new Error('图片不存在')
    }
    if (cands.length > 1 && !srcKey) {
      throw new Error('该图片在多个图包中同名存在，请指定来源 src')
    }
    const hit = cands[0]
    if (!hit.src.writable) {
      throw new Error(`${hit.src.label}是只读图包（git 分发），不能在这里改；请改「本地」那一份`)
    }
    return {slot, name: n, src: hit.src, dir: hit.dir, file: base, abs: hit.abs}
  }

  /** 删除（移入回收站，可手工找回） */
  async remove(kind, name, file, srcKey, ctx = {}) {
    const hit = this._locate(kind, name, file, srcKey)
    fs.mkdirSync(this.trashDir, {recursive: true})
    const trashName = `${Date.now()}_${hit.file}`
    fs.renameSync(hit.abs, path.join(this.trashDir, trashName))
    this._invalidate()
    this.dbService.writeAudit({
      ...ctx,
      action: 'miaoImg.delete',
      target: `miao/${hit.slot.key}/${this._resRel(hit.abs)}`,
      detail: {trash: `temp/guoba-trash/${trashName}`},
    })
    return {kind: hit.slot.key, name: hit.name, file: hit.file, trash: `temp/guoba-trash/${trashName}`}
  }

  /** 真正创建角色目录（幂等）——先建好文件夹，可往里手动复制/上传图片 */
  async mkdir(kind, name, ctx = {}) {
    const slot = this._slot(kind)
    const src = this._writeSrc(slot)
    const n = this._checkName(name)
    const dir = this._srcDir(src, n)
    const existed = fs.existsSync(dir)
    if (!existed) {
      fs.mkdirSync(dir, {recursive: true})
    }
    this._invalidate()
    this.dbService.writeAudit({
      ...ctx,
      action: 'miaoImg.mkdir',
      target: `miao/${slot.key}/${this._resRel(dir)}`,
      detail: {existed},
    })
    return {kind: slot.key, name: n, existed, dir: this._resRel(dir)}
  }

  /** 重命名图片（可改扩展名，白名单 + magic number 校验） */
  async rename(kind, name, from, to, srcKey, ctx = {}) {
    const hit = this._locate(kind, name, from, srcKey)
    const dst = String(to || '').trim()
    if (!dst || dst.includes('/') || dst.includes('\\') || /[\\/:*?"<>|]/.test(dst) || dst.length > 100) {
      throw new Error('新文件名不合法')
    }
    const extTo = path.extname(dst).toLowerCase()
    if (!extTo) {
      throw new Error(`新名字要带扩展名，${hit.slot.label}支持：${[...hit.slot.exts].join(' ')}`)
    }
    if (!hit.slot.exts.has(extTo) || !MIME[extTo]) {
      throw new Error(`不支持的扩展名 ${extTo}，${hit.slot.label}支持：${[...hit.slot.exts].join(' ')}`)
    }
    const dstPath = path.join(hit.dir, dst)
    if (fs.existsSync(dstPath)) {
      throw new Error(`目标文件已存在：${dst}`)
    }
    // 改扩展名时校验内容 magic number，防止把非图片改成图片后缀
    if (extTo !== path.extname(hit.file).toLowerCase()) {
      const head = fs.readFileSync(hit.abs).subarray(0, 12)
      if (!this._sniffMime(head, extTo)) {
        throw new Error(`文件内容不是 ${extTo.slice(1)} 格式，拒绝改后缀`)
      }
    }
    fs.renameSync(hit.abs, dstPath)
    this._invalidate()
    this.dbService.writeAudit({
      ...ctx,
      action: 'miaoImg.rename',
      target: `miao/${hit.slot.key}/${this._resRel(hit.abs)}`,
      detail: {to: dst},
    })
    return {kind: hit.slot.key, name: hit.name, from: hit.file, to: dst, rel: this._resRel(dstPath)}
  }

  /** 图片 magic number 快速嗅探（png/jpg/webp/gif） */
  _sniffMime(head, ext) {
    if (ext === '.png') {
      return head.length >= 8 && head[0] === 0x89 && head.toString('ascii', 1, 4) === 'PNG'
    }
    if (ext === '.jpg' || ext === '.jpeg') {
      return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff
    }
    if (ext === '.gif') {
      return head.length >= 6 && head.toString('ascii', 0, 3) === 'GIF'
    }
    if (ext === '.webp') {
      return head.length >= 12 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP'
    }
    return false
  }

  /**
   * 重命名角色目录：角色名是全库共用的，一次改名会让所有图包/槽位下的同名目录一起动
   * @returns {{from:string,to:string,moved:number}}
   */
  async renameDir(kind, from, to, ctx = {}) {
    const slot = this._slot(kind)
    const f = this._checkName(from)
    const t = this._checkName(to)
    if (f === t) {
      throw new Error('新名字与原名相同')
    }
    const roots = new Set(slot.sources.map((s) => s.root))
    let moved = 0
    for (const root of roots) {
      const src = path.join(root, f)
      const dst = path.join(root, t)
      if (!fs.existsSync(src)) {
        continue
      }
      if (fs.existsSync(dst)) {
        throw new Error(`目标目录已存在：${t}`)
      }
      fs.renameSync(src, dst)
      moved += 1
    }
    if (!moved) {
      throw new Error('角色目录不存在')
    }
    this._invalidate()
    this.dbService.writeAudit({
      ...ctx,
      action: 'miaoImg.renameDir',
      target: `miao/${slot.key}/${f}`,
      detail: {to: t, moved},
    })
    return {kind: slot.key, from: f, to: t, moved}
  }

  /** 读取图片二进制（供浏览器预览）；只允许各图库根目录内 */
  readImage(rel) {
    const relNorm = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (!relNorm || relNorm.split('/').some((s) => !s || s === '.' || s === '..')) {
      throw new Error('路径不合法')
    }
    const target = path.join(this.miaoRes, relNorm)
    if (!fs.existsSync(target)) {
      throw new Error('图片不存在')
    }
    const allowedRoots = new Set()
    for (const key of Object.keys(this.slots)) {
      for (const src of this.slots[key].sources) {
        allowedRoots.add(src.root)
      }
    }
    const realTarget = fs.realpathSync(target)
    const inAllow = [...allowedRoots].some((base) => {
      if (!fs.existsSync(base)) {
        return false
      }
      const realBase = fs.realpathSync(base)
      return realTarget === realBase || realTarget.startsWith(realBase + path.sep)
    })
    if (!inAllow) {
      throw new Error('路径越界，拒绝访问')
    }
    const ext = path.extname(realTarget).toLowerCase()
    if (!MIME[ext]) {
      throw new Error('不是图片文件')
    }
    return {mime: MIME[ext], buffer: fs.readFileSync(realTarget)}
  }
}
