/**
 * cron 表达式解析与触发点计算（纯函数，无依赖无副作用）。
 * 从 CronService.js 顶部抽出，便于独立测试；CronService 继续 re-export 对外 4 个函数。
 */

const NEXT_LIMIT_DAYS = 60
const MAX_CATCHUP_RUNS = 5

const FIELD_RULES = [
  [0, 59], // 分
  [0, 23], // 时
  [1, 31], // 日
  [1, 12], // 月
  [0, 6], // 周（0 = 周日）
]

const ALIAS = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 1',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
}

const WEEK = ['日', '一', '二', '三', '四', '五', '六']

const pad = (n) => String(n).padStart(2, '0')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 本地时间到「分钟」的字符串，用来做同分钟去重（数据库存的是 UTC ISO，必须转回本地再比） */
function localMinute(d = new Date()) {
  const t = d instanceof Date ? d : new Date(d)
  if (Number.isNaN(t.getTime())) return ''
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`
}

function parseField(part, idx) {
  const [min, max] = FIELD_RULES[idx]
  if (!/^[\d*,\-/]+$/.test(part)) throw new Error(`第 ${idx + 1} 段只能是数字、* 、- 、/ 、,`)
  const set = new Set()
  for (const seg of part.split(',')) {
    if (!seg) throw new Error(`第 ${idx + 1} 段有空项`)
    const [range, stepRaw] = seg.split('/')
    const step = stepRaw === undefined ? 1 : Number(stepRaw)
    if (!Number.isInteger(step) || step < 1) throw new Error(`第 ${idx + 1} 段的步长不合法：${seg}`)
    let a
    let b
    if (range === '*') {
      a = min
      b = max
    } else if (range.includes('-')) {
      const [x, y] = range.split('-')
      a = Number(x)
      b = Number(y)
    } else {
      a = Number(range)
      b = Number(range)
    }
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
      throw new Error(`第 ${idx + 1} 段超出范围（${min}-${max}）：${seg}`)
    }
    for (let v = a; v <= b; v += step) set.add(v)
  }
  if (!set.size) throw new Error(`第 ${idx + 1} 段没有有效值`)
  return set
}

/** 解析表达式，返回逐字段集合 + 是否通配 */
export function parseCron(expr) {
  const raw = String(expr ?? '').trim()
  if (!raw) throw new Error('cron 不能为空')
  const text = ALIAS[raw.toLowerCase()] || raw
  const parts = text.split(/\s+/)
  if (parts.length !== 5) throw new Error('cron 需要 5 段：分 时 日 月 周，例如 0 8 * * *')
  return {
    text,
    source: raw,
    sets: parts.map((p, i) => parseField(p, i)),
    star: parts.map((p) => p === '*'),
  }
}

/** 判断某个时刻是否命中 */
export function matchCron(parsed, d = new Date()) {
  const [mi, ho, dom, mo, dow] = parsed.sets
  if (!mi.has(d.getMinutes()) || !ho.has(d.getHours()) || !mo.has(d.getMonth() + 1)) return false
  const domOk = dom.has(d.getDate())
  const dowOk = dow.has(d.getDay())
  // 日 / 周都不通配时按标准 cron 取并集，否则只认被限制的那个
  if (parsed.star[2] && parsed.star[4]) return true
  if (parsed.star[2]) return dowOk
  if (parsed.star[4]) return domOk
  return domOk || dowOk
}

/** 从 now 之后找下一次命中（分钟粒度） */
export function nextRun(parsed, from = new Date(), limitDays = NEXT_LIMIT_DAYS) {
  const d = new Date(from.getTime())
  d.setSeconds(0, 0)
  d.setMinutes(d.getMinutes() + 1)
  const max = limitDays * 24 * 60
  for (let i = 0; i < max; i++) {
    if (matchCron(parsed, d)) return new Date(d.getTime())
    d.setMinutes(d.getMinutes() + 1)
  }
  return null
}

/** 枚举 (start, end] 内所有命中分钟（最多 cap 个，用于漏跑补偿） */
function* fireGenerator(parsed, start, end) {
  const d = new Date(start.getTime())
  d.setSeconds(0, 0)
  while (d <= end) {
    if (d > start && matchCron(parsed, d)) yield new Date(d.getTime())
    d.setMinutes(d.getMinutes() + 1)
  }
}

function collectFires(parsed, start, end, cap = MAX_CATCHUP_RUNS) {
  const out = []
  for (const f of fireGenerator(parsed, start, end)) {
    out.push(f)
    if (out.length >= cap) break
  }
  return out
}

/** 人类可读的 cron 说明，前端直接用 */
export function describeCron(expr) {
  try {
    const p = parseCron(expr)
    const [mi, ho, dom, mo, dow] = p.sets
    const fmt = (set, unit) => {
      const arr = [...set].sort((a, b) => a - b)
      if (arr.length <= 4) return arr.join('、') + unit
      return `${arr.slice(0, 3).join('、')}…共 ${arr.length} 个${unit}`
    }
    const parts = []
    if (p.star[0] && p.star[1]) {
      parts.push('每分钟')
    } else if (p.star[0]) {
      parts.push(`每小时的第 ${fmt(mi, ' 分')}`)
    } else if (p.star[1]) {
      parts.push(`每小时 ${fmt(mi, ' 分')}`)
    } else {
      parts.push(`${fmt(ho, ' 点')} ${fmt(mi, ' 分')}`)
    }
    if (!p.star[2]) parts.push(`每月 ${fmt(dom, ' 号')}`)
    if (!p.star[3]) parts.push(`${fmt(mo, ' 月')}`)
    if (!p.star[4]) parts.push(`周${[...dow].sort((a, b) => a - b).map((d) => WEEK[d]).join('、')}`)
    return parts.join(' · ')
  } catch {
    return ''
  }
}

// collectFires / localMinute 供 CronService 内部使用
export {collectFires, localMinute}

