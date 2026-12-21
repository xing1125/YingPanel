# Vue 板块融合方案（宿主内组件，非 iframe）

> 日期：2026-11-27　状态：✅ 已实施（样板板块 demo-vue）
> 目标：让板块能作为**真 Vue 组件**运行在宿主应用内，共享主题 / 组件 / 权限 / 登录态；同时保持"改 JS 免重新打包前端"。

---

## 一、为什么需要它（iframe 的四个痛点）

| iframe 板块的问题 | Vue 融合后 |
|---|---|
| 每个板块自己写一套 `:root{--bg:...}` 颜色 | 直接用宿主 `--g-*` / `--ui-*` 令牌，主题自动跟随 |
| 表格/弹窗/图标/时间都要自己实现 | 复用宿主 `GTablePage`/`GModal`/`gm()`/`localTime` |
| 跨页联动靠 `postMessage`/`BroadcastChannel` 隔墙喊话 | 直接调宿主 store / 路由 / 权限判断 |
| token 拼在 URL query（iframe 带不上 header） | 走宿主 axios 拦截器，token 只进 header |

**定位**：不是取代 iframe，而是给"需要深度集成"的场景多一个选项。简单板块继续用 iframe（写 HTML 即可），复杂板块用 Vue 组件。

---

## 二、架构

```
后端 data/boards/boards.json  renderMode: 'vue' | 'iframe'
       │
       ├─ iframe → /admin/boards/page/:id（text/html，liteToken）
       │
       └─ vue    → /admin/boards/vue/:id（text/javascript，公开）
                        │
                        ▼
前端 /guoba/system/vue-board/index.vue（宿主容器）
   1. 查 /admin/boards/list 确认 renderMode=vue
   2. import(/* @vite-ignore */ url) 动态加载板块 ES Module
   3. <component :is="Comp" :ctx="ctx" /> 渲染
   4. 注入 ctx，板块拿宿主能力
```

### ctx 注入契约

| 字段 | 说明 |
|------|------|
| `ctx.h` | Vue 的 `h()` 渲染函数（宿主 runtime-only，板块用 h 写，无需模板编译） |
| `ctx.vue` | 完整 Vue 命名空间（ref/computed/watch/... 供板块做响应式） |
| `ctx.api` | `defHttp`（宿主 axios 封装，带 token 拦截） |
| `ctx.data(source, params)` | 18 个白名单只读数据源代理（带鉴权） |
| `ctx.message` | 宿主消息提示 |
| `ctx.theme.get()` | 当前主题（浅/深）；样式层面直接读宿主 CSS 变量自动跟随 |
| `ctx.navigate(path)` | 宿主路由跳转 |
| `ctx.board` | 板块元数据 |

### 板块组件约定

```js
// data/boards/vue/<id>.js —— ES Module，改后浏览器强刷生效
export default {
  name: 'MyBoard',
  props: ['ctx'],
  setup(props) {
    const { h, vue, data, theme } = props.ctx
    const count = vue.ref(0)
    return () => h('div', {}, [
      h('button', { onClick: () => count.value++ }, `点击 ${count.value}`),
    ])
  },
}
```

---

## 三、后端改动

- `BoardService.normalizeBoard` 增加 `renderMode` 字段（vue/iframe，默认 iframe）
- `BoardService.vueScript(id)`：只认 `renderMode=vue && enabled` 的板块，从 `data/boards/vue/<id>.js` 读（≤512KB）
- `BoardController`：新增 `GET /admin/boards/vue/:id`，吐 `text/javascript`
- `TokenInterceptor`：vue 脚本路由加入 exclude（同 asset）——脚本不含数据，数据走带鉴权的 `/data/:source`
- `boardMenus.js`：按 renderMode 分流——vue 板块指向 `/guoba/system/vue-board/index` + `meta.boardId`，iframe 板块保持 frameSrc + liteToken

---

## 四、安全边界

- 脚本只从 `data/boards/vue/<id>.js` 读，id 严格白名单，且必须在注册表里标记为 vue 模式
- 脚本路由公开（同 asset），但**脚本本身是管理员写的可信代码**，不含数据；所有数据接口独立鉴权
- RBAC 仍生效：菜单项的 `perm: board:<id>` 照常过滤
- 请求级审计照常覆盖（动态 import 的脚本请求是 GET，不审计；数据请求带鉴权）

---

## 五、验收（已完成）

- 脚本路由：`GET /api/admin/boards/vue/demo-vue` → 200 + `text/javascript`
- 菜单：含 `demo-vue` 且 component 指向 `vue-board` 容器
- 全套回归：P0 探针、LumiData 等价、Cron/Stats API、浏览器零错误

---

## 六、后续

1. 给板块管理页加"模式切换"和"Vue 脚本编辑器"，让 Vue 板块也能在线创建
2. 插件包协议（`ying-board/1`）扩展支持 `renderMode: vue` + `script` 字段
3. 把 `lumi-state3d` 从 iframe 迁成 Vue 板块，接入统一实时数据源
