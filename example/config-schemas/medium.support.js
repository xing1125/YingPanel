// ② 中等级：分组 + 下拉选项 + 数组卡（keyFormCard），演示 max 与 unit 的不同落点
export function supportGuoba() {
  const GAMES = [
    { label: '原神', value: 'gs' },
    { label: '星穹铁道', value: 'sr' },
    { label: '绝区零', value: 'zzz' },
  ]
  return {
    pluginInfo: { name: 'my-medium', title: '中等示例', author: '@me', icon: 'gmg:plugin-list' },
    configInfo: {
      getConfigData: () => ({ game: 'gs', pushHour: 8, watch: [{ uid: '100000000', note: '' }] }),
      setConfigData: (data) => {},
    },
    configTabs: [
      {
        key: 'push', title: '推送', cards: [
          {
            key: 'push', title: '推送设置', desc: '枚举 + 数值范围',
            schemas: [
              { field: 'game', label: '游戏', component: 'Select', componentProps: { options: GAMES }, required: true },
              // 顶层 min/max 收敛为 InputNumber 的范围；unit 进 helpMessage
              { field: 'pushHour', label: '推送时刻', component: 'InputNumber', unit: '点', min: 0, max: 23 },
            ],
          },
        ],
      },
      {
        key: 'watch', title: '关注列表', cards: [
          {
            key: 'watch', title: '关注的 UID', desc: '数组卡：可增删多条',
            type: 'arrayFormCard', allowAdd: true, allowDel: true, lengthMin: 1, lengthMax: 20,
            schemas: [
              { field: 'uid', label: 'UID', component: 'Input', required: true, max: 12 },
              { field: 'note', label: '备注', component: 'InputTextArea', unit: '字以内可留空', max: 50 },
            ],
          },
        ],
      },
    ],
  }
}
