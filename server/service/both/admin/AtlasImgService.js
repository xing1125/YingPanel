import fs from 'node:fs'
import path from 'node:path'
import {autowired, Service} from '#ying.framework'
import {_paths} from '#ying.platform'

/**
 * Atlas 攻略图库服务（只读）
 *
 * 只挂荷花图鉴（Lotus-Plugin resources/guide-cards 成品卡：角色 / 武器 / 圣遗物），
 * 版式统一（青瓷 · Ying Atlas），全权接管原 xiaoyao-cvs-plugin/wuqi_tujian。
 * 原先挂载的 Genshin-Atlas / star-rail-atlas / zzz-atlas / resource/override
 * 旧图库因版式混杂已下架，配置以注释保留在 gamesMapOriginal，需要时恢复。
 *
 * 只读不写：图片二进制走 /admin/atlas-img/img 直发，
 * rel 相对 plugins 根目录、限定在上述目录内（realpath 防逃逸）。
 */

const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'])
const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
}

/** 不当作图库分类的目录名（索引 / 别名数据 / 规则） */
const SKIP_DIRS = new Set([
  'index', 'othername', 'rule', 'rule_default',
  'upload', 'se', '.git', '__pycache__',
])

/** 分类目录 → 中文标签（未命中的直接用目录名） */
const CAT_LABEL = {
  // Genshin-Atlas
  'artifact': '圣遗物',
  'card': '七圣召唤',
  'effect': '效果表',
  'enemy': '敌人',
  'food': '料理',
  'form': '表格图',
  'material': '材料表',
  'material for role': '角色培养素材',
  'specialty': '特产',
  'up': '卡池UP',
  'weapon': '武器',
  // star-rail-atlas
  'role': '角色',
  'guide for role': '角色攻略',
  'lightcone': '光锥',
  'relic': '遗器',
  // zzz-atlas
  'Bangboo': '邦布',
  'Drive Disc': '驱动盘',
  '角色': '角色',
  '角色攻略': '角色攻略',
  '音擎': '音擎',
  // resource/override
  'artifact覆盖': '圣遗物覆盖',
  'weapon覆盖': '武器覆盖',
}

export class AtlasImgService extends Service {

  dbService = autowired('dbService')

  constructor(app) {
    super(app)
    // _paths.pluginRoot = .../plugins/Guoba-Plugin → plugins 根（Atlas 与 xiaoyao 同级）
    this.pluginsRoot = path.resolve(_paths.pluginRoot, '..')
    this.atlasRoot = path.join(this.pluginsRoot, 'Atlas')
    // 只保留荷花图鉴：青瓷统一版式成品卡（角色 121 / 武器 243 / 圣遗物 65）
    this.gamesMap = {
      lotus: {
        key: 'lotus', label: '荷花图鉴',
        base: path.join(this.pluginsRoot, 'Lotus-Plugin', 'resources', 'guide-cards'),
        cats: [
          {name: 'character', label: '角色', dir: 'character'},
          {name: 'weapon', label: '武器', dir: 'weapon'},
          {name: 'artifact', label: '圣遗物', dir: 'artifact'},
        ],
      },
    }
    // 旧图库分组（版式混杂，已下架；需要时移回 gamesMap）
    this.gamesMapOriginal = {
      gs: {
        key: 'gs', label: '原神',
        base: path.join(this.atlasRoot, 'Genshin-Atlas'),
        cats: null, // null = 自动发现顶层分类目录
      },
      sr: {
        key: 'sr', label: '星铁',
        base: path.join(this.atlasRoot, 'star-rail-atlas'),
        cats: null,
      },
      zzz: {
        key: 'zzz', label: '绝区零',
        base: path.join(this.atlasRoot, 'zzz-atlas'),
        cats: null,
      },
      local: {
        key: 'local', label: '本地覆盖',
        base: path.join(this.atlasRoot, 'resource', 'override'),
        cats: [
          {name: 'artifact', label: '圣遗物覆盖'},
          {name: 'weapon', label: '武器覆盖'},
        ],
      },
    }
    // catalog 缓存（5 分钟）——2000+ 张图递归计数不便宜
    this._cache = null
    this._cacheAt = 0
    this.CACHE_TTL = 5 * 60 * 1000
  }

  _game(key) {
    const g = this.gamesMap[String(key || '')]
    if (!g) {
      throw new Error('未知的图库，只允许 lotus（荷花图鉴）')
    }
    return g
  }

  /** 是否图片文件 */
  _isImg(f) {
    return IMG_EXT.has(path.extname(f).toLowerCase())
  }

