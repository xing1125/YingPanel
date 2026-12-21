import {GI, incrVersion} from '../yingImport.js'
import {packageTips} from './check.js'
import {isTRSS} from '#ying.adapter'

let isInit = true

/**
 * 是否处于「共享 Bot server」模式：TRSS + helloTRSS + Bot.express 存在。
 * 该模式下 Ying.server 就是 Bot 主 server（2536），reload 里的 server.close()
 * 会关掉 Bot 主端口，而重建时 args.server 已存在不再 listen → 端口永久不通。
 * 因此这种模式下 reload 必须被拦截，改走完整重启 Bot。
 */
export function isSharedServer() {
  try {
    if (!isTRSS || typeof Bot === 'undefined' || !Bot || !Bot.express || !Bot.server) return false
    // 首次启动（Ying.server 尚未赋值）必须放行，否则荧无法初始化
    if (!Ying || !Ying.server) return false
    // 本质判断：Ying.server 就是 Bot 主 server —— close 它会关掉整个 Bot 端口
    return Ying.server === Bot.server
  } catch {
    return false
  }
}

export async function reload() {
  // 共享 server 模式下绝不 close/rebuild：会关掉 Bot 主端口且无法恢复。
  // 返回 {shared:true} 让调用方给出「需重启 Bot」的真实提示（见 SystemController/helper/update）。
  if (isSharedServer()) {
    logger?.warn?.('[荧] 共享端口模式下不支持热重载，已跳过；请通过 pm2 重启 Bot 使改动生效')
    return {shared: true}
  }
  if (!isInit) {
    incrVersion()
  }
  // 首先关闭服务器
  let isClosed = await new Promise((resolve) => {
    if (!Ying.server) {
      resolve(true)
      return
    }
    Ying.server.close(err => {
      if (err) {
        logger.error('[荧] 重载失败', err)
        resolve(false)
      } else {
        resolve(true)
      }
    })
  })
  if (isClosed) {
    delete Ying.app
    delete Ying.server
    // 创建服务器
    let newServer
    try {
      let {createServer} = await GI('#/index.js')
      newServer = await createServer({isInit})
    } catch (error) {
      if (error?.stack && error.stack.includes('Cannot find package')) {
        packageTips(error)
      } else {
        if (error.stack) {
          logger.error(`[荧] 服务荧启动失败`)
          logger.error(decodeURI(error.stack))
        } else {
          logger.error(error)
        }
      }
      return
    }
    let {app, server} = newServer
    Ying.app = app
    Ying.server = server
    Ying.reload = reload
    if (!isInit) {
      logger.mark('[荧] 服务重载成功~')
    }
    isInit = false
  }
}

/** 退出事件 */
process.on('exit', async (code) => {
  if (Ying && Ying.server) {
    Ying.server.close()
  }
})
