import path from "path";
import {YingApplication, instancesMap} from "#ying.framework";
import {_paths, cfg, YingSupportMap, PluginsMap} from '#ying.platform';
import {isTRSS, isV3, isV4} from '#ying.adapter'
import {getWebAddress} from '#ying.utils'
import {listen} from './helper/listen.js'
import {mountBoardSocket} from './helper/boardSocket.js'
import chalk from 'chalk'

const {mountRoot, mountRootWithSlash} = cfg.serverMountPath
const realRoot = _paths.server.realMountPrefix + '/'

export async function createServer({isInit}) {
  const begin = Date.now()
  // 初始化
  PluginsMap.clear()
  YingSupportMap.clear()

  const serverPort = cfg.serverPort

  const args = {
    app: null,
    server: null,
    port: serverPort,
  }

  if (isTRSS && cfg.get('server.helloTRSS') && Bot.express) {
    args.app = Bot.express
    args.server = Bot.server
    logger.mark(`[荧] 当前运行在TRSS环境，已共享端口号`)
    const urls = []
    urls.push(_paths.server.realMountPrefix)
    if (mountRoot !== '/') {
      urls.push(mountRoot)
    }
    if (Array.isArray(Bot.express.quiet)) {
      Bot.express.quiet.push(...urls)
    }
    if (Array.isArray(Bot.express.skip_auth)) {
      Bot.express.skip_auth.push(...urls)
    }
  }

  // 启动服务
  const application = await YingApplication.run({
    ...args,
    prefix: _paths.server.realMountPrefix,
    staticPath: _paths.staticPath,
    created: appCreated,
    mounted: appMounted,
    componentPaths: [
      path.join(_paths.pluginRoot, 'server/interceptor'),
      path.join(_paths.pluginRoot, 'server/service', 'both'),
      path.join(_paths.pluginRoot, 'server/service', (isV3 || isV4) ? 'v3' : 'v2'),
      path.join(_paths.pluginRoot, 'server/controller'),
    ],
    preloads: [
      {
        code: `PRELOAD_JS`,
        hook: (req) => req.path === realRoot || req.path === realRoot + 'index.html',
        path: path.join(_paths.pluginRoot, 'server/preload/ConfigPreload.js'),
        staticPath: path.join(_paths.staticPath, 'index.html'),
      }
    ],
    decorators: [
      {
        path: path.join(_paths.pluginRoot, 'server/decorator/ReqDecorator.js'),
        args: [],
      }
    ],
    overrides: {
      listen: listen,
    }
  })
  const app = application.app
  const server = application.server
  // 首次启动输出提示信息
  if (isInit) {
    const tipText = `[荧] 启动成功 >_< 耗时: ${Date.now() - begin}ms`
    const hosts = getWebAddress(true)
    const maxLength = Math.max(30, ...hosts.map(host => host.length), tipText.length + 6) + 4;
    logger.mark('#'.repeat(maxLength))
    logger.mark(`# ${chalk.green(tipText)} #`)
    logger.info('# ' + chalk.green('登录地址：') + ' '.repeat(maxLength - 14) + ' #')
    for (let host of hosts) {
      logger.info('# ' + chalk.cyan(host) + ' '.repeat(maxLength - host.length - 4) + ' #')
    }
    logger.info('# ' + chalk.magenta('请妥善保管登陆地址，避免泄露！') + ' '.repeat(maxLength - 34) + ' #')
    logger.mark('#'.repeat(maxLength))
  }
  return {app, server}
}

function appCreated(yingApp) {
  const {app} = yingApp
  // 重定向根路径，用于自定义挂载路径路径
  app.use((req, res, next) => {

    if (req.originalUrl.startsWith(realRoot)) {
      next()
      return
    }

    // 1. 请求的是挂载根路径
    if (req.path === mountRoot) {
      if (req.path !== '/') {
        // 替换保留参数并重定向
        const url = req.originalUrl.replace(mountRoot, mountRootWithSlash)
        res.redirect(url)
        return
      }
    }
    // 2. 请求的是以挂载根路径开头的
    if (req.originalUrl.startsWith(mountRootWithSlash)) {
      // 替换为真实根路径，并继续
      req.url = req.originalUrl.replace(mountRootWithSlash, realRoot)
    }
    next()
  })
}

/**
 * 进程内生命周期注册表：reload() 关闭旧 server 时统一调用，停掉所有定时服务，
 * 避免重复 createServer 导致定时器/Redis 订阅叠加。挂 globalThis 以跨 GI 版本缓存共享。
 */
