import {Service, autowired} from '#ying.framework'
import {_paths} from '#ying.platform'
import {YingSupportMap} from '#ying.platform'
import path from 'node:path'
import fs from 'node:fs'

/**
 * 插件快照统一通道（《荧底层建议》P2-9）
 *
 * 问题：插件想给后台喂数据，各长各的一套——荧是直读
 * `/guoba/lumi-cockpit/assets/lumi_data.json`（插件自己生成的静态文件）。
 * 插件再多几个，前端就要多几套 fetch + 缓存 + 容错。
 *
 * 约定：
 *   · 插件把快照写到 `data/<插件名>/snapshot.json`（UTF-8 JSON，≤2MB）；
 *   · 文件里带 `"at": "<ISO 时间>"`（可选，缺省用文件 mtime）、`"ttl": 秒`（可选，默认 600）；
 *   · 后台统一暴露 `GET /admin/snapshot/<插件名>`，返回 {snapshot, meta}，
 *     meta 里带 ageSec / fresh，前端据此显示「数据采集于 / 已过期」，不用自己算；
 *   · 插件在 supportGuoba() 里写 `snapshot: true` 即被列为「提供方」（也可不写，
 *     文件存在就算，方便先跑起来再补声明）。
 *
 * 安全：
 *   · 插件名白名单正则（字母开头，字母数字_-），且 resolve 后必须仍在 data 目录内——
 *     双保险挡路径穿越；
 *   · 大小上限 2MB，超限拒读。
 */

const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/
const FRESH_MS = 10 * 60 * 1000
const MAX_BYTES = 2 * 1024 * 1024

export class PluginSnapshotService extends Service {

  dbService = autowired('dbService')

  constructor(app) {
    super(app)
    this._dataDir = _paths.data
  }

  _fileOf(name) {
    const dir = path.join(this._dataDir, name)
    const file = path.resolve(dir, 'snapshot.json')
    // 双保险：resolve 之后必须还在 data 目录里
    if (!file.startsWith(path.resolve(this._dataDir) + path.sep)) return null
    return file
  }

  /** 谁在提供快照：supportGuoba 声明了 snapshot 的插件 ∪ data 目录里已有 snapshot.json 的插件 */
  providers() {
    const map = new Map()
    try {
      YingSupportMap.forEach((value, name) => {
        if (!NAME_RE.test(name)) return
        if (value?.snapshot === true || value?.pluginInfo?.snapshot === true) {
          map.set(name, {name, declared: true, hasFile: fs.existsSync(this._fileOf(name) || '')})
        }
      })
    } catch {}
    try {
      for (const e of fs.readdirSync(this._dataDir, {withFileTypes: true})) {
        if (!e.isDirectory() || !NAME_RE.test(e.name) || map.has(e.name)) continue
        if (fs.existsSync(path.join(this._dataDir, e.name, 'snapshot.json'))) {
          map.set(e.name, {name: e.name, declared: false, hasFile: true})
        }
      }
    } catch {}
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * 读一份快照。
   * @returns {{ok:true, snapshot:object, meta:object}|{ok:false, error:string}}
   */
  get(name) {
    if (!NAME_RE.test(name)) return {ok: false, error: 'bad_name'}
    const file = this._fileOf(name)
    if (!file) return {ok: false, error: 'bad_name'}
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      return {ok: false, error: 'no_snapshot'}
    }
    if (stat.size > MAX_BYTES) return {ok: false, error: 'too_large'}
    let json
    try {
      json = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return {ok: false, error: 'bad_json'}
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return {ok: false, error: 'bad_json'}
    }
    const at = typeof json.at === 'string' && !Number.isNaN(Date.parse(json.at)) ? json.at : stat.mtime.toISOString()
    const ttlSec = Number.isFinite(json.ttl) ? Number(json.ttl) : Math.round(FRESH_MS / 1000)
    const ageSec = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000))
    // 快照本体不带 at/ttl 元字段，避免污染消费方
    const {at: _a, ttl: _t, ...snapshot} = json
    return {
      ok: true,
      snapshot,
      meta: {plugin: name, at, ageSec, ttlSec, fresh: ageSec <= ttlSec, size: stat.size},
    }
  }
}

export default PluginSnapshotService
