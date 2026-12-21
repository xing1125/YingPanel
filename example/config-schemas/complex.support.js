// ③ 复杂级：动态显示（show）、SOFT_GROUP 分组、自定义校验（dynamicRules）
export function supportGuoba() {
  return {
    pluginInfo: { name: 'my-complex', title: '复杂示例', author: '@me', icon: 'gmg:plugin-list' },
    configInfo: {
      getConfigData: () => ({ mode: 'token', token: '', ck: '', proxy: false, proxyUrl: '' }),
      setConfigData: (data) => {},
    },
    configTabs: [
      {
        key: 'auth', title: '鉴权', cards: [
          {
            key: 'auth', title: '登录方式', desc: 'show 联动 + 自定义校验',
            schemas: [
              {
                field: 'mode', label: '方式', component: 'Select', required: true,
                componentProps: { options: [{ label: 'Token', value: 'token' }, { label: 'Cookie', value: 'ck' }] },
              },
              // 只在 mode=token 时显示（vben 原生 show 函数）
              { field: 'token', label: 'Token', component: 'InputPassword', required: true, show: ({ values }) => values.mode === 'token' },
              { field: 'ck', label: 'Cookie', component: 'InputTextArea', required: true, show: ({ values }) => values.mode === 'ck' },
              { field: 'proxy', label: '走代理', component: 'Switch' },
              {
                field: 'proxyUrl', label: '代理地址', component: 'Input',
                show: ({ values }) => !!values.proxy, unit: 'http(s)://',
                dynamicRules: () => [{ required: true, message: '开了代理就必须填地址', trigger: 'blur' }],
              },
            ],
          },
        ],
      },
    ],
  }
}
