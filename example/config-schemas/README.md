# 配置 schema 官方示例（P2-10）

这三个文件是**参考模板**，不是可加载插件（放在 example 下不会被装载）。
复制到你的插件目录改名字即可。字段约束的最小集合：

| 字段 | 作用 | 落点 |
|---|---|---|
| `required: true` | 必填校验（vben 原生） | 保存时校验 |
| `requiredMessage` | 必填提示文案 | 校验失败提示 |
| `min` / `max` | 数值范围 / 字符串长度 | InputNumber 的 min/max、Input 的 maxLength |
| `unit` | 单位 | Input 渲染成后缀；其它组件进 helpMessage「单位：xx」 |
| `helpMessage` | 字段旁的问号提示 | 原生 |

规则：**顶层写 min/max/unit 即可**，前端会收敛到 componentProps；
你已经写了 componentProps 的字段不会被覆盖。未写约束的字段完全不受影响。
