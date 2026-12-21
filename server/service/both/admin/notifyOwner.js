// 私聊主人：后台服务统一的告警投递通道（2026-12-11）
//
// 为什么需要这个文件：
//   原来 SignHealthService / BoardRealtimeService 都是 `globalThis.cfg?.master ?? {}`
//   再手动 pickFriend。但这套 TRSS 里 **`globalThis.cfg` 从来没有被挂过**
//   （lib/bot.js 用的是 `import cfg from "./config/config.js"` 的模块绑定，全仓库没有
//   `globalThis.cfg =` 的赋值），所以 `cfg?.master` 永远是 undefined → `{}` → 取不到主人
//   → 静默 return 0。签到告警、看板告警因此全部发不出去，一条都没送达过。
//
//   正确做法是用框架自带的 Bot.sendMasterMsg()，它内部读的是模块内的 cfg，master 解析是好的。
//   这里再做一层兜底：万一 sendMasterMsg 不存在或取不到人，退回 plugins/lumi/config.yaml 的 owner。

import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import {_paths} from '#ying.platform'

/** 兜底：从 lumi 配置读 owner（不依赖全局 cfg） */
function ownerFromLumi () {
  try {
    const root = _paths.root || path.resolve(_paths.pluginRoot, '..', '..')
    const file = path.join(root, 'plugins', 'lumi', 'config.yaml')
    const cfg = YAML.parse(fs.readFileSync(file, 'utf8')) || {}
    return cfg.owner ? [String(cfg.owner)] : []
  } catch {
    return []
  }
}

/**
 * 把一段文本私聊给主人。
 * @param {string} text
 * @returns {Promise<number>} 成功投递的账号数（0 = 一个都没发出去）
 */
export async function sendToMasters (text) {
  const bot = globalThis.Bot
  if (!bot || !text) return 0

  // 1) 首选框架自带：内部按 cfg.master 分 bot 发送
  try {
    if (typeof bot.sendMasterMsg === 'function') {
      const ret = await bot.sendMasterMsg(text, undefined, 0)
      const bots = Object.keys(ret || {})
      let n = 0
      for (const b of bots) n += Object.keys(ret[b] || {}).length
      if (n > 0) return n
    }
  } catch { /* 落到兜底 */ }

  // 2) 兜底：lumi 的 owner + 各 adapter 的 pickFriend
  const ids = ownerFromLumi()
  if (!ids.length) {
    globalThis.logger?.warn?.('[告警] 找不到主人账号：Bot.sendMasterMsg 无收件人，lumi 也没配 owner')
    return 0
  }
  let sent = 0
  for (const uin of bot.uin ?? []) {
    const b = bot[uin]
    if (!b?.pickFriend) continue
    for (const id of ids) {
      try {
        await b.pickFriend(id).sendMsg(text)
        sent++
        break
      } catch { /* 换下一个 id */ }
    }
  }
  if (!sent) globalThis.logger?.warn?.('[告警] 私聊主人失败：sendMasterMsg 与 owner 兜底都没成功')
  return sent
}
