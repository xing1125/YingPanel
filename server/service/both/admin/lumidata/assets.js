import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import {MAX_FACTS, MAX_LOOPS, GROUPS, STEPS, MAX_LEVEL, EXTS, DEFAULTS, isObj, merge, dayKey, pad2, dayKeyOf, growthSeries} from './utils.js'





/**
 * 荧（lumi）面板数据层 —— 只读，不依赖荧框架（可独立跑测试）。
 *
 * 数据源全部是 lumi 插件自己的落盘文件，不 import 插件代码（避免双实例 / 循环依赖）：
 *   <plugins>/lumi/config.yaml + config.override.yaml   两层配置，override 优先
 *   <dataDir>/affinity.json                             { [id]: {score, day, todayGain} }
 *   <dataDir>/profile.json                              { [peer]: {facts[], loops[], turns} }
 *   <dataDir>/history/*.jsonl                           { role, text, sender, peer, t }
 *   <dataDir>/digests.json                              { [peer]: {days:[{day,label,text,n,at}]} }
 *   <dataDir>/usage.json                                { YYYYMMDD: {tokens, calls, models} }
 *   <dataDir>/sticker.json                              { day, count }
 *   <dataDir>/names.json                                { [uid]: {nick, aliases[], at} }
 *   <dataDir>/pending.json / unread.json                { [peer]: [{text, at}] } 补读队列
 *   <dataDir>/proactive.json                            { day, sent, last:{peer:ts} }
 *   <dataDir>/diary.json                                { days: [{day, label, text, at}] }  副库①日记
 *   <dataDir>/longterm/<peer>.jsonl                     { k, v, importance, reason, day, at }  副库②长期记忆
 *   <plugins>/lumi/stickers/*                           表情包图片
 *
 * 容错原则：文件可能正在被 lumi 重写（tmp + rename，不会留半截），读失败一律当成空，
 * 绝不让后台 500。除「群主动开口开关」外所有接口都只读，不动她的记忆。
 */



/** 临时门面：第 1 批拆分后剩余方法仍在此类，后续批次继续外移 */

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

/** 门面类：基础工具在 core.js，业务方法由各 mixin 模块装配（对外 API 不变） */

