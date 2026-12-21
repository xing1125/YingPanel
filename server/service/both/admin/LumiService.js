import path from 'node:path'
import {Service} from '#ying.framework'
import {_paths} from '#ying.platform'
import {LumiData} from './LumiData.js'

/**
 * 荧（lumi）面板数据服务（荧 Service 壳）
 * 纯数据逻辑在 LumiData.js（不依赖框架，可独立测试）
 */
export class LumiService extends Service {

  constructor(app) {
    super(app)
    this._data = new LumiData(
      path.resolve(_paths.pluginRoot, '..', 'lumi'),
      _paths.root,
    )
  }

  overview() { return this._data.overview() }

  /** 她：心境 / 习惯 / 自省 */
  self() { return this._data.self() }

  info() { return this._data.info() }

  stats() { return this._data.stats() }

  /* ------------------------ 可视化：图表数据源 / 实时数 ------------------------ */

  /** 全指标聚合（图表用，重：扫尾部聊天记录） */
  metrics() { return this._data.metrics() }

  /** 实时数（轮询用，轻：只碰内存和小文件） */
  live() { return this._data.live() }

  /* ------------------------ 日记 / 双记忆库 ------------------------ */

  diary(opts) { return this._data.diary(opts) }
  /** 决策中枢留痕（P1 观察期）：她的决定时间线 */
  agency(opts) { return this._data.agency(opts) }
  /** 日报：她的一天聚合 */
  daily(opts) { return this._data.daily(opts) }

  /** 微博只读学习（2026-12-20）：状态/热搜/最近 feed（帖子+热评）/学到的说法 */
  weibo() { return this._data.weibo() }

  longterm(opts) { return this._data.longterm(opts) }

  /* ------------------------ 说法演化 ------------------------ */

  day() { return this._data.day() }
  life() { return this._data.life() }

  drift() { return this._data.drift() }

  driftAction(opts) { return this._data.driftAction(opts) }

  /** 老师待采纳 → 采纳：放进 lumi 的采纳队列（dataDir/teacher-adopt.json） */
  teacherAdopt(opts) { return this._data.teacherAdopt(opts) }

  /* ------------------------ 获取信息（bot / 好友 / 群 / 会话） ------------------------ */

  botInfo() { return this._data.botInfo() }

  friendDetail(id) { return this._data.friendDetail(id) }

  groupDetail(id) { return this._data.groupDetail(id) }

  messages(peer, opts) { return this._data.messages(peer, opts) }

  /* ------------------------ 写：开关（白名单 / 主动开口） ------------------------ */

  setProactiveGroup(id, enabled) { return this._data.setProactiveGroup(id, enabled) }

  /** 好友 AI 开启（gate.users 白名单） */
  setGateUser(id, enabled) { return this._data.setGateUser(id, enabled) }

  /** 群 AI 开启（gate.groups 白名单） */
  setGateGroup(id, enabled) { return this._data.setGateGroup(id, enabled) }

  /** 好友主动开口（proactive.users） */
  setProactiveUser(id, enabled) { return this._data.setProactiveUser(id, enabled) }

  /* ------------------------ 写：控制台（运行配置 / 重启） ------------------------ */

  /** 控制台：读合并后的运行配置（安全子集） */
  consoleConfig() { return this._data.getConsoleConfig() }

  /** 控制台：保存配置（白名单键，config.override.yaml 热重载 2s 生效） */
  saveConsoleConfig(patch) { return this._data.saveConsoleConfig(patch) }

  /* ---------------------- 记忆体检 / 星图 / 图库 / 房间（新方法统一 ...args 透传） ---------------------- */
  mediaPath(...args) { return this._data.mediaPath(...args) }
  memoryGraph(...args) { return this._data.memoryGraph(...args) }
  memoryHealth(...args) { return this._data.memoryHealth(...args) }
  memoryEvidence(...args) { return this._data.memoryEvidence(...args) }
  memoryGroups(...args) { return this._data.memoryGroups(...args) }
  memoryRecall(...args) { return this._data.memoryRecall(...args) }
  memoryStyles(...args) { return this._data.memoryStyles(...args) }
  memoryWho(...args) { return this._data.memoryWho(...args) }
  memoryForget(...args) { return this._data.memoryForget(...args) }
  memoryBuild(...args) { return this._data.memoryBuild(...args) }
  memoryRp(...args) { return this._data.memoryRp(...args) }
  memoryQuality(...args) { return this._data.memoryQuality(...args) }
  roomPath(...args) { return this._data.roomPath(...args) }
  /** 她此刻的屋子状态（后台房间实时窗用；读 world.json） */
  roomState(...args) { return this._data.roomState(...args) }
  saveFact(...args) { return this._data.saveFact(...args) }
  valueWrite(...args) { return this._data.valueWrite(...args) }
  loopAction(...args) { return this._data.loopAction(...args) }
  saveDiary(...args) { return this._data.saveDiary(...args) }
  savePortrait(...args) { return this._data.savePortrait(...args) }
  saveReference(...args) { return this._data.saveReference(...args) }
  uploadSticker(...args) { return this._data.uploadSticker(...args) }
  saveRoleFile(...args) { return this._data.saveRoleFile(...args) }
  listRoleFiles(...args) { return this._data.listRoleFiles(...args) }
  deleteRoleFile(...args) { return this._data.deleteRoleFile(...args) }
  setRpAllowed(...args) { return this._data.setRpAllowed(...args) }
  setStickerCaption(...args) { return this._data.setStickerCaption(...args) }
  deleteSticker(...args) { return this._data.deleteSticker(...args) }
  stickerGallery(...args) { return this._data.stickerGallery(...args) }
}

export default LumiService