  /** 递归统计目录内图片数（限深 4 层），顺便返回首个样例文件 */
  _scanDeep(dir, depth = 0) {
    let count = 0
    let sample = null
    if (depth > 4) return {count, sample}
    let entries = []
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true})
    } catch {
      return {count, sample}
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
        const sub = this._scanDeep(full, depth + 1)
        count += sub.count
        if (!sample && sub.sample) sample = sub.sample
      } else if (e.isFile() && this._isImg(e.name)) {
        if (!sample) sample = e.name
        count += 1
      }
    }
    return {count, sample}
  }

  /** 某游戏的分类清单（顶层目录里有图才算分类） */
  _categories(g) {
    let raw
    if (g.cats) {
      // 手动指定（resource/override、wuqi_tujian）：用 dir 字段映射实际子目录
      raw = g.cats.map((c) => ({...c, dir: c.dir || c.name}))
    } else {
      raw = []
      let entries = []
      try {
        entries = fs.readdirSync(g.base, {withFileTypes: true})
      } catch {
        return []
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
        raw.push({
          name: e.name,
          label: CAT_LABEL[e.name] || e.name,
          dir: e.name,
        })
      }
    }
    const out = []
    for (const c of raw) {
      const {count} = this._scanDeep(path.join(g.base, c.dir))
      if (count > 0) {
        out.push({...c, count})
      }
    }
    out.sort((a, b) => b.count - a.count)
    return out
  }

  /** 总目录：全部游戏的分类 + 统计（带缓存） */
  catalog() {
    const now = Date.now()
    if (this._cache && now - this._cacheAt < this.CACHE_TTL) {
      return this._cache
    }
    const games = []
    let totalImgs = 0
    for (const g of Object.values(this.gamesMap)) {
      const exists = fs.existsSync(g.base)
      const cats = exists ? this._categories(g) : []
      const imgs = cats.reduce((s, c) => s + c.count, 0)
      totalImgs += imgs
      games.push({
        key: g.key,
        label: g.label,
        dir: path.relative(this.pluginsRoot, g.base).replace(/\\/g, '/'),
        exists,
        cats,
        imgs,
      })
    }
    const data = {games, stats: {totalImgs, games: games.length}}
    this._cache = data
    this._cacheAt = now
    return data
  }

  /** 某分类的图片清单（rel 相对 plugins 根，posix 分隔，供 /img 预览） */
  list(gameKey, catName) {
    const g = this._game(gameKey)
    const cat = String(catName || '').trim()
    if (!cat || cat.includes('/') || cat.includes('\\') || /[\\/:*?"<>|]/.test(cat)) {
      throw new Error('分类名不合法')
    }
    // 分类必须在 catalog 里登记过（防任意目录探测）
    const known = this._categories(g).find((c) => c.name === cat)
    if (!known) {
      throw new Error('分类不存在')
    }
    const dir = path.join(g.base, known.dir)
    const out = []
    const walk = (d, sub, depth = 0) => {
      if (depth > 4) return
      let entries = []
      try {
        entries = fs.readdirSync(d, {withFileTypes: true})
      } catch {
        return
      }
      for (const e of entries) {
        const full = path.join(d, e.name)
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
          walk(full, sub ? `${sub}/${e.name}` : e.name, depth + 1)
        } else if (e.isFile() && this._isImg(e.name)) {
          let st = null
          try {
            st = fs.statSync(full)
          } catch {}
          const rel = path.relative(this.pluginsRoot, full).replace(/\\/g, '/')
          out.push({
            name: e.name,
            sub: sub || '',
            rel,
            size: st?.size ?? 0,
            mtime: st ? new Date(st.mtimeMs).toISOString() : null,
            ext: path.extname(e.name).toLowerCase(),
          })
        }
      }
    }
    walk(dir, '')
    out.sort((a, b) => (a.sub.localeCompare(b.sub, 'zh-Hans-CN')) || a.name.localeCompare(b.name, 'zh-Hans-CN'))
    return {game: g.key, label: g.label, cat: known.name, catLabel: known.label, list: out}
  }

  /** 读取图片二进制（rel 相对 plugins 根，限定在上述图库目录内） */
  readImage(rel) {
    // 允许列表接口带上的 ?v=版本号，读取时忽略
    const relNorm = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\?.*$/, '')
    if (!relNorm || relNorm.split('/').some((s) => !s || s === '.' || s === '..')) {
      throw new Error('路径不合法')
    }
    const target = path.join(this.pluginsRoot, relNorm)
    const realTarget = fs.existsSync(target) ? fs.realpathSync(target) : target
    const inAllow = Object.values(this.gamesMap).some((g) => {
      if (!fs.existsSync(g.base)) return false
      const realBase = fs.realpathSync(g.base)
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
