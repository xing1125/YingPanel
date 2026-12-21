import {autowired, Service} from '#ying.framework'

const {GI} = Ying.createImport(import.meta.url)
const {useAllMenus} = await GI('../system/model/menus/index.js')
const {readMenuCfg, writeMenuCfg} = await GI('../system/model/menus/menuCfg.js')

/** L1 分组清单（与前端 bundle GROUPS 的 key 对齐；改名只改显示层） */
const GROUPS = [
  {key: 'overview', title: '总览'},
  {key: 'data', title: '数据'},
  {key: 'plugin', title: '插件'},
  {key: 'content', title: '内容'},
  {key: 'account', title: '账号'},
  {key: 'system', title: '系统'},
]

/**
 * 菜单统一调度：显隐 + 排序 + 改名（L2 菜单项 & L1 分组）
 *
 *  - getPrefs()：全量菜单项 + 分组 + 当前配置（含被屏蔽项），供板块管理页统一呈现
 *  - setPrefs()：保存 { hidden, order, titles, groupTitles }，写审计
 *
 * 只影响后台 UI，不碰 RBAC。改名仅覆盖 meta.title 显示；路由 / key / perm 不变。
 * 首页不可屏蔽（保底入口）；导航管理自身允许屏蔽（已并入板块管理页）。
 * Redis 不可用时读写都会显式失败，前端提示，不静默吞。
 */
export class MenuPrefsService extends Service {

  dbService = autowired('dbService')

  async getPrefs() {
    const menus = await useAllMenus()
    const cfg = await readMenuCfg()
    const items = menus.filter(Boolean).map((m) => {
      const key = m?.meta?.perm || m?.path || ''
      return {
        key,
        title: cfg.titles[key] || m?.meta?.title || key,
        originTitle: m?.meta?.title || key,
        path: m?.path || '',
        icon: m?.meta?.icon || '',
        group: m?.meta?.group || '',
        /** 无 perm 的为荧自带插件菜单页（参与显隐/改名，key 用 path） */
        plugin: !m?.meta?.perm,
        /** 固定显示项（首页），管理页开关禁用 */
        fixed: key === 'home',
        hidden: cfg.hidden.includes(key),
        renamed: !!cfg.titles[key],
      }
    })
    const groups = GROUPS.map((g) => ({
      key: g.key,
      title: cfg.groupTitles[g.key] || g.title,
      originTitle: g.title,
      renamed: !!cfg.groupTitles[g.key],
    }))
    return {
      items,
      groups,
      hidden: cfg.hidden,
      order: cfg.order,
      titles: cfg.titles,
      groupTitles: cfg.groupTitles,
    }
  }

  async setPrefs(body = {}, ctx = {}) {
    const cur = await readMenuCfg()
    // 未传的字段保持原值，避免前端只改一项就把其他配置清空
    const hid = body.hidden === undefined
      ? cur.hidden
      : (Array.isArray(body.hidden) ? body.hidden.map(String).filter(Boolean) : [])
    const ord = body.order === undefined
      ? cur.order
      : (Array.isArray(body.order) ? body.order.map(String).filter(Boolean) : [])
    const titles = body.titles === undefined ? cur.titles : (body.titles && typeof body.titles === 'object' ? body.titles : {})
    const groupTitles = body.groupTitles === undefined ? cur.groupTitles : (body.groupTitles && typeof body.groupTitles === 'object' ? body.groupTitles : {})

    if (hid.length > 100 || ord.length > 100) {
      throw new Error('配置项过多，拒绝保存')
    }
    if (hid.includes('home')) {
      throw new Error('首页不可屏蔽（保底入口）')
    }
    const saved = await writeMenuCfg({hidden: hid, order: ord, titles, groupTitles})
    try {
      this.dbService?.writeAudit?.({
        actor: String(ctx.actor || ''),
        action: 'menuPrefs.set',
        target: 'nav',
        detail: {
          hiddenCount: saved.hidden.length,
          orderCount: saved.order.length,
          renameCount: Object.keys(saved.titles).length,
          groupRenameCount: Object.keys(saved.groupTitles).length,
        },
        ip: String(ctx.ip || ''),
      })
    } catch {}
    return saved
  }
}