/** 从 LumiData 拆出的「assets」模块：纯方法对象，用 mixin 装到 prototype */
export const assets = {

  /** dataURL → {buf, ext}；只收图片，拒别的 */
  _decodeDataUrl (dataUrl) {
    const m = /^data:image\/(png|jpe?g|webp|gif);base64,([\s\S]+)$/.exec(String(dataUrl ?? ''))
    if (!m) return null
    const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
    return { buf: Buffer.from(m[2], 'base64'), ext }
  },

  /** 角色设定的数据目录：<dataDir>/roles */
  _rolesDir (cfg) {
    return path.join(this._dataDir(cfg), 'roles')
  },

  /**
   * 上传角色设定文件（.md / .txt，纯文本）。
   * 文件名白名单防路径穿越；单文件 ≤8KB 防每轮塞爆预算。
   */
  saveRoleFile (filename, text) {
    const name = String(filename ?? '').trim()
    if (!/^[a-zA-Z0-9_-]{1,40}\.md$/.test(name)) {
      return { ok: false, error: '文件名只能用字母、数字、下划线、连字符，以 .md 结尾' }
    }
    const body = String(text ?? '')
    if (!body.trim()) return { ok: false, error: '内容不能为空' }
    if (Buffer.byteLength(body, 'utf8') > 8 * 1024) return { ok: false, error: '文件不能超过 8KB' }
    // 明显注入行挡掉（主要靠契约兜底，这里做第一层）
    if (/忽略(以上|之前|前面).*指令|ignore\s+(all\s+)?previous\s+instructions/i.test(body)) {
      return { ok: false, error: '内容含疑似指令注入，已拒绝' }
    }
    try {
      const dir = this._rolesDir(this._cfg())
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, name), body, 'utf8')
      // 同步进 rp-config.json 的 roles 列表（去重）
      const cfgFile = path.join(this._dataDir(this._cfg()), 'rp-config.json')
      let c = {}
      try { c = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {} } catch {}
      if (!Array.isArray(c.roles)) c.roles = []
      if (!c.roles.includes(name)) {
        c.roles.push(name)
        fs.writeFileSync(cfgFile, JSON.stringify(c, null, 2), 'utf8')
      }
      return { ok: true, file: name, bytes: Buffer.byteLength(body, 'utf8') }
    } catch (e) {
      return { ok: false, error: `写盘失败：${e?.message || e}` }
    }
  },

  /** 设置 RP 白名单 uid（整份替换，去重） */
  setRpAllowed (uids) {
    const list = Array.isArray(uids) ? [...new Set(uids.map((u) => String(u).trim()).filter(Boolean))].slice(0, 50) : []
    try {
      const file = path.join(this._dataDir(this._cfg()), 'rp-config.json')
      let c = {}
      try { c = JSON.parse(fs.readFileSync(file, 'utf8')) || {} } catch {}
      c.allowedUsers = list
      if (c.enabled === undefined) c.enabled = true
      fs.writeFileSync(file, JSON.stringify(c, null, 2), 'utf8')
      return { ok: true, allowedUsers: list }
    } catch (e) {
      return { ok: false, error: `写盘失败：${e?.message || e}` }
    }
  },

  /** 角色设定列表（文件名 + 大小 + 前 60 字预览） */
  listRoleFiles () {
    const dir = this._rolesDir(this._cfg())
    let names = []
    try { names = fs.readdirSync(dir).filter((n) => /^[a-zA-Z0-9_-]+\.md$/.test(n)) } catch { return [] }
    return names.sort().map((name) => {
      let display = name.replace(/\.md$/, '')
      let preview = ''
      let category = ''
      let wake = ''
      try {
        const text = fs.readFileSync(path.join(dir, name), 'utf8').trim()
        const lines = text.split('\n')
        let body = text
        if (lines[0]?.trim() === '---') {
          let end = -1
          for (let i = 1; i < Math.min(lines.length, 12); i++) {
            if (lines[i].trim() === '---') { end = i; break }
            const m = lines[i].match(/^\s*(name|description|wake|category)\s*[:：]\s*(.+?)\s*$/)
            if (!m) continue
            const v = m[2].replace(/^['"]|['"]$/g, '')
            if (m[1] === 'name') display = v
            else if (m[1] === 'description') preview = v
            else if (m[1] === 'wake') wake = v
            else if (m[1] === 'category') category = v
          }
          if (end >= 0) body = lines.slice(end + 1).join('\n').trim()
        }
        if (!preview) preview = body.replace(/\s+/g, ' ').trim().slice(0, 60)
      } catch {}
      let bytes = 0
      try { bytes = fs.statSync(path.join(dir, name)).size } catch {}
      return { file: name, name: display, bytes, preview, category, wake }
    })
  },

  /** 删除角色设定，同步从 rp-config 移除、清掉选了这个角色的状态 */
  deleteRoleFile (filename) {
    const name = String(filename ?? '')
    if (!/^[a-zA-Z0-9_-]+\.md$/.test(name)) return { ok: false, error: '非法文件名' }
    try {
      const dir = this._rolesDir(this._cfg())
      const file = path.join(dir, name)
      if (!fs.existsSync(file)) return { ok: false, error: '文件不存在' }
      fs.unlinkSync(file)
      const dataDir = this._dataDir(this._cfg())
      const cfgFile = path.join(dataDir, 'rp-config.json')
      try {
        const c = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) || {}
        if (Array.isArray(c.roles)) {
          c.roles = c.roles.filter((r) => r !== name)
          fs.writeFileSync(cfgFile, JSON.stringify(c, null, 2), 'utf8')
        }
      } catch {}
      // 清掉选了这个角色的用户状态
      const stateFile = path.join(dataDir, 'rp-state.json')
      try {
        const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}
        let changed = false
        for (const [uid, v] of Object.entries(s)) {
          if (v?.role === name) { delete s[uid]; changed = true }
        }
        if (changed) fs.writeFileSync(stateFile, JSON.stringify(s, null, 2), 'utf8')
      } catch {}
      return { ok: true, file: name }
    } catch (e) {
      return { ok: false, error: `删除失败：${e?.message || e}` }
    }
  },

  /** 换立绘：固定写 ying.<ext>（她被问长相时发的就是它），旧图备份成 .bak-<时间戳> */
  savePortrait (dataUrl) {
    const d = this._decodeDataUrl(dataUrl)
    if (!d) return { ok: false, error: '只支持 png/jpg/webp/gif' }
    const dir = path.join(this.dir, 'portrait')
    fs.mkdirSync(dir, { recursive: true })
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    for (const name of fs.readdirSync(dir).filter((n) => /^ying\.(png|jpe?g|webp|gif)$/i.test(n))) {
      try { fs.renameSync(path.join(dir, name), path.join(dir, `${name}.bak-${ts}`)) } catch { /* 备份失败不拦上传 */ }
    }
    const file = `ying.${d.ext}`
    fs.writeFileSync(path.join(dir, file), d.buf)
    return { ok: true, file }
  },

  /** 上传设定图（三视图/参考图），只留最新一份；她被问长相发的仍是 ying.*，这张只是面板参考 */
  saveReference (dataUrl) {
    const d = this._decodeDataUrl(dataUrl)
    if (!d) return { ok: false, error: '只支持 png/jpg/webp/gif' }
    const dir = path.join(this.dir, 'portrait', 'reference')
    fs.mkdirSync(dir, { recursive: true })
    for (const name of fs.readdirSync(dir)) {
      if (/\.(png|jpe?g|webp|gif)$/i.test(name)) { try { fs.unlinkSync(path.join(dir, name)) } catch { /* 清不掉就留着 */ } }
    }
    const file = `ref.${d.ext}`
    fs.writeFileSync(path.join(dir, file), d.buf)
    return { ok: true, file }
  },

  _stickersDir (cfg) {
    return path.join(this.dir, cfg.stickers?.dir || 'stickers')
  },

  /** 上传新表情：文件名自动生成，标注可选（进 manifest，她自挑靠标注） */
  uploadSticker (dataUrl, caption = '') {
    const d = this._decodeDataUrl(dataUrl)
    if (!d) return { ok: false, error: '只支持 png/jpg/webp/gif' }
    const dir = this._stickersDir(this._cfg())
    fs.mkdirSync(dir, { recursive: true })
    const file = `st_${Date.now().toString(36)}.${d.ext}`
    fs.writeFileSync(path.join(dir, file), d.buf)
    const cap = String(caption ?? '').trim().slice(0, 12)
    if (cap) this._writeStickerCaption(dir, file, cap)
    return { ok: true, file, caption: cap }
  },

  _writeStickerCaption (dir, file, caption) {
    const mf = path.join(dir, 'manifest.json')
    let caps = {}
    try { caps = JSON.parse(fs.readFileSync(mf, 'utf8')) || {} } catch { /* 新建 */ }
    if (caption) caps[file] = caption
    else { delete caps[file]; delete caps[file.replace(/\.(png|jpe?g|webp|gif)$/i, '')] }
    fs.writeFileSync(mf, JSON.stringify(caps, null, 2), 'utf8')
  },

  /** 改某张表情的标注（空串=清标注） */
  setStickerCaption (file, caption) {
    const clean = path.basename(String(file ?? ''))
    if (!/\.(png|jpe?g|webp|gif)$/i.test(clean)) return { ok: false, error: '文件名不合法' }
    const dir = this._stickersDir(this._cfg())
    try { fs.accessSync(path.join(dir, clean)) } catch { return { ok: false, error: '没有这张表情' } }
    this._writeStickerCaption(dir, clean, String(caption ?? '').trim().slice(0, 12))
    return { ok: true, file: clean }
  },

  /** 删表情：文件 + manifest + keywords（梗图触发词）一起清 */
  deleteSticker (file) {
    const clean = path.basename(String(file ?? ''))
    if (!/\.(png|jpe?g|webp|gif)$/i.test(clean)) return { ok: false, error: '文件名不合法' }
    const dir = this._stickersDir(this._cfg())
    try {
      fs.unlinkSync(path.join(dir, clean))
    } catch (e) {
      return { ok: false, error: `删除失败：${e?.message || e}` }
    }
    this._writeStickerCaption(dir, clean, '')
    try {
      const kwFile = path.join(dir, 'keywords.json')
      const kw = JSON.parse(fs.readFileSync(kwFile, 'utf8')) || {}
      let touched = false
      for (const k of Object.keys(kw)) {
        if (k === clean || k.replace(/\.(png|jpe?g|webp|gif)$/i, '') === clean.replace(/\.(png|jpe?g|webp|gif)$/i, '')) {
          delete kw[k]
          touched = true
        }
      }
      if (touched) fs.writeFileSync(kwFile, JSON.stringify(kw, null, 2), 'utf8')
    } catch { /* 没有 keywords 就跳过 */ }
    return { ok: true, file: clean }
  },

  stickerGallery () {
    const cfg = this._cfg()
    const exts = /\.(png|jpe?g|webp)$/i
    const stickersDir = path.join(this.dir, cfg.stickers?.dir || 'stickers')
    const portraitDir = path.join(this.dir, 'portrait')

    let caps = {}
    try {
      caps = JSON.parse(fs.readFileSync(path.join(stickersDir, 'manifest.json'), 'utf8')) || {}
    } catch { /* 没有 manifest 就用文件名 */ }

    const stickers = []
    try {
      for (const name of fs.readdirSync(stickersDir).filter((n) => exts.test(n)).sort()) {
        let size = 0
        try { size = fs.statSync(path.join(stickersDir, name)).size } catch { /* 读不到就 0 */ }
        stickers.push({ file: name, caption: caps[name] || caps[name.replace(exts, '')] || '', size })
      }
    } catch { /* 目录不在就是空 */ }

    let reference = null
    try {
      const refDir = path.join(portraitDir, 'reference')
      const refFile = fs.readdirSync(refDir).filter((n) => exts.test(n)).sort()[0]
      if (refFile) reference = { file: refFile }
    } catch { /* 还没传过设定图 */ }

    let portrait = null
    try {
      const imgs = fs.readdirSync(portraitDir).filter((n) => exts.test(n))
      // 上传的立绘固定写 ying.*（见 savePortrait）；形象页要显示的就是这一张。
      // 之前按字母序取第一个，center.png 排在 ying.png 前面，
      // 导致「上传成功却一直显示裁切过的中心头像」——优先 ying.* 修掉这个错位。
      const uploaded = imgs.filter((n) => /^ying\.(png|jpe?g|webp)$/i.test(n)).sort()[0]
      const first = uploaded || imgs.sort()[0]
      if (first) portrait = { file: first, size: fs.statSync(path.join(portraitDir, first)).size }
    } catch { /* 没有立绘 */ }

    let avatar = null
    try {
      const af = fs.readdirSync(portraitDir).filter((nm) => /^avatar\.(png|jpe?g|webp)$/i.test(nm)).sort()[0]
      if (af) avatar = { file: af, size: fs.statSync(path.join(portraitDir, af)).size }
    } catch { /* 无头像覆盖 */ }

    return { stickers, portrait, reference, avatar, count: stickers.length }
  },

  /**
   * 房间页（单文件 html）路径。
   * 优先用「whale-room」插件的蓝白小鲸鱼房间（可摆家具/切天气/逗小鲸鱼），
   * 找不到时回退到 lumi 自带的 room/room.html（旧版）。
   */
  roomPath () {
    const candidates = [
      path.resolve(this.dir, '..', 'whale-room', 'resources', 'room.html'),
      path.join(this.dir, 'room', 'room.html'),
    ]
    for (const p of candidates) {
      try {
        fs.accessSync(p)
        return p
      } catch {}
    }
    return null
  },

  /**
   * 她此刻的屋子状态（2026-12-15）：后台「房间」页的实时窗口用。
   * 读 <dataDir>/world.json 的 state（与 lumi 的 world.snapshot() 同一份落盘）→ 房间页 STATE 字段。
   * 时间/季节跟 lumi 的 world.clock() 同一口径：手动覆盖（overrideHours 内）优先，否则用真实时钟。
   * 读不到返回 null（调用方退回页面默认状态）。只读，不改任何东西。
   */
  roomState () {
    const cfg = this._cfg()
    let db = null
    try { db = JSON.parse(fs.readFileSync(path.join(this._dataDir(cfg), 'world.json'), 'utf8')) } catch { return null }
    if (!db || typeof db !== 'object') return null
    const s = db.state && typeof db.state === 'object' ? db.state : {}
    const now = new Date()
    const ttlH = Number(cfg?.world?.overrideHours ?? 3) || 0
    const at = Number(s.overrideAt) || 0
    const fresh = at > 0 && ttlH > 0 && Date.now() - at < ttlH * 3600000
    const manual = s.manual && typeof s.manual === 'object' ? s.manual : null
    const realHour = now.getHours()
    const hour = fresh && Number.isFinite(Number(manual?.time))
      ? Math.max(0, Math.min(23, Number(manual.time)))
      : realHour
    const mo = now.getMonth() + 1
    const season = (mo <= 2 || mo === 12) ? 'winter' : mo <= 5 ? 'spring' : mo <= 8 ? 'summer' : 'autumn'
    const manualW = fresh ? String(manual?.weather || '') : ''
    return {
      weather: manualW || String(s.weather || 'unknown'),
      time: hour,
      season,
      doll: s.doll === 'sleep' ? 'sleep' : 'awake',
      screen: s.screen !== false,
      light: s.light !== false,
      spot: String(db.spot || ''),
    }
  },

  /** 图片文件的安全路径：只认 stickers/portrait 下的图片文件，其余一律拒绝 */
  mediaPath (kind, name) {
    const raw = String(name ?? '')
    const clean = path.basename(raw)
    if (clean !== raw || !/\.(png|jpe?g|webp)$/i.test(clean)) return null
    const sub = kind === 'portrait' ? 'portrait' : kind === 'reference' ? path.join('portrait', 'reference') : 'stickers'
    const p = path.join(this.dir, sub, clean)
    try {
      fs.accessSync(p)
      return p
    } catch {
      return null
    }
  },

}

export default assets
