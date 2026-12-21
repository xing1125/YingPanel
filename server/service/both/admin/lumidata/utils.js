/**
 * 荧（lumi）面板数据层共享的模块级常量与纯函数。
 * 从原 LumiData.js 顶部抽出，供 lumidata/ 下各模块共用，避免 7 份重复定义。
 * 等价性由 _dev/compare-lumidata.mjs 保证（21 只读方法零差异）。
 */

export const MAX_FACTS = 12
export const MAX_LOOPS = 10
export const GROUPS = ['陌路', '认识', '熟络', '亲近', '依恋', '羁绊']
export const STEPS = ['Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ', 'Ⅴ', 'Ⅵ']
export const MAX_LEVEL = 36
export const EXTS = /\.(png|jpe?g|webp|gif)$/i

/** 和 core/config.js 的 DEFAULTS 对齐的只读子集（面板展示用，不参与运行） */
export const DEFAULTS = {
  dataDir: '',
  enabled: true,
  owner: '',
  name: '荧',
  gate: {users: [], groups: [], groupWake: 'mention', wakeProbability: 0.05},
  reply: {delivery: 'auto', maxChars: 1200},
  memory: {historyLimit: 12},
  budget: {enabled: true, dailyTokens: 200000, shortAt: 0.8, stopAt: 0.98},
  llm: {baseUrl: '', apiKey: '', apiKeyEnv: 'DEEPSEEK_API_KEY', model: '', fallback: true, temperature: 0.8, maxTokens: 700},
  stickers: {enabled: true, dir: 'stickers', chance: 0.15, dailyMax: 30},
}

export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

export function merge(base, over) {
  if (over === undefined) return base
  if (!isObj(base) || !isObj(over)) return over
  const out = {...base}
  for (const [k, v] of Object.entries(over)) out[k] = k in base ? merge(base[k], v) : v
  return out
}

export function dayKey(now = Date.now()) {
  const d = new Date(now)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
}

export const pad2 = (n) => String(n).padStart(2, '0')
export const dayKeyOf = (ms) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 累计事实数：按"首次出现"的日期累加，超过 30 天就按周合并，别画成一条糊 */
export function growthSeries (points) {
  const byDay = new Map()
  for (const p of points) {
    const k = dayKeyOf(p.born)
    byDay.set(k, (byDay.get(k) || 0) + 1)
  }
  const days = [...byDay.keys()].sort()
  if (!days.length) return []

  // 补齐中间没有新增的日子，曲线才连续
  const first = new Date(`${days[0]}T00:00:00`)
  const last = new Date(`${days[days.length - 1]}T00:00:00`)
  const seq = []
  for (let d = new Date(first); d <= last; d.setDate(d.getDate() + 1)) {
    const k = dayKeyOf(d.getTime())
    seq.push({ day: k, added: byDay.get(k) || 0 })
  }

  const step = seq.length > 30 ? 7 : 1
  const out = []
  let total = 0
  for (let i = 0; i < seq.length; i += step) {
    let added = 0
    for (let j = i; j < Math.min(i + step, seq.length); j++) added += seq[j].added
    total += added
    out.push({ day: seq[i].day, added, total, ts: new Date(`${seq[i].day}T00:00:00`).getTime() })
  }
  // 最后一次如果是半截周期，也把累计数对齐到真实总数
  const realTotal = points.length
  if (out.length && out[out.length - 1].total !== realTotal) {
    out[out.length - 1].total = realTotal
  }
  return out
}

