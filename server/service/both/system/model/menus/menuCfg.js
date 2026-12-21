/**
 * 菜单调度配置（板块管理页 / 原导航管理页读写）
 *
 * 存 Redis：Yz:Guoba:admin:menuCfg → JSON
 *   {
 *     hidden: string[],               // 被屏蔽的菜单 key（meta.perm，无 perm 的按 path）
 *     order: string[],                // 完整排序（不在其中的保持默认相对顺序，排在已排序项之后）
 *     titles: { [key]: string },      // L2 菜单改名：key → 新显示名（仅显示层，路由/key 不变）
 *     groupTitles: { [group]: string }// L1 分组改名：group key → 新显示名（前端外挂读取后替换顶栏文本）
 *   }
 *
 * 改名只影响后台 UI 显示：路由 / 内部 key / 权限码全部不变，安全可回退。
 * Redis 不可用时静默退化为默认（全显示 / 默认名 / 默认顺序），不影响后台启动。
 */

const KEY = 'Yz:Guoba:admin:menuCfg'
const MAX_ENTRIES = 100
const MAX_TITLE_LEN = 40

function cleanMap(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim()
    const val = String(v == null ? '' : v).trim().slice(0, MAX_TITLE_LEN)
    if (key && val) out[key] = val
    if (Object.keys(out).length >= MAX_ENTRIES) break
  }
  return out
}

function normalize(cfg) {
  const o = cfg && typeof cfg === 'object' ? cfg : {}
  const hidden = Array.isArray(o.hidden) ? o.hidden.map(String).filter(Boolean).slice(0, MAX_ENTRIES) : []
  const order = Array.isArray(o.order) ? o.order.map(String).filter(Boolean).slice(0, MAX_ENTRIES) : []
  const titles = cleanMap(o.titles)
  const groupTitles = cleanMap(o.groupTitles)
  return {hidden, order, titles, groupTitles}
}

export async function readMenuCfg() {
  try {
    const raw = globalThis.redis ? await globalThis.redis.get(KEY) : null
    if (raw) {
      return normalize(JSON.parse(raw))
    }
  } catch {}
  return {hidden: [], order: [], titles: {}, groupTitles: {}}
}

export async function writeMenuCfg(cfg) {
  const clean = normalize(cfg)
  if (!globalThis.redis) {
    throw new Error('Redis 不可用，无法保存导航配置')
  }
  await globalThis.redis.set(KEY, JSON.stringify(clean))
  return clean
}