function registerShutdown(fn) {
  if (typeof fn !== 'function') return
  if (!Array.isArray(globalThis.__yingShutdownHooks)) globalThis.__yingShutdownHooks = []
  if (!globalThis.__yingShutdownHooks.includes(fn)) globalThis.__yingShutdownHooks.push(fn)
}

/**
 * 供 adapter reload 调用：停掉上一轮所有定时服务（幂等）。
 * 关键：绝不 await 单个 hook —— 某些异步停止（如 Redis subscriber.quit）在某些状态下
 * 可能永久挂起，若 await 会卡住整个 reload 导致 server.close 后无法重新 listen（端口不通）。
 * 这里同步触发所有 hook，让它们自行完成；定时器 clearInterval 是同步的，立即生效。
 */
export function shutdownTimers() {
  const hooks = globalThis.__yingShutdownHooks || []
  globalThis.__yingShutdownHooks = []
  for (const fn of hooks) {
    try {
      const r = fn()
      // 若返回 Promise，吞掉其异常即可，不等待完成
      if (r && typeof r.then === 'function') r.catch((e) => logger?.warn?.(`[荧] 关停钩子异常：${e?.message || e}`))
    } catch (e) {
      logger?.warn?.(`[荧] 关停钩子异常：${e?.message || e}`)
    }
  }
  return true
}

// 暴露到 globalThis：reload 时直接调用，避免 GI 动态导入（close 后重新导入模块图会挂起）
globalThis.__yingShutdownTimers = shutdownTimers

function appMounted(yingApp) {
  const {server} = yingApp
  // 板块共享运行时：Redis 事件总线 + WebSocket（挂到共享 server，不新增端口）
  try {
    const rt = instancesMap?.get('boardRealtimeService')
    if (rt) {
      mountBoardSocket(server, rt)
      rt.start?.()
      registerShutdown(() => rt.stop?.()) // 关掉 Redis 订阅 + 所有 SSE/WS 客户端
    }
  } catch (e) {
    logger?.warn?.(`[Boards] 共享运行时挂载失败：${e.message}`)
  }
  // 组件加载完成后初始化 RBAC：确保内置角色与默认超管存在（幂等）
  try {
    instancesMap?.get('authService')?.ensureSuperAdmin?.()
    instancesMap?.get('permService')?.invalidate?.()
  } catch (e) {
    logger?.warn?.(`[荧] RBAC 种子初始化失败：${e.message}`)
  }
  // 定时任务中心：调度器随后台一起启动（幂等，重复调用不会起两个定时器）
  try {
    const cron = instancesMap?.get('cronService')
    cron?.start?.()
    registerShutdown(() => cron?.stop?.())
  } catch (e) {
    logger?.warn?.(`[荧] 定时任务调度器启动失败：${e.message}`)
  }
  // 签到健康度：周期体检 + 新告警推送主人
  try {
    const sh = instancesMap?.get('signHealthService')
    sh?.start?.()
    registerShutdown(() => sh?.stop?.())
  } catch (e) {
    logger?.warn?.(`[荧] 签到健康度巡检启动失败：${e.message}`)
  }
  // 每日快照：战力时序，供曲线使用
  try {
    const snap = instancesMap?.get('snapshotService')
    snap?.start?.()
    registerShutdown(() => snap?.stop?.())
  } catch (e) {
    logger?.warn?.(`[荧] 每日快照采集启动失败：${e.message}`)
  }
  // 消息统计日粒度快照：历史不再寄生在 Redis 日期键上（getTrend 会自动合并）
  try {
    const sd = instancesMap?.get('statsDailyService')
    sd?.start?.()
    registerShutdown(() => sd?.stop?.())
  } catch (e) {
    logger?.warn?.(`[荧] 消息统计日快照启动失败：${e.message}`)
  }
  // 构建备份清理：跨天的 static.bak-* / dist.old-* 由 Bot 自己删，当天保留
  try {
    const bb = instancesMap?.get('buildBackupService')
    bb?.start?.()
    registerShutdown(() => bb?.stop?.())
  } catch (e) {
    logger?.warn?.(`[荧] 构建备份清理启动失败：${e.message}`)
  }
  // SyncService 在 AdminController 构造函数里 start，这里补上关停注册
  try {
    const sync = instancesMap?.get('syncService')
    if (sync) registerShutdown(() => sync?.stop?.())
  } catch (e) {
    logger?.warn?.(`[荧] 同步服务关停注册失败：${e.message}`)
  }
}
