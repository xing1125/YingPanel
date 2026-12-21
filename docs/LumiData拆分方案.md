# LumiData.js 上帝服务拆分方案

> 日期：2026-11-26　状态：**✅ 已全量实施并重启验收通过**
> 目标：把 `server/service/both/admin/LumiData.js`（3383 行 / 97 方法）拆成职责清晰的多个模块，
> 同时**对外 API 零变化、上层 LumiService/LumiController 零改动**。
>
> 实施结果：3383 行 → 门面 16 行 + 7 模块（core 597 / stats 1114 / memory 674 / narrative 537 / social 477 / config 381 / assets 301）。
> 每批用 `_dev/compare-lumidata.mjs` 做同进程等价性对比（原始版 vs 拆分版，21 只读方法，软字段归一化），全程 21/21。
> 写路径用 `_dev/verify-lumidata-writes.mjs` 受控验证（同值写回，9/9，配置已恢复）；重启后 12 个 API + 浏览器零错误。
> 关键坑：`static CONSOLE_KEYS` 保留在 core 类里，config 模块里的 `LumiData.CONSOLE_KEYS` 改为 `this.constructor.CONSOLE_KEYS`。
>
> 后续优化（同日）：7 个模块原本各复制一份模块级常量/纯函数（重复约 539 行），已抽出 `lumidata/utils.js`（85 行 / 13 个导出符号），各模块改为 import。净减约 593 行，等价性仍 21/21、写操作 9/9、重启后 API 与浏览器全绿。

---

## 一、现状与拆分依据（实测数据）

| 指标 | 实测值 |
|------|--------|
| 文件行数 / 方法数 | 3383 行 / 97 个方法 |
| 对外方法（LumiService 调用） | 35 个 |
| 唯一外部调用方 | `LumiService.js`（99 行纯转发壳） |
| 共享状态字段 | 仅 5 个：`dir`、`root`、`_cfgCache`、`_nmCache`、`_msgCache` |
| 缓存耦合 | `_cfgCache`→`_cfg`/`_commitOverride`；`_nmCache`→`_namesOf`；`_msgCache`→`memoryHealth`（各自局部） |
| 最大方法 | `life` 249 行、`overview` 212、`memoryGraph` 204、`memoryHealth` 187、`metrics` 171 |
| 框架依赖 | **零**（不 import `#guoba.framework`，可直接 `new LumiData()` 跑） |
| 现有回归基准 | `_dev/probe-lumi-panel.mjs`（不依赖 Bot，读真实落盘数据打印 overview/info/stats） |

**关键结论**：耦合是"扁平"的——几乎所有大方法都调用同一组基础工具（`_cfg`/`_dataDir`/`_readJson`/`_friends`/`_groups`/`_peerName`），
没有深层互相调用链。这决定了可以按**职责域**横切，只要基础工具保持为共享内核即可。

作者原文件里已有天然分块注释，与职责域高度吻合：
`工具` → `对内：图表聚合` → `对内：补读队列/主动开口/名字缓存` → `对外：自检` → `信息` → `形象资产` → `写配置` → `统计` → `图表指标` → `日记与长期记忆`。

---

## 二、拆分形态：prototype mixin（推荐）

```
server/service/both/admin/lumidata/
├── core.js          # 类定义 + 构造 + 5 个共享字段 + 基础工具（_cfg/_dataDir/_readJson/...）
├── affinity.js      # 好感/等级/关系：_level/_label/_tone/_affinityOf/_friends/_groups/...
├── memory.js        # 记忆库：事实卡/未完之事/日记/长期记忆/存档/健康体检/星图
├── assets.js        # 形象资产：立绘/设定图/表情包上传·标注·删除/图库/媒体路径
├── config.js        # 运行配置读写：getConsoleConfig/saveConsoleConfig/_commitOverride/开关类
├── stats.js         # 统计与图表：stats/metrics/live/overview/_usage/_funnel/...
├── social.js        # 好友/群/会话/机器人信息：info/botInfo/friendDetail/groupDetail/messages
├── narrative.js     # 说法演化：self/day/life/drift/driftAction
└── index.js         # 装配出口：Object.assign(LumiData.prototype, ...各模块) → export {LumiData}
```

`LumiData.js` 保留为**门面文件**：`export {LumiData} from './lumidata/index.js'`，
使 `LumiService.js` 的 `import {LumiData} from './LumiData.js'` 一行都不用改。

**为什么用 mixin 而不是"主类 + 内部委托对象"：**
- `this` 始终是同一个实例 → 5 个共享字段（`dir`/`root`/3 缓存）天然共用，无需改造状态传递。
- 方法间调用全是 `this.xxx()`（如 `overview`→`_cfg`）→ 拆到不同文件后**调用代码一行不改**。
- 对外 35 个方法签名完全不变 → 上层零改动，回归面最小。
- 每个模块是纯方法对象（无 class、无 import 框架），可单独 import 测试。

---

## 三、模块归属（97 方法全部分配）

