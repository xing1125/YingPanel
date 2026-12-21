// ① 玩具级：3 个字段，演示 required / unit / helpMessage
export function supportGuoba() {
  return {
    pluginInfo: { name: 'my-plugin', title: '我的插件', author: '@me', icon: 'gmg:plugin-list' },
    configInfo: {
      getConfigData: () => ({ enabled: true, interval: 300, prefix: '#' }),
      setConfigData: (data) => { /* 写回你的配置文件 */ },
    },
    configTabs: [
      {
        key: 'base', title: '基础', cards: [
          {
            key: 'base', title: '基础配置', desc: '最小可用示例',
            schemas: [
              { field: 'enabled', label: '开关', component: 'Switch', helpMessage: '关闭后插件完全静默' },
              { field: 'interval', label: '间隔', component: 'InputNumber', unit: '秒', min: 30, max: 86400, helpMessage: '两次执行的最小间隔' },
              { field: 'prefix', label: '指令前缀', component: 'Input', required: true, requiredMessage: '指令前缀不能为空', max: 4 },
            ],
          },
        ],
      },
    ],
  }
}
