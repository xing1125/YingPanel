import fs from 'node:fs'
import path from 'node:path'
import {YingSupportMap, PluginsMap, _paths} from '#ying.platform'
import {getPluginIconPath, parseShowInMenu} from '../../../../../utils/pluginUtils.js'

/**
 * 插件名 → 游戏专属毛玻璃图标（侧栏「插件配置」二级菜单统一替换）。
 * 命中则优先用 gmg: 游戏图标；未命中回落插件自身 pluginInfo.icon / 默认绿块。
 * 关键词匹配更抗大小写/空格差异（如 'cloudtide waves-plugin'）。
 */
function pickGameIcon(key) {
  const n = String(key ?? '').toLowerCase()
  if (n.includes('waves')) return 'gmg:waves'      // 鸣潮
  if (n.includes('endfield')) return 'gmg:end'      // 终末地
  if (n.includes('nte')) return 'gmg:nte'           // 异环
  if (n.includes('zzz')) return 'gmg:zzz'           // 绝区零
  if (n.includes('genshin')) return 'gmg:gs'        // 原神
  if (n.includes('ark')) return 'gmg:ark'           // 方舟 / 明日方舟
  if (n.includes('mys')) return 'gmg:mys'           // 米游社
  if (n.includes('lotus')) return 'gmg:mys'         // Lotus-Plugin（米游社系 hub）
  return null
}


/** 侧栏分组枚举：与前端 layouts/default/menu/menuGroups.ts 的 GROUPS.key 一一对应 */
const MENU_GROUPS = new Set(['overview', 'data', 'plugin', 'content', 'account', 'system'])

/**
 * 插件自声明分组（《荧底层建议》P1-6 的落地）：
 *   插件在 supportGuoba() 的返回值里写 menuGroup: 'content' 即可，
 *   也可以写在 pluginInfo.menuGroup 里。非法值忽略、不报错——
 *   插件作者写错了最多是掉回「其他」，不会把整栏打挂。
 */
function pickMenuGroup(value) {
  const raw = value?.menuGroup ?? value?.pluginInfo?.menuGroup ?? ''
  const g = String(raw).trim().toLowerCase()
  return MENU_GROUPS.has(g) ? g : undefined
}

const pluginsStoreMenu = {
  path: '/plugins',
  name: 'PluginsStore',
  component: '/guoba/plugins/index',
  meta: {
    title: '插件管理',
    // icon: 'uil:store',
    icon: 'gmg:plugins-data',
    group: 'plugin',
  },
}

const pluginsIndexMenu = {
  path: '/plugins/index',
  name: 'PluginsIndex',
  component: '/guoba/plugins/index',
  meta: {
    title: '插件列表',
    icon: 'gmg:plugin-list',
  },
}

// 插件的菜单
// noinspection JSUnusedGlobalSymbols
export async function usePluginsMenu() {
  const pluginMenus = []
  // 遍历所有插件
  YingSupportMap.forEach((value, name) => {
    if (!parseShowInMenu(value)) {
      return
    }

    pluginMenus.push({
      path: `/plugin/@/${name}`,
      name: 'PluginDetail_' + name,
      component: `/guoba/plugins/plugin-detail/index`,
      meta: {
        title: value.pluginInfo?.title ?? name,
        icon: pickGameIcon(name) ?? value.pluginInfo?.icon ?? 'gmg:plugins-data',
        ignoreRoute: true,
        ...(pickMenuGroup(value) ? {group: pickMenuGroup(value)} : {}),
      },
      guobaMeta: {
        plugin: {
          name: name,
          icon: value.pluginInfo?.icon,
          iconColor: value.pluginInfo?.iconColor,
          iconPath: getPluginIconPath(value.pluginInfo),
        },
      }
    })
  })
  if (pluginMenus.length > 0) {
    pluginMenus.push({
      path: `/plugin/@/:name`,
      name: 'PluginDetail',
      component: `/guoba/plugins/plugin-detail/index`,
      meta: {
        title: '插件详情',
        hideMenu: true,
      },
    })
  }
  // 喵喵插件额外功能
  pluginMenus.push(...(await useMiaoPluginMenu()))

  // 鸣潮签到看板（Cloudtide Waves-plugin）：iframe 同源集成插件的 dashboardServer 大屏。
  // frameSrc=/waves-dashboard 由插件注册在 TRSS 共享的 Bot.express 上（与荧同端口、同源，
  // 见 Cloudtide Waves-plugin/model/dashboardServer.js 的 mountSameOriginRoute）。
  pluginMenus.push(...(await useWavesPluginMenu()))

  // 兑换进度已并入「签到中心」页内 tab（/sign → /lotus/checkin 的 tab 切换），
  // 不再在荧后台侧栏单开菜单。保留 useLotusRedeemMenu 定义但停用，避免下次误挂。
  if (pluginMenus.length > 0) {
    return [
      pluginsStoreMenu,
      {
        path: '/plugin/@',
        name: 'PluginDetailParent',
        component: '/guoba/plugins/index',
        meta: {
          title: '插件配置',
          // icon: 'gmg:plugins-data',
          // icon: 'arcticons:game-plugins',
          icon: 'gmg:plugin-config',
        },
        // 重定向到
        redirect: pluginsIndexMenu.path,
        children: [
          // pluginsIndexMenu,
          ...pluginMenus,
        ],
      }
    ]
  } else {
    return [pluginsStoreMenu]
  }
}

