// noinspection JSUnusedGlobalSymbols
export const SystemMenus = {
  // 首页菜单
  home: {
    path: '/home',
    name: 'Home',
    component: '/guoba/home/index',
    meta: {
      perm: 'home',
      group: 'overview',
      title: '首页',
      icon: 'gmg:home',
    },
  },
  // 账号管理：入口已下线——统一由「账号 → 游戏账户总控」板块承接
  // （data/boards/pages/game-accounts.html）。后端 /api/admin/accounts/* 写接口保留，
  // 总控页的删除/恢复调度仍走这套 API；需要编辑 CK/UID 时可临时从板块页引导。
  // account: {
  //   path: '/account',
  //   name: 'Account',
  //   component: '/guoba/system/account/index',
  //   meta: {
  //     perm: 'account',
  //     group: 'account',
  //     title: '账号管理',
  //     icon: 'gmg:fingerprint',
  //   },
  // },
  // 游戏 UID（云崽管理后台扩展）
  uid: {
    path: '/uid',
    name: 'Uid',
    component: '/guoba/system/uids/index',
    meta: {
      perm: 'uid',
      group: 'account',
      title: '游戏 UID',
      icon: 'gmg:gamepad',
    },
  },
  // 数据管理（云崽管理后台扩展）
  data: {
    path: '/data',
    name: 'DataManage',
    component: '/guoba/system/data/index',
    meta: {
      perm: 'data',
      group: 'system',
      title: '数据管理',
      icon: 'gmg:database',
    },
  },
  // 签到中心（游戏签到 + 鸣潮签到，页内 tab 切换 · 云崽管理后台扩展）
  sign: {
    path: '/sign',
    name: 'Sign',
    component: '/guoba/system/sign/index',
    meta: {
      perm: 'sign',
      group: 'data',
      title: '签到中心',
      icon: 'gmg:calendar-check',
    },
  },
  // 鸣潮签到已并入 /sign 的页内 tab；waves-js 看板仍可经插件菜单 /plugin/extra/waves-dashboard 访问
  // 导航管理（菜单显隐 / 排序 · 云崽管理后台扩展）
  navMgr: {
    path: '/nav-mgr',
    name: 'NavMgr',
    component: '/guoba/system/nav-mgr/index',
    meta: {
      perm: 'nav-mgr',
      group: 'system',
      title: '导航管理',
      icon: 'gmg:nav',
    },
  },
  // 荧（lumi 插件 · 自检 / 好友与群 / 记忆与好感 · 云崽管理后台扩展）
  lumi: {
    path: '/lumi',
    name: 'Lumi',
    component: '/guoba/system/lumi/index',
    meta: {
      perm: 'lumi',
      group: 'plugin',
      title: '荧',
      icon: 'gmg:bot',
    },
  },
  // 控制台（发消息 / 模拟指令 · 云崽管理后台扩展）
  console: {
    path: '/console',
    name: 'Console',
    component: '/guoba/system/console/index',
    meta: {
      perm: 'console',
      group: 'overview',
      title: '控制台',
      icon: 'gmg:console',
    },
  },
  // 数据健康（备份 / 完整性 · 云崽管理后台扩展）
  dbHealth: {
    path: '/db-health',
    name: 'DbHealth',
    component: '/guoba/system/dbhealth/index',
    meta: {
      perm: 'db-health',
      group: 'plugin',
      title: '数据健康',
      icon: 'gmg:dbcheck',
    },
  },
  // 数据总览（云崽管理后台扩展）
  dashboard: {
    path: '/dashboard',
    name: 'Dashboard',
    component: '/guoba/system/dashboard/index',
    meta: {
      perm: 'dashboard',
      group: 'overview',
      title: '数据总览',
      icon: 'gmg:dashboard',
    },
  },
  // 状态大屏（云崽管理后台扩展）
  screen: {
    path: '/screen',
    name: 'BotScreen',
    component: '/guoba/system/screen/index',
    meta: {
      perm: 'screen',
      group: 'overview',
      title: '状态大屏',
      icon: 'gmg:gauge',
    },
  },
  // 运行大屏（ComWeChat 客户端实时运行数据 · 云崽管理后台扩展）
  runtime: {
    path: '/runtime',
    name: 'Runtime',
    component: '/guoba/system/runtime/index',
    meta: {
      perm: 'runtime',
      group: 'overview',
      title: '运行大屏',
      icon: 'gmg:gauge',
    },
  },
  // 系统信息（云崽管理后台扩展）
  sysinfo: {
    path: '/sysinfo',
    name: 'SysInfo',
    component: '/guoba/system/sysinfo/index',
    meta: {
      perm: 'sysinfo',
      group: 'system',
      title: '系统信息',
      icon: 'gmg:cpu',
    },
  },
  // 文件管理（云崽管理后台扩展）
  files: {
    path: '/files',
    name: 'WorkspaceFiles',
    component: '/guoba/system/files/index',
    meta: {
      perm: 'files',
      group: 'content',
      title: '文件管理',
      icon: 'gmg:folder',
    },
  },
  // 喵喵图库（云崽管理后台扩展）
  miaoImg: {
    path: '/miao-img',
    name: 'MiaoImg',
    component: '/guoba/system/miao-img/index',
    meta: {
      perm: 'miao-img',
      group: 'content',
      title: '喵喵图库',
      icon: 'gmg:gallery',
    },
  },
  // 攻略图库（Atlas 插件全量攻略图 · 云崽管理后台扩展）
  atlasImg: {
    path: '/atlas-img',
    name: 'AtlasImg',
    component: '/guoba/system/atlas-img/index',
    meta: {
      perm: 'atlas-img',
      group: 'content',
      title: '攻略图库',
      icon: 'gmg:atlas',
    },
  },
  // 群数据（云崽管理后台扩展）
  groups: {
    path: '/groups',
    name: 'Groups',
    component: '/guoba/system/groups/index',
    meta: {
      perm: 'groups',
      group: 'data',
      title: '群数据',
      icon: 'gmg:users',
    },
  },
  // 用户数据（云崽管理后台扩展）
  usersData: {
    path: '/users-data',
    name: 'UsersData',
    component: '/guoba/system/users/index',
    meta: {
      perm: 'users-data',
      group: 'data',
      title: '用户数据',
      icon: 'gmg:user',
    },
  },
  // 群战力榜（miao-plugin 排名数据 · 云崽管理后台扩展）
  rank: {
    path: '/rank',
    name: 'GroupRank',
    component: '/guoba/system/rank/index',
    meta: {
      perm: 'rank',
      group: 'data',
      title: '群战力榜',
      icon: 'gmg:gauge',
    },
  },
  // 定时任务（后台调度中心 · 云崽管理后台扩展）
  scheduler: {
    path: '/scheduler',
    name: 'Scheduler',
    component: '/guoba/system/scheduler/index',
    meta: {
      perm: 'scheduler',
      group: 'data',
      title: '定时任务',
      icon: 'gmg:pulse',
    },
  },
  // AI 私聊已下线，面板并入「荧」页
  // 插件健康（加载状态/数据体积 · 云崽管理后台扩展）
  pluginHealth: {
    path: '/plugin-health',
    name: 'PluginHealth',
    component: '/guoba/system/pluginhealth/index',
    meta: {
      perm: 'plugin-health',
      group: 'plugin',
      title: '插件健康',
      icon: 'gmg:pulse',
    },
  },
  // 指令统计（运行日志解析 · 云崽管理后台扩展）
  cmdStats: {
    path: '/cmd-stats',
    name: 'CmdStats',
    component: '/guoba/system/cmdstats/index',
    meta: {
      perm: 'cmd-stats',
      group: 'data',
      title: '指令统计',
      icon: 'gmg:plugin-chart',
    },
  },
  // 告警中心（签到/插件/系统聚合 · 云崽管理后台扩展）
  alertCenter: {
    path: '/alert-center',
    name: 'AlertCenter',
    component: '/guoba/system/alertcenter/index',
    meta: {
      perm: 'alert-center',
      group: 'plugin',
      title: '告警中心',
      icon: 'gmg:bell',
    },
  },
  // 荧之心智已下线，相关观测并入「荧」页
  // 插件数据（云崽管理后台扩展）
  pluginsData: {
    path: '/plugins-data',
    name: 'PluginsData',
    component: '/guoba/system/plugins/index',
    meta: {
      perm: 'plugins-data',
      group: 'plugin',
      title: '插件数据',
      icon: 'gmg:puzzle',
    },
  },
  // 配置管理
  config: {
    path: '/config',
    name: 'Config',
    component: '/guoba/config/index',
    meta: {
      perm: 'config',
      group: 'system',
      title: '配置管理',
      icon: 'gmg:sliders',
    },
  },
  // 后台用户与角色（RBAC）
  sysUsers: {
    path: '/sys-users',
    name: 'SysUsers',
    component: '/guoba/system/sys-users/index',
    meta: {
      perm: 'sys-users',
      group: 'account',
      title: '后台用户',
      icon: 'gmg:shield',
    },
  },
  // 审计日志
  audit: {
    path: '/audit',
    name: 'AuditLog',
    component: '/guoba/system/audit/index',
    meta: {
      perm: 'audit',
      group: 'account',
      title: '审计日志',
      icon: 'gmg:clipboard',
    },
  },
  // 关于
  // 运行日志（云崽管理后台扩展）
  logs: {
    path: '/logs',
    name: 'RunLogs',
    component: '/guoba/system/logs/index',
    meta: {
      perm: 'logs',
      group: 'account',
      title: '运行日志',
      icon: 'gmg:terminal',
    },
  },
  about: {
    path: '/about',
    name: 'about',
    component: '/guoba/about/index',
    meta: {
      perm: 'about',
      group: 'system',
      title: '关于',
      icon: 'gmg:info',
    },
  },
}