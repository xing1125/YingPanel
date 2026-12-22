import {isV2} from '#ying.adapter'

const {GI} = Ying.createImport(import.meta.url)
const {SystemMenus} = await GI('./systemMenus.js')
const {usePluginsMenu, useLotusRedeemMenu, useLotusStudioMenu} = await GI('./pluginMenus.js')
const {readMenuCfg} = await GI('./menuCfg.js')
const {useBoardMenus, readBoardRegistry} = await GI('./boardMenus.js')

/** 不可屏蔽的菜单 key（仅首页保底；导航管理已并入板块管理页，允许隐藏） */
const FIXED_KEYS = new Set(['home'])

/** 菜单 key：优先 meta.perm，插件菜单退回 path */
function menuKey(m) {
  return m?.meta?.perm || m?.path || ''
}

/** 全量菜单（未应用显隐/排序偏好），导航管理页用这份 */
export async function useAllMenus() {
  const menus = []
  // 控制台放第一项：日常运维最常用（发消息 / 模拟指令）
  // 2026-11-27：数据总览 / 状态大屏的内容已于 11-05、11-06 全量并入首页，
  // 这两项只剩 0.6s 软跳转页（点了闪一下就跳走），已从侧栏移除。
  // 页面文件与路由保留，老书签 / 直接输 URL 仍可用（不 404）。
  menus.push(SystemMenus.console)
  menus.push(SystemMenus.home)
  menus.push(SystemMenus.sysinfo)
  menus.push(SystemMenus.files)
  menus.push(SystemMenus.miaoImg)
  menus.push(SystemMenus.atlasImg)
  menus.push(SystemMenus.groups)
  menus.push(SystemMenus.usersData)
  menus.push(SystemMenus.rank)
  menus.push(SystemMenus.cmdStats)
  menus.push(SystemMenus.scheduler)
  menus.push(SystemMenus.lumi)
  menus.push(SystemMenus.dbHealth)
  menus.push(SystemMenus.pluginsData)
  menus.push(SystemMenus.pluginHealth)
  menus.push(SystemMenus.alertCenter)
  menus.push(SystemMenus.sign)
  // 兑换中心：与签到中心并列，紧跟其后（data 分组，荧后台侧栏里两个挨着）
  menus.push(...(await useLotusRedeemMenu()))
  // 原神伤害工作台（Genshin DPS Studio）：同属 data 分组，iframe 指向同源 /lotus/studio
  menus.push(...(await useLotusStudioMenu()))
  menus.push(SystemMenus.navMgr)
  menus.push(SystemMenus.data)
  menus.push(SystemMenus.config)
  menus.push(...(await usePluginsMenu()))
  // menus.push(SystemMenus.account)  // 账号管理已下线（见 systemMenus.js 注释），push undefined 会让前端白屏
  menus.push(SystemMenus.uid)
  menus.push(SystemMenus.sysUsers)
  menus.push(SystemMenus.audit)
  menus.push(SystemMenus.logs)
  menus.push(SystemMenus.about)
  // 自定义板块（免打包）：注册表里的启用项 + 固定的「板块管理」入口。
  // 读文件失败已由 readBoardRegistry 兜底为空，只加管理入口，不影响后台启动。
  const boardItems = readBoardRegistry().filter((b) => b.enabled)
  menus.push(...useBoardMenus(boardItems))
  return menus
}

// noinspection JSUnusedGlobalSymbols
export async function useMenuList() {
  if (isV2) return useMenuListV2()
  const menus = await useAllMenus()

  /* 导航管理偏好：屏蔽 + 排序（Redis 读取失败时维持默认） */
  let hidden = []
  let order = []
  let titles = {}
  try {
    const cfg = await readMenuCfg()
    hidden = cfg.hidden
    order = cfg.order
    titles = cfg.titles || {}
  } catch {}
  const hid = new Set(hidden)
  // 防御：下线菜单忘记删 push 时会产生 undefined 项，直接导致前端路由生成崩溃白屏
  const out = menus.filter(Boolean).filter((m) => !hid.has(menuKey(m)) || FIXED_KEYS.has(menuKey(m)))

  /* 菜单改名（显示层）：titles[key] 覆盖 meta.title，路由 / key / perm 不变。
     必须浅拷贝：SystemMenus 是模块级单例，直接改 meta.title 会永久污染后续请求。 */
  if (Object.keys(titles).length) {
    for (let i = 0; i < out.length; i++) {
      const m = out[i]
      const k = menuKey(m)
      if (titles[k] && m.meta) {
        out[i] = {...m, meta: {...m.meta, title: titles[k]}}
      }
    }
  }

  if (order.length) {
    const idx = new Map(order.map((k, i) => [k, i]))
    const withIdx = out.map((m, i) => ({m, i, o: idx.get(menuKey(m))}))
    // 已排序项按 order 在前排；未排序项保持默认相对顺序，跟在后面
    withIdx.sort((a, b) => {
      const ao = a.o ?? order.length + a.i
      const bo = b.o ?? order.length + b.i
      return ao - bo
    })
    return withIdx.map((x) => x.m)
  }
  return out
}

async function useMenuListV2() {
  return []
}