const miaoMenu = {
  path: '/plugin/extra/miao-plugin',
  name: 'MiaoPlugin',
  component: '/guoba/plugins/extra-config/miao-plugin/index',
  meta: {
    title: '帮助菜单',
    icon: 'gmg:heart',
  },
}

const miaoV1Menu = {
  path: miaoMenu.path,
  name: miaoMenu.name,
  component: '/guoba/plugins/extra-config/miao-plugin-v1/index',
  meta: {
    ...miaoMenu.meta,
  },
}

// 喵喵帮助菜单
async function useMiaoPluginMenu() {  // 判断是否安装了喵喵插件
  if (PluginsMap.get('miao-plugin')) {
    // 判断喵喵插件版本
    try {
      let miaoVersion = (await import('../../../../../../../miao-plugin/components/Version.js')).default
      if (miaoVersion.version.startsWith('1')) {
        return [miaoV1Menu]
      } else {
        return [miaoMenu]
      }
    } catch (e) {
      logger.error(e)
    }
  }
  return []
}

// 鸣潮签到看板菜单（Cloudtide Waves-plugin，key = 插件目录名小写）
// component 留空 → 前端路由层按 meta.frameSrc 自动转 IFRAME，由布局的 frame 层渲染成整页 iframe
async function useWavesPluginMenu() {
  if (!PluginsMap.get('cloudtide waves-plugin')) {
    return []
  }
  return [
    {
      path: '/plugin/extra/waves-dashboard',
      name: 'WavesDashboard',
      meta: {
        title: '鸣潮签到看板',
        icon: 'gmg:plugin-chart',
        frameSrc: '/waves-dashboard',
      },
    },
  ]
}

// 前瞻兑换进度（Lotus-Plugin）：/lotus/redeem 与荧后台同端口同源，
// 直接 iframe 嵌入即可；令牌从 Lotus 持久化文件读，免去每次在 iframe 里手输。
// component 留空 → 前端按 meta.frameSrc 渲染成整页 iframe（与鸣潮看板同机制）。
export async function useLotusStudioMenu() {
  if (!PluginsMap.get('Lotus-Plugin') && !PluginsMap.get('lotus-plugin')) return []
  let frameSrc = '/lotus/studio'
  try {
    const pluginsRoot = path.dirname(_paths.pluginRoot || path.join(_paths.data, '..', 'plugins'))
    const tokenFile = path.join(pluginsRoot, 'Lotus-Plugin', 'data', 'checkin-dashboard-token.txt')
    const token = String(fs.readFileSync(tokenFile, 'utf8') || '').trim()
    if (token) frameSrc += `?token=${encodeURIComponent(token)}`
  } catch { /* 令牌还没生成时给无 token 地址，接口会 401，先启动一次 Lotus 即可 */ }
  return [
    {
      path: '/plugin/extra/lotus-studio',
      name: 'LotusStudio',
      // 与数据总台同链路：component + props.frameSrc（meta 不写 frameSrc，避免 FrameBlank）
      component: '/sys/iframe/index',
      props: { frameSrc },
      meta: {
        group: 'data',
        title: '伤害工作台',
        icon: 'gmg:plugin-chart',
      },
    },
  ]
}

export async function useLotusRedeemMenu() {
  // guoba.support.js 的 pluginInfo.name = "Lotus-Plugin"（大写 P）会覆盖目录名小写值，
  // 故 PluginsMap 的实际 key 为 "Lotus-Plugin"；两种都认，避免菜单永远不显示。
  if (!PluginsMap.get('Lotus-Plugin') && !PluginsMap.get('lotus-plugin')) return []
  let frameSrc = '/lotus/redeem'
  try {
    const pluginsRoot = path.dirname(_paths.pluginRoot || path.join(_paths.data, '..', 'plugins'))
    const tokenFile = path.join(pluginsRoot, 'Lotus-Plugin', 'data', 'checkin-dashboard-token.txt')
    const token = String(fs.readFileSync(tokenFile, 'utf8') || '').trim()
    if (token) frameSrc += `?token=${encodeURIComponent(token)}`
  } catch { /* 令牌还没生成时给无 token 地址，页面内会弹出输入框 */ }
  // 顶层 iframe 菜单必须走 component + props.frameSrc 单链路：
  // meta 里写 frameSrc 且无 component 会被前端设成 FrameBlank → 本部署标签栏不挂 FrameLayout → 空白壳（boardMenus.js 血泪教训）。
  return [
    {
      path: '/plugin/extra/lotus-redeem',
      name: 'LotusRedeem',
      // component 指向真正的 FramePage，吃 props.frameSrc
      component: '/sys/iframe/index',
      props: { frameSrc },
      meta: {
        // 与「签到中心」同属 data 分组，侧栏里紧跟其后并列显示
        group: 'data',
        title: '数据总台',
        icon: 'gmg:plugin-chart',
      },
    },
  ]
}