| 模块 | 方法（节选，均为原文方法名） | 行数占比（估） |
|------|------------------------------|----------------|
| `core.js` | `constructor`/`bot`/`_readJson`/`_readYaml`/`_cfg`/`_dataDir`/`_friendMap`/`_groupMap`/`_friends`/`_groups`/`_friendName`/`_groupName`/`_ownerHint`/`_peerName`/`_historyDir`/`_tail`/`_peers`/`_lineCount`/`_stickers`/`_envGroup`/`_chain`/`_namesOf`/`_nameOf`/`_jsonlTail`/`_groupKey`/`_level`/`_label`/`_tone`/`_affinityOf`/`_factsOf`/`_digestOf` | ~22% |
| `stats.js` | `overview`/`stats`/`metrics`/`live`/`_usage`/`_funnel`/`_digestLimit`/`_backlog`/`_notify`/`_proactive`/`_bigrams`/`_topicEntities`/`memoryGraph` | ~28% |
| `memory.js` | `memoryHealth`/`diary`/`longterm`/`_diary`/`_longterm`/`saveDiary`/`saveFact`/`_archiveFact`/`_parseDayLabel`/`loopAction` | ~20% |
| `assets.js` | `savePortrait`/`saveReference`/`_decodeDataUrl`/`_stickersDir`/`uploadSticker`/`_writeStickerCaption`/`setStickerCaption`/`deleteSticker`/`stickerGallery`/`roomPath`/`mediaPath` | ~12% |
| `config.js` | `getConsoleConfig`/`saveConsoleConfig`/`_commitOverride`/`_toggleListKey`/`setProactiveGroup`/`setGateUser`/`setGateGroup`/`setProactiveUser` | ~8% |
| `social.js` | `info`/`botInfo`/`friendDetail`/`groupDetail`/`messages`/`_botEntries`/`_localAvatar`/`_avatar`/`_peerFile`/`_sessionOf`/`_readRows`/`_msgRows` | ~8% |
| `narrative.js` | `self`/`day`/`life`/`drift`/`driftAction` | ~4% |

模块级纯函数（`isObj`/`merge`/`dayKey`/`pad2`/`dayKeyOf`/`growthSeries`/`DEFAULTS`/常量）全部进 `core.js` 顶部，
如需跨模块复用可再抽 `utils.js`（本方案先不抽，避免过度拆分）。

---

## 四、回归安全网（拆分前必须先建立）

这是**前置条件**，没有它不动手：

1. **黄金快照**：写一个 `_dev/snapshot-lumidata.mjs`，用固定参数调用 35 个对外方法，
   把返回值序列化到 `_dev/snapshots/lumidata-before.json`。
   - 注意：读操作是确定的；写操作（save*）**不进快照**，避免污染真实数据。
   - `live`/`overview` 带时间戳的字段做归一化（去掉 `ts`/`now`/`at` 等易变字段）后再比。
2. **拆分后对比**：同一脚本跑出 `lumidata-after.json`，做结构化 diff，要求**零差异**（归一化后）。
3. **现有探针**：`_dev/probe-lumi-panel.mjs` 拆分前后各跑一次，人工比对输出。
4. **运行时验收**：重启 Bot，浏览器打开荧面板主要 tab（overview/metrics/记忆/表情/配置），确认 200 且无 JS 错误。

---

## 五、实施步骤（分 5 批，每批可独立回滚）

> 每批完成后跑一次快照对比 + `node --check`；全绿才进下一批。

1. **第 0 批：安全网** —— 写快照脚本，生成 before 快照，跑通 probe-lumi-panel 基线。
2. **第 1 批：抽 core** —— 建 `lumidata/core.js`（类 + 构造 + 基础工具 + 常量），
   `LumiData.js` 改为从 core 装配；此时其它方法暂留 core 或临时文件。快照必须零差异。
3. **第 2 批：抽只读大块** —— `stats.js`、`social.js`、`narrative.js`（纯读为主，风险最低）。
4. **第 3 批：抽记忆与资产** —— `memory.js`、`assets.js`（含少量写操作，快照只覆盖读路径）。
5. **第 4 批：抽配置开关** —— `config.js`（写操作最敏感，放最后单独验证）。
6. **第 5 批：收尾** —— `LumiData.js` 精简为门面 + 装配注释，删除临时文件，更新文档与日志。

**回滚**：每批前用 git 记录基线；任一快照出现差异立即 `git checkout` 该批文件重来。
全程不动 `LumiService.js` / `LumiController.js` / 前端。

---

## 六、风险评估

| 风险 | 等级 | 应对 |
|------|------|------|
| mixin 装配顺序导致方法被覆盖 | 中 | `index.js` 里显式列出模块顺序，`Object.assign` 后断言 35 个对外方法全部存在且为 function |
| 模块间方法重名 | 低 | 拆分脚本先校验方法名全局唯一（实测 97 个无重名） |
| 缓存字段跨模块读写 | 低 | 实测 3 个缓存各自只在 1~2 个方法使用，随方法整体迁移，this 不变 |
| 写操作行为漂移 | 中 | 写方法放最后批次；拆分前后用真实 API 做一次受控写读回验证（改开关再改回） |
| 快照里时间戳误报 | 中 | 归一化忽略 `ts`/`at`/`now`/`generatedAt` 等易变字段 |
| 前端/上层受影响 | 极低 | 门面文件保持 `LumiData.js` 路径与导出名，上层零改动 |

---

## 七、拆分收益与成本

- **收益**：3383 行 → 主文件约 40 行门面 + 7 个 200~900 行模块；定位问题更快、可按模块 review、后续新增功能有明确归属。
- **成本**：一次性约 6 个批次、每批快照对比；写操作需额外受控验证。
- **不做的理由（如果你犹豫）**：这个文件是只读为主、缓存局部、外部单一调用方，实际"坏味道"主要是**体积**而非**耦合**。
  如果你的目标是减少维护摩擦而非准备大规模改造，也可以只做"第 0 批安全网 + 加分区注释"，不物理拆分。

---

## 八、待你确认

1. 是否按本方案全量拆成 7 模块？
2. 还是只做最小版（安全网 + 注释分块，不拆文件）？
3. 快照对比要求"零差异"，若个别字段因时间戳无法对齐，是否接受白名单归一化？

确认后我按第 0 → 5 批顺序执行，每批回报快照结果。
