# StatsService / CronService 拆分评估与方案

> 日期：2026-11-26　状态：**✅ 方案 A+B 已实施并重启验收通过**（C 未做，理由见下）
> 背景：评估报告点名的最后两个"上帝服务"。LumiData(3383行) 已拆完，这两个是剩下的。
> 结论：按 A+B 执行——CronService 抽纯函数、StatsService 常量归拢；Stats 物理拆（C）仍不做。
>
> 实施结果：
> - CronService 873 → 726 行，抽出 `cron/cronExpr.js`（161 行，含 parseCron/matchCron/nextRun/describeCron + collectFires/localMinute）；CronService re-export 4 个公开函数保持兼容。
> - StatsService 1415 → 1355 行，抽出 `stats/constants.js`（70 行，NS_META/GAME_LABEL/CACHE_TTL/nsOf）；re-export GAME_LABEL 兼容。
> - 验收：Cron 35 个表达式穷举基准 35/35 零差异（含别名/步长/区间/日周组合/非法输入）；Stats 常量与 nsOf 零差异；4 文件语法过；重启 PID 24040；Cron+Stats 13 API 全 200、P0 探针 8/8、浏览器 0 错误。
> - 可复跑：`node _dev/cron-expr-baseline.mjs before|after`（基准快照在 `_dev/snapshots/cron-*.json`）。

---

## 一、实测数据

| 指标 | StatsService | CronService |
|------|--------------|-------------|
| 行数 | 1414 | 872 |
| 方法数 | ~45 | ~40 |
| 对外 API（Controller 调用） | 11 个 | 9 个 |
| 框架依赖 | `Service`/`autowired` + `globalThis.redis` | 同左 + `BotActions` + `YamlReader` + 注入 dbService/consoleService/statsService |
| 状态字段 | `_cache`/`_nameCache`/`_persistAt`/CPU EMA/Redis 版本等 ~6 个 | timer/queue/lock/running/doneMem/inflight/nextCache 等 **11 个可变状态** |
| 最大方法 | `_aggregateGroups` 168 行、`getRuntime` 146 行 | `save` 121 行、`_executeAction` 39 |
| 顶部纯函数 | `nsOf`/`GAME_LABEL`/`CACHE_TTL`/`NS_META` 约 60 行 | **cron 解析 + 触发点计算约 200 行**（完全无依赖） |
| 现有回归探针 | 无 | 无 |

---

## 二、为什么不能照搬 LumiData 的拆法

LumiData 能零风险拆分，靠三个前提：
1. 零框架依赖，可独立 `new`；
2. 只有 5 个简单状态字段；
3. 有同进程等价性对比脚本（21 只读方法）兜底。

这两个服务**都不满足第 2、3 条**：
- **CronService 是状态机**：`start/stop/tick/_queue/_lock/_running/_doneMem` 强耦合，方法间靠这 11 个可变字段协作。拆成 mixin 后状态虽然还能通过 `this` 共享（这点同 LumiData），但**没有可靠的回归基准**——定时任务有副作用（发消息/重启/执行命令/写 Redis 锁），没法像只读方法那样"调两遍比结果"。
- **StatsService 走 Redis 实时数据**：`getLive`/`getRuntime` 读的是 CPU/内存/活跃数，每次调用结果都不同，等价性对比天然做不了；`_aggregateGroups` 168 行虽大，但语义完整（一次 Redis 聚合），强行切开反而破坏内聚。

---

## 三、推荐方案（按风险从低到高）

### 方案 A —— 只抽 CronService 的纯函数（✅ 推荐，低风险高收益）

CronService 顶部约 200 行是 cron 解析与触发点计算，完全无依赖、无副作用：
- 已 export 的 `parseCron` / `matchCron` / `nextRun` / `describeCron`
- 内部 `parseField` / `collectFires` / `localMinute` / `pad` / `sleep` + 常量（`ALIAS`/`WEEK`/`FIELD_RULES`/`CACHE_TTL` 等）
- 抽到 `server/service/both/admin/cron/cronExpr.js`，CronService.js 顶部 re-export 保持兼容
- 源码中这 4 个 export 函数**无外部引用**（已核实），所以抽取零破坏面

**收益**：主文件立减约 200 行；这部分逻辑是最值得单测的（cron 语义复杂），独立后可写纯函数测试。
**风险**：极低——纯函数，输入输出确定，可用脚本穷举对比（同一批 cron 表达式，抽前抽后输出逐字比对）。
**做法**：与 LumiData 的 utils.js 抽取同款——干跑 → 对比 → 应用 → 重启验收。

### 方案 B —— StatsService 只做"分区注释 + 常量归拢"（不物理拆）

StatsService 虽然 1414 行，但分区已经很清晰（基础设施 / 群聚合 / 用户聚合 / 名字映射 / 实时运行时）。它的方法体量大是因为聚合逻辑本身复杂，不是职责混乱。

**建议**：不拆文件，只把顶部常量（`NS_META`/`GAME_LABEL`/`CACHE_TTL`）归到一个 `stats/constants.js`，并给每个分区加清晰的 section 注释。收益有限但风险为零。

### 方案 C —— StatsService 物理拆成 4 模块（⚠️ 不推荐）

按 `core / groups / users / runtime` 拆。**不建议**，因为：
- 无可靠回归基准（Redis 实时数据 + CPU/内存读数每次都不同）；
- `_cached`/`_throttle` 被所有模块共享，缓存键冲突风险上升；
- 拆分收益（文件变短）小于风险（聚合逻辑出错且难发现）。

如果一定要做，前置条件是先写"固定 Redis 快照数据集 + mock globalThis.redis"的测试夹具，工作量比拆分本身还大。

---

## 四、实施建议

1. **做 A**：抽 Cron 纯函数，配一个穷举对比脚本（约 30 个 cron 表达式覆盖 `*`/`,`/`-`/`n`、别名、边界），零差异后应用。
2. **做 B**：Stats 常量归拢 + 分区注释，可选，风险为零。
3. **不做 C**：除非有明确的"要在这上面加大量新功能"的规划，否则拆了得不偿失。

**验收方式**（A）：
- 纯函数对比脚本：抽前/抽后同一批输入输出逐字比对；
- 语法检查 + 重启 Bot；
- 定时任务核心 API（list/preview/targets/history）200；
- 用一个安全的 `@daily` 测试任务验证触发点计算没变（只 preview，不实际执行）。

---

## 五、待你确认

1. 按推荐做 **A + B**？（Cron 抽纯函数 + Stats 常量归拢，都低风险）
2. 还是 **只做 A**？
3. 或者你觉得 C 也要做？（那需要先接受"先搭测试夹具"的额外工作量）

确认后我按选定方案执行，每步都先干跑对比、零差异再应用。
