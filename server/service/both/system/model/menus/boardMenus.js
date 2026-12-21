import fs from 'node:fs'
import path from 'node:path'
import {_paths} from '#ying.platform'
import {liteToken} from '../tokens.js'

/**
 * 自定义板块 → 前端菜单项（免打包扩展）
 *
 * 每个启用板块生成一条 iframe 菜单：
 *   component = /sys/iframe/index（真正的 FramePage，吃 props.frameSrc）
 *   props.frameSrc = /guoba/api/admin/boards/page/<id>?token=<liteToken>
 *
 * 为什么用 liteToken 而不是登录态 token：
 *   菜单是全局缓存下发的，无法按用户拼各自 token；且 iframe 带不上 header。
 *   liteToken 是启动时生成的 8 位弱令牌，只对 page 壳路由有效（见 TokenInterceptor 白名单），
 *   页面里要读数据由页面 JS 自己带真实 token（同源 localStorage）调接口。
 *
 * ⚠️ meta 里不要写 frameSrc！前端 PageLayout 里 RouterView 和 FrameLayout 是兄弟节点：
 *   routeHelper 见 meta.frameSrc 且无 component 会设成 FrameBlank（本部署标签栏不挂载，
 *   tabList 恒空 → FrameLayout 的 hasRenderFrame 永远 false → 只剩空白壳，实测踩坑）；
 *   而有 component 时两条链路都会渲染真实 iframe → 两个一模一样的大屏上下叠放（同日踩坑）。
 *   结论：只能走 router-view 单链路 = component + props.frameSrc，meta 不带 frameSrc。
 */

const VALID_GROUPS = new Set(['overview', 'data', 'plugin', 'content', 'account', 'system'])
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

/**
 * 直接读板块注册表（不经过 BoardService，避免 autowired 依赖在菜单构建期未就绪）。
 * 与 BoardService.readBoards 同一份文件、同一套归一化规则；失败静默返回空，不影响后台启动。
 */
export function readBoardRegistry() {
  try {
    const cfgPath = path.join(_paths.pluginRoot, 'data', 'boards', 'boards.json')
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    if (!Array.isArray(raw)) return []
    return raw
      .filter((b) => b && ID_RE.test(String(b.id || '').toLowerCase()))
      .map((b, i) => ({
        id: String(b.id).toLowerCase(),
        title: String(b.title || b.id).slice(0, 40),
        icon: String(b.icon || 'gmg:puzzle'),
        group: VALID_GROUPS.has(b.group) ? b.group : 'plugin',
        order: Number.isFinite(Number(b.order)) ? Number(b.order) : 100 + i,
        enabled: b.enabled !== false,
        renderMode: b.renderMode === 'vue' ? 'vue' : 'iframe',
      }))
      .sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id))
  } catch {
    return []
  }
}

/** 把 BoardService.list() 的 items 转成菜单（这里接收的是已排序的启用项） */
export function useBoardMenus(boards, {includeManager = true} = {}) {
  const out = []
  const items = Array.isArray(boards) ? boards : []

  for (const b of items) {
    if (!b?.id || b.id === 'board-mgr') continue
    const perm = `board:${b.id}`
    const isVue = b.renderMode === 'vue'
    // Vue 板块：走宿主内的 Vue 组件容器（无 iframe / 无 URL token）；
    // iframe 板块：保持原有 frameSrc + liteToken 链路。
    out.push({
      path: `/board/${b.id}`,
      name: 'Board_' + b.id,
      component: isVue ? '/guoba/system/vue-board/index' : '/sys/iframe/index',
      ...(isVue ? { query: { id: b.id } } : { props: { frameSrc: `/guoba/api/admin/boards/page/${b.id}?token=${liteToken}` } }),
      meta: {
        title: b.title || b.id,
        icon: b.icon || 'gmg:puzzle',
        group: VALID_GROUPS.has(b.group) ? b.group : 'plugin',
        perm,
        ...(isVue ? { boardId: b.id } : {}),
      },
    })
  }

  // 板块管理入口（固定项，永远在最后；perm 单列，便于 RBAC）
  if (includeManager) {
    {
      const frameSrc = `/guoba/api/admin/boards/page/board-mgr?token=${liteToken}`
      out.push({
        path: '/board-mgr',
        name: 'BoardMgr',
        component: '/sys/iframe/index',
        props: { frameSrc },
        meta: {
          title: '板块管理',
          icon: 'gmg:layout',
          group: 'system',
          perm: 'board-mgr',
        },
      })
    }
  }

  return out
}
