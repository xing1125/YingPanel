import {LumiData as _Core} from './lumidata/core.js'
import {stats} from './lumidata/stats.js'
import {social} from './lumidata/social.js'
import {narrative} from './lumidata/narrative.js'
import {memory} from './lumidata/memory.js'
import {assets} from './lumidata/assets.js'
import {config} from './lumidata/config.js'
import {weibo} from './lumidata/weibo.js'

/**
 * 荧（lumi）面板数据层门面。
 *
 * 基础工具与共享状态在 core.js；业务方法按职责拆到 lumidata/ 下的 6 个模块，
 * 用 mixin 装到 prototype。对外 API 与拆分前完全一致（35 个方法），
 * 上层 LumiService / LumiController 无需改动。
 *
 * 等价性回归：node _dev/compare-lumidata.mjs <原始版> <本文件>
 */
export class LumiData extends _Core {}

Object.assign(LumiData.prototype, stats, social, narrative, memory, assets, config, weibo)

export default LumiData
