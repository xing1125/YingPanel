/**
 * 构建备份清理的纯逻辑（不依赖 YingPanel 框架 / 全局 logger，方便离线探针直测）
 *
 * 只做三件事：扫目录 → 判断哪些跨天 → 删。
 * 判定规则：
 *   · 目录名必须匹配 `static.bak[-.]` / `dist.old[-.]` 前缀
 *   · 目录名里必须能抠出 YYYYMMDD，抠不出的一律跳过（宁可留错，不可删错）
 *   · 日期早于今天的删，今天及以后保留
 */
import fs from 'node:fs'
import path from 'node:path'

/** 备份目录名前缀 */
export const BACKUP_RE = /^(?:static\.bak|dist\.old)[-.]/

/** 目录名里的日期 */
export const DATE_RE = /(20\d{6})/

/** 本地时区的 YYYYMMDD */
export function ymd(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
}

/** 递归算目录大小（失败返回 0，不抛） */
export function dirSize(dir) {
  let total = 0
  let items
  try {
    items = fs.readdirSync(dir, {withFileTypes: true})
  } catch {
    return 0
  }
  for (const it of items) {
    const full = path.join(dir, it.name)
    if (it.isDirectory()) {
      total += dirSize(full)
    } else {
      try {
        total += fs.statSync(full).size
      } catch { /* 被占用等，忽略 */ }
    }
  }
  return total
}

/**
 * 扫描：返回 {drop, keep, unknown}，不做任何删除
 * @param {Array<{dir:string, prefix?:RegExp}>} roots
 * @param {string} today YYYYMMDD
 */
export function scanBackups(roots, today) {
  const drop = []
  const keep = []
  const unknown = []
  for (const {dir, prefix = BACKUP_RE} of roots) {
    let items
    try {
      items = fs.readdirSync(dir, {withFileTypes: true})
    } catch {
      continue // 目录不存在，正常跳过
    }
    for (const it of items) {
      if (!it.isDirectory() || !prefix.test(it.name)) continue
      const full = path.join(dir, it.name)
      const m = it.name.match(DATE_RE)
      if (!m) {
        unknown.push(full)
        continue
      }
      const rec = {full, name: it.name, date: m[1], size: dirSize(full)}
      if (m[1] < today) drop.push(rec)
      else keep.push(rec)
    }
  }
  const byName = (a, b) => (a.name < b.name ? -1 : 1)
  drop.sort(byName)
  keep.sort(byName)
  return {drop, keep, unknown}
}

/**
 * 执行清理：删掉跨天的，返回明细
 * @param {Array<{dir:string, prefix?:RegExp}>} roots
 * @param {string} today YYYYMMDD
 * @param {(msg:string)=>void} [onError] 单个删除失败时的回调
 */
export function pruneCrossDay(roots, today, onError) {
  const {drop, keep, unknown} = scanBackups(roots, today)
  const deleted = []
  let freed = 0
  for (const rec of drop) {
    try {
      fs.rmSync(rec.full, {recursive: true, force: true})
      deleted.push(rec.name)
      freed += rec.size
    } catch (e) {
      onError?.(`删不掉 ${rec.name}：${e.message}`)
    }
  }
  return {deleted, freed, kept: keep.map((x) => x.name), unknown}
}
