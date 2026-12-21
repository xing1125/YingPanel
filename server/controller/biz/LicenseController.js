import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const __dirname2 = path.dirname(fileURLToPath(import.meta.url))
// 项目根：.../plugins/Guoba-Plugin/server/controller/biz -> 上 5 级
const PROJECT_ROOT = path.resolve(__dirname2, '../../../../..')
const GROUP_YAML = path.join(PROJECT_ROOT, 'config', 'config', 'group.yaml')
const PLUGINS_DIR = path.join(PROJECT_ROOT, 'plugins')

/**
 * 极简读 group.yaml 里某个群的 disable/enable 数组（零依赖，防御式）。
 * group.yaml 形如：
 *   default:
 *     disable: [a, b]
 *   "123456":
 *     disable: [c]
 * 这里只取两段顶层 key，够后台展示用；真正的生效判断仍由框架 cfg.getGroup 做。
 */
function readGroupSwitches (gidRaw) {
  const out = { defaultDisable: [], defaultEnable: [], groupDisable: [], groupEnable: [] }
  try {
    const text = fs.readFileSync(GROUP_YAML, 'utf8')
    const lines = text.split(/\r?\n/)
    let section = '' // 'default' | gid | ''
    let cur = null // 'disable' | 'enable' | null
    for (const raw of lines) {
      const line = raw.split('#')[0].trim()
      if (!line) continue
      const indent = raw.match(/^\s*/)[0].length
      // 顶层 key（缩进 0）才是 section：default / 群号；"123456": 这种带引号的也认
      const mKey = indent === 0 ? line.match(/^["']?([^"':]+)["']?:\s*$/) : null
      if (mKey) {
        section = mKey[1].trim(); cur = null; continue
      }
      const mArr = line.match(/^(disable|enable):\s*(.*)$/)
      if (mArr && section) {
        cur = mArr[1]
        const inline = mArr[2].trim()
        const target = section === 'default'
          ? (cur === 'disable' ? out.defaultDisable : out.defaultEnable)
          : (cur === 'disable' ? out.groupDisable : out.groupEnable)
        if (inline && inline !== 'null' && inline !== '~') {
          // 只有本群段（非 default）才需要解析 inline；default 的多行在下面 - 项处理
          if (section !== 'default') {
            const im = inline.match(/^\[(.*)\]$/)
            if (im) im[1].split(',').forEach((x) => { const v = x.trim().replace(/^["']|["']$/g, ''); if (v) target.push(v) })
          }
        }
        continue
      }
      const mItem = line.match(/^-\s+(.*)$/)
      if (mItem && cur && section) {
        const v = mItem[1].trim().replace(/^["']|["']$/g, '')
        if (!v) continue
        if (section === 'default') (cur === 'disable' ? out.defaultDisable : out.defaultEnable).push(v)
        else if (section === String(gidRaw)) (cur === 'disable' ? out.groupDisable : out.groupEnable).push(v)
      }
    }
  } catch {}
  return out
}

/** 扫描 plugins/ 下已加载的插件名（目录名），用于展示群可用插件 */
function listPluginDirs () {
  try {
    return fs.readdirSync(PLUGINS_DIR, {withFileTypes: true})
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
      .map((d) => d.name)
      .sort()
  } catch { return [] }
}

/**
 * 扫描所有 apps/*.js 里的 name 字段，得到"插件功能"清单（中文名，如"角色面板"）。
 * 这是 group.yaml disable/enable 的 key 来源，缓存 5 分钟。
 */
let _appsCache = { at: 0, list: [] }
function listAppNames () {
  if (Date.now() - _appsCache.at < 5 * 60 * 1000 && _appsCache.list.length) return _appsCache.list
  const out = []
  const seen = new Set()
  const walk = (dir) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== '.git' && !e.name.startsWith('.')) walk(p)
      } else if (/\.js$/.test(e.name) && p.includes('apps')) {
        try {
          const s = fs.readFileSync(p, 'utf8')
          const m = s.match(/name:\s*['"]([^'"]{1,60})['"]/)
          if (m && !seen.has(m[1])) { seen.add(m[1]); out.push(m[1]) }
        } catch {}
      }
    }
  }
  walk(PLUGINS_DIR)
  out.sort()
  _appsCache = { at: Date.now(), list: out }
  return out
}

/**
 * 授权总控接口（商业出租：按群到期 + 激活码 + 白名单）
 *
 * GET  /admin/license/overview          聚合视图（期限/激活码/白名单/统计）
 * GET  /admin/license/groups            群授权列表
 * POST /admin/license/toggle            启停总开关 {enabled, confirm}
 * POST /admin/license/expiry            给群续期/撤销 {groupId, days, confirm}
 * POST /admin/license/policy            改策略 {graceHours, noticeLeadDays, confirm}
 * POST /admin/license/codes/gen         批量生成激活码 {count, days, boundGroup, note, confirm}
 * GET  /admin/license/codes             激活码列表 (?filter)
 * POST /admin/license/codes/void        作废激活码 {code, confirm}
 * POST /admin/license/allow             白名单增删 {list:'users'|'groups', value, on, confirm}
 *
 * 所有写操作：confirm + 限流 + 审计。license 模块本身也写一份 jsonl 审计。
 * license.js 从 lumi 插件直接 import（同一 Node 进程内，无跨进程问题）。
 */
import * as license from '../../../../lumi/core/license.js'

export default class LicenseController extends ApiController {

  dbService = autowired('dbService')
  configService = autowired('configServiceImpl')

  _hits = new Map()

  constructor(yingApp) {
    super('/admin/license', yingApp)
  }

  registerRouters() {
    this.get('/overview', this.overview)
    this.get('/groups', this.groups)
    this.get('/groups/all', this.groupsAll)
    this.post('/toggle', this.toggle)
    this.post('/expiry', this.expiry)
    this.post('/clear', this.clear)
    this.post('/unlimited', this.unlimited)
    this.post('/policy', this.policy)
    this.post('/codes/gen', this.genCodes)
    this.get('/codes', this.codes)
    this.post('/codes/void', this.voidCode)
    this.post('/allow', this.allow)
    this.get('/modules/meta', this.modulesMeta)
    this.get('/modules/:gid', this.modulesGet)
    this.post('/modules/save', this.modulesSave)
    this.get('/group/:gid', this.groupDetail)
    this.get('/plugins/:gid', this.pluginsGet)
    this.post('/plugins/save', this.pluginsSave)
    this.post('/codes/issue', this.codesIssue)
    this.post('/group-default', this.groupDefault)
  }

  _rateLimit(req, times = 15) {
    const key = String(req.ip || req.socket?.remoteAddress || 'unknown')
    const now = Date.now()
    const list = (this._hits.get(key) || []).filter((t) => now - t < 60_000)
    if (list.length >= times) return false
    list.push(now)
    this._hits.set(key, list)
    return true
  }

  _audit(req, action, detail) {
    try {
      this.dbService?.writeAudit?.({
        actor: req?.user?.username || 'unknown',
        ip: req?.ip || '',
        action,
        target: 'license',
        detail,
      })
    } catch {}
  }

  _confirm(req, body) {
    return !!(body?.confirm === true || body?.confirm === 'true' || req?.query?.confirm === 'true')
  }

  async overview() {
    try { return Result.ok(license.getOverview()) }
    catch (e) { return Result.error(`读取授权状态失败：${e?.message ?? e}`) }
  }

  async groups() {
    try { return Result.ok(license.listGroups()) }
    catch (e) { return Result.error(`读取群列表失败：${e?.message ?? e}`) }
  }

  /**
   * 全量群列表：Bot 当前所在的所有群 + 授权状态合并。
   * 未设期限的群 = 未授权（方案 B：默认放行，不受限），照样列出，可直接设置。
   */
  async groupsAll() {
    try {
      // Bot 群列表：兼容 Map / Promise / 数组，异常降级为空
      let src = globalThis.Bot?.getGroupMap?.() || globalThis.Bot?.getGroupList?.()
      if (src && typeof src.then === 'function') {
        try { src = await src } catch { src = null }
      }
      const live = new Map()
      if (src && typeof src[Symbol.iterator] === 'function') {
        for (const entry of src) {
          const item = Array.isArray(entry) && entry.length >= 2 ? entry[1] : entry
          if (item && typeof item === 'object') {
            const gid = String(item.group_id ?? item.gid ?? '').replace(/@chatroom$/, '')
            if (gid) live.set(gid, String(item.group_name ?? item.name ?? ''))
          }
        }
      }

      // 总开关开启时，把还没纳管的真实群按默认期限自动建档（后台一打开就覆盖）
      license.adoptGroups([...live.keys()], 'admin-ui')

      // license 已纳管的群
      const licensed = new Map()
      for (const g of license.listGroups()) licensed.set(String(g.groupId), g)

      // 合并：所有真实群 + 已设期限但已退群的（仍显示，标记 not-in-group）
      const out = []
      const ids = new Set([...live.keys(), ...licensed.keys()])
      for (const gid of ids) {
        const s = licensed.get(gid)
        out.push({
          groupId: gid,
          groupName: live.get(gid) || s?.groupName || '',
          inGroup: live.has(gid),
          status: s?.status || 'unset',
          expiresAt: s?.expiresAt || 0,
          daysLeft: s?.daysLeft || 0,
          note: s?.note || '',
          locked: s ? license.isLocked(gid) : false,
        })
      }
      out.sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0) || a.groupId.localeCompare(b.groupId))
      return Result.ok({ total: out.length, inGroup: live.size, groups: out })
    } catch (e) {
      return Result.error(`读取全量群列表失败：${e?.message ?? e}`)
    }
  }

  async toggle(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const on = body.enabled === true || body.enabled === 'true'
    const r = license.setEnabled(on, req?.user?.username || '')
    this._audit(req, 'license.toggle', {enabled: on})
    return Result.ok({enabled: r})
  }

  async expiry(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const groupId = String(body.groupId || '').trim()
    if (!groupId) return Result.error('缺少 groupId')
    const days = Number(body.days) || 0
    const r = license.setExpiry(groupId, days, req?.user?.username || '')
    this._audit(req, 'license.expiry', {groupId, days})
    return Result.ok(r)
  }

  async clear(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const groupId = String(body.groupId || '').trim()
    if (!groupId) return Result.error('缺少 groupId')
    const r = license.clearExpiry(groupId, req?.user?.username || '')
    this._audit(req, 'license.clear', {groupId})
    return Result.ok(r)
  }

  /** 切换某群无限期/限期模式 {groupId, unlimited, confirm} */
  async unlimited(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const groupId = String(body.groupId || '').replace(/@chatroom$/, '').trim()
    if (!groupId) return Result.error('缺少 groupId')
    const on = body.unlimited === true || body.unlimited === 'true'
    const r = license.setUnlimited(groupId, on, req?.user?.username || '')
    this._audit(req, 'license.unlimited', {groupId, on})
    return Result.ok(r)
  }

  async policy(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const r = license.setPolicy({
      graceHours: body.graceHours,
      noticeLeadDays: body.noticeLeadDays,
      defaultDays: body.defaultDays, // 新群默认期限：前端策略区有输入框，必须透传，否则改了不生效
    }, req?.user?.username || '')
    this._audit(req, 'license.policy', r)
    return Result.ok(r)
  }

  async genCodes(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req, 6)) return Result.error('操作太频繁，稍后再试')
    // days=0 或 unlimited=true = 无限码，不能被 || 30 吞掉
    const boundGroup = String(body.boundGroup || '').trim()
    if (!boundGroup) return Result.error('激活码必须绑定群，通用码已停用') // 每群码不一样，禁止通用码
    const unlimited = body.unlimited === true || body.unlimited === 'true' || Number(body.days) === 0
    const r = license.genCodes({
      count: Number(body.count) || 1,
      days: unlimited ? 0 : Number(body.days) || 30,
      unlimited,
      boundGroup,
      note: body.note || '',
      actor: req?.user?.username || '',
    })
    this._audit(req, 'license.codes.gen', {count: r.length, days: r[0]?.days, unlimited})
    return Result.ok(r)
  }

  async codes(req) {
    try { return Result.ok(license.listCodes(req?.query?.filter || '')) }
    catch (e) { return Result.error(`读取激活码失败：${e?.message ?? e}`) }
  }

  async voidCode(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const r = license.voidCode(body.code, req?.user?.username || '')
    if (!r.ok) return Result.error(r.msg)
    this._audit(req, 'license.codes.void', {code: body.code})
    return Result.ok(r)
  }

  /** 设置某群独立默认期限 {groupId, days, confirm}；days=0 清除覆盖回到全局 */
  async groupDefault(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const groupId = String(body.groupId || '').replace(/@chatroom$/, '').trim()
    if (!groupId) return Result.error('缺少 groupId')
    const r = license.setGroupDefaultDays(groupId, body.days, req?.user?.username || '')
    if (!r.ok) return Result.error(r.msg)
    this._audit(req, 'license.groupDefault', { groupId, days: r.defaultDays, reapplied: r.reapplied })
    return Result.ok(r)
  }

  async allow(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const list = body.list === 'groups' ? 'groups' : 'users'
    const value = String(body.value || '').trim()
    if (!value) return Result.error('缺少 value')
    const on = body.on === true || body.on === 'true'
    const actor = req?.user?.username || ''
    if (list === 'groups') {
      license[on ? 'addAllowGroup' : 'removeAllowGroup'](value, actor)
    } else {
      license[on ? 'addAllowUser' : 'removeAllowUser'](value, actor)
    }
    this._audit(req, 'license.allow', {list, value, on})
    return Result.ok(license.getOverview().allowUsers)
  }

  /** 模块清单（16 个 + ai 总开关） */
  async modulesMeta() {
    return Result.ok(license.MODULES)
  }

  /** 读某群模块开关 + group.yaml 插件开关 */
  async modulesGet(req) {
    try {
      const gid = String(req.params?.gid || '').trim()
      if (!gid) return Result.error('缺少群号')
      const mods = license.getModules(gid)
      const sw = readGroupSwitches(gid)
      return Result.ok({
        groupId: gid,
        modules: mods,
        pluginSwitches: {
          defaultDisable: sw.defaultDisable,
          defaultEnable: sw.defaultEnable,
          groupDisable: sw.groupDisable,
          groupEnable: sw.groupEnable,
        },
      })
    } catch (e) {
      return Result.error(`读取模块开关失败：${e?.message ?? e}`)
    }
  }

  /** 写某群模块开关（confirm + 限流 + 审计） */
  async modulesSave(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req)) return Result.error('操作太频繁，稍后再试')
    const gid = String(body.groupId || '').trim()
    if (!gid) return Result.error('缺少群号')
    const patches = body.modules && typeof body.modules === 'object' ? body.modules : {}
    const r = license.setModules(gid, patches, req?.user?.username || '')
    this._audit(req, 'license.modules.save', {groupId: gid, patches})
    return Result.ok(r)
  }

  /** 弹窗聚合：到期/续期/激活码/模块开关/插件状态/群内活跃插件 */
  /**
   * 读某群的逐插件开关：全量 app 名 + 该群 disable/enable 状态。
   * 三态：inherit(跟全局) / off(本群禁用) / on(本群白名单启用)
   */
  async pluginsGet(req) {
    try {
      const gid = String(req.params?.gid || '').replace(/@chatroom$/, '').trim()
      if (!gid) return Result.error('缺少群号')
      const all = listAppNames()
      const sw = readGroupSwitches(gid)
      const disabled = new Set(sw.groupDisable)
      const enabled = new Set(sw.groupEnable)
      // 也算上 default 的 disable，用来标"全局已禁用"
      const defaultDisabled = new Set(sw.defaultDisable)
      const plugins = all.map((name) => ({
        name,
        state: disabled.has(name) ? 'off' : enabled.has(name) ? 'on' : 'inherit',
        globalDisabled: defaultDisabled.has(name),
      }))
      return Result.ok({ groupId: gid, total: plugins.length, plugins })
    } catch (e) {
      return Result.error(`读取插件开关失败：${e?.message ?? e}`)
    }
  }

  /**
   * 写某群的插件开关。通过 configService 读写 system.group（框架自带备份+热更新），
   * 不手拼 YAML，避免破坏结构。patches: { [appName]: 'on'|'off'|'inherit' }
   */
  async pluginsSave(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req, 8)) return Result.error('操作太频繁，稍后再试')
    const gid = String(body.groupId || '').replace(/@chatroom$/, '').trim()
    if (!gid) return Result.error('缺少群号')
    const patches = body.patches && typeof body.patches === 'object' ? body.patches : {}
    try {
      const cfg = await this.configService.getConfigData('system.group')
      if (!cfg || typeof cfg !== 'object') return Result.error('群配置读取失败')
      // 群号 key：configService get 阶段给纯数字 key 加 INTEGER__ 前缀（见 YamlReader.CONFIG_INTEGER_KEY）
      const keyCandidates = ['INTEGER__' + gid, gid]
      // 也兼容 "bot:群号" 形式的 key
      for (const k of Object.keys(cfg)) {
        if (k.endsWith(':' + gid) || k === gid) keyCandidates.push(k)
      }
      let gkey = keyCandidates.find((k) => Object.prototype.hasOwnProperty.call(cfg, k) && cfg[k] && typeof cfg[k] === 'object')
      if (!gkey) {
        // 群没配过：新建。用 INTEGER__ 前缀（与框架读侧一致），纯数字群号必须带前缀
        gkey = /^\d+$/.test(gid) ? 'INTEGER__' + gid : gid
        cfg[gkey] = {}
      }
      const g = cfg[gkey]
      let disable = Array.isArray(g.disable) ? [...g.disable] : []
      let enable = Array.isArray(g.enable) ? [...g.enable] : []
      for (const [name, state] of Object.entries(patches)) {
        disable = disable.filter((x) => x !== name)
        enable = enable.filter((x) => x !== name)
        if (state === 'off') disable.push(name)
        else if (state === 'on') enable.push(name)
        // inherit: 两边都删（回到跟随全局）
      }
      g.disable = disable
      g.enable = enable
      cfg[gkey] = g
      await this.configService.setConfigData('system.group', cfg)
      this._audit(req, 'license.plugins.save', { groupId: gid, patches })
      return Result.ok({ groupId: gid, groupKey: gkey, applied: Object.keys(patches).length })
    } catch (e) {
      return Result.error(`保存插件开关失败：${e?.message ?? e}`)
    }
  }

  /** 后台直接发码（主人）：强制绑定群，带签发人 */
  async codesIssue(req) {
    const body = req.body || {}
    if (!this._confirm(req, body)) return Result.error('请确认操作')
    if (!this._rateLimit(req, 8)) return Result.error('操作太频繁，稍后再试')
    const gid = String(body.groupId || '').replace(/@chatroom$/, '').trim()
    if (!gid) return Result.error('缺少群号')
    const count = Math.max(1, Math.min(100, Number(body.count) || 1))
    const unlimited = body.unlimited === true || body.unlimited === 'true' || Number(body.days) === 0
    const days = unlimited ? 0 : Math.max(1, Math.min(3650, Number(body.days) || 30))
    try {
      const made = license.genCodes({ count, days, unlimited, boundGroup: gid, issuedBy: req?.user?.username || 'admin', note: String(body.note || '').slice(0, 80) })
      this._audit(req, 'license.codes.issue', { groupId: gid, count, days, unlimited })
      return Result.ok(made)
    } catch (e) { return Result.error(`发码失败：${e?.message ?? e}`) }
  }

  async groupDetail(req) {
    try {
      const gid = String(req.params?.gid || '').replace(/@chatroom$/, '').trim()
      if (!gid) return Result.error('缺少群号')
      const status = license.groupStatus(gid)
      const mods = license.getModules(gid)
      const sw = readGroupSwitches(gid)
      const codesAll = license.listCodes()
      const inScope = (c) => !c.boundGroup || String(c.boundGroup).replace(/@chatroom$/, '') === gid
      const codes = {
        unused: codesAll.filter((c) => c.status === 'unused' && inScope(c)).length,
        used: codesAll.filter((c) => c.status === 'used' && String(c.usedBy || '').replace(/@chatroom$/, '') === gid).length,
        total: codesAll.length,
        // 本群相关码明细（绑定本群 或 已用于本群），供弹窗显示使用状态
        list: codesAll.filter((c) => inScope(c) || String(c.usedBy || '').replace(/@chatroom$/, '') === gid)
          .map((c) => ({
            code: c.code,
            days: c.days,
            unlimited: c.unlimited === true,
            status: c.status,
            boundGroup: c.boundGroup || '',
            usedBy: c.usedBy || '',
            usedAt: c.usedAt || 0,
            issuedBy: c.issuedBy || '',
          })),
      }
      // 群名
      let groupName = ''
      try {
        const src = globalThis.Bot?.getGroupMap?.() || globalThis.Bot?.getGroupList?.()
        const map = src && typeof src.then === 'function' ? await src : src
        if (map && typeof map[Symbol.iterator] === 'function') {
          for (const entry of map) {
            const item = Array.isArray(entry) && entry.length >= 2 ? entry[1] : entry
            if (item && String(item.group_id ?? '').replace(/@chatroom$/, '') === gid) {
              groupName = String(item.group_name ?? item.name ?? ''); break
            }
          }
        }
      } catch {}
      return Result.ok({
        groupId: gid,
        groupName,
        status,
        modules: mods,
        codes,
        pluginSwitches: {
          defaultDisable: sw.defaultDisable,
          defaultEnable: sw.defaultEnable,
          groupDisable: sw.groupDisable,
          groupEnable: sw.groupEnable,
        },
        allPlugins: listPluginDirs(),
      })
    } catch (e) {
      return Result.error(`读取群详情失败：${e?.message ?? e}`)
    }
  }
}
