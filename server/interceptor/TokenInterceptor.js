import jwt from 'jsonwebtoken'
import {autowired, Interceptor, Result} from "#ying.framework";
import {_paths, cfg, Constant} from "#ying.platform";

// 弱令牌（只能用来访问静态资源等）
const liteInclude = [
  new RegExp('^/api/plugin/miao/help/theme/.+'),
  // 自定义板块页面壳：iframe 带不上 header，frameSrc 用 ?token=<liteToken> 取静态 HTML。
  // 只放页面外壳；板块数据/编辑接口仍走完整 token，不受此白名单影响。
  new RegExp('^/api/admin/boards/page/[^/]+$'),
  // 荧的形象资产：<img>/<iframe>/<video> 带不上 header，用 query 传 liteToken。
  // 全部是只读静态资源（立绘/表情/房间页），无数据写入，弱令牌足够；
  // 避免把完整 JWT 拼进 URL 泄漏到浏览器历史/代理日志/Referer。
  new RegExp('^/api/admin/lumi/memory/media$'),
  new RegExp('^/api/admin/lumi/memory/room$'),
  // 房间实时状态（2026-12-15）：房间窗里的 30 秒轮询，只读 JSON，liteToken 足够
  new RegExp('^/api/admin/lumi/memory/room/state$'),
  new RegExp('^/api/admin/lumi/memory/room-video$'),
]

// 需要拦截的路径
const include = [
  new RegExp('^/api/.*'),
  ...liteInclude,
]

// 不需要拦截的路径
const exclude = [
  new RegExp('^/api/login'),
  // /api/helper/transit 已移除免鉴权：原为「任意人可用的开放代理」，
  // 现在走正常 token + RBAC（GET=read 登录即可，POST 等=data:write）。
  // SSRF 防护（DNS 解析后校验真实 IP）保留在 HelperService.transitRequest 里。
  // release_port 仍免鉴权：它是启动竞争时本机自用的，且有 isLoopbackAddress 校验。
  new RegExp('^/api/helper/release_port'),
  new RegExp('^/api/plugin/s/.+/icon'),
  // 板块内置静态资源（three.js 等）：纯公开脚本，无数据，不需要 token。
  // 页面 HTML 因此不用写死任何令牌——liteToken 重启会变，写进文件必然过期。
  new RegExp('^/api/admin/boards/asset/[^/]+$'),
  // Vue 板块组件脚本：ES Module import 带不上 header，同 asset 公开；
  // 脚本内不含数据，数据一律走带鉴权的 /data/:source。只吐 renderMode=vue 的注册板块。
  new RegExp('^/api/admin/boards/vue/[^/]+$'),
]

/**
 * Token校验拦截器
 *
 * RBAC 升级后分两步：
 *   1. 校验 token → 注入 req.user（username / uid / role）
 *   2. 权限判定 → 路由映射操作码，角色不具备则 403
 *
 * 兼容：升级前签发的旧 token 只有 username，这里回查 admin_user 补齐 uid/role。
 *
 * @param app
 */
export default class TokenInterceptor extends Interceptor {

  systemService = autowired('systemService')
  authService = autowired('authService')
  permService = autowired('permService')

  constructor(app) {
    super(app)
  }

  async handler(req, res, next) {
    if (!include.find(reg => this.check(reg, req))) {
      next()
    } else if (exclude.find(reg => this.check(reg, req))) {
      next()
    } else {
      // 从query里获取token
      let token = req.query?.token
      if (!token) {
        token = req.headers[Constant.TOKEN_KEY]
      }
      // 自定义板块页面（iframe 自包含 HTML）约定用 TOKEN__ 头携带登录令牌——
      // 与主应用的头名二选一；Node 会把请求头名统一转成全小写，所以读 'token__'。
      if (!token) {
        token = req.headers['token__']
      }
      if (token) {
        // 判断是否是弱令牌
        if (token.length === 8 && token === this.systemService.getLiteToken()) {
          if (liteInclude.find(reg => this.check(reg, req))) {
            next()
            return
          }
        } else {
          let redisKey = Constant.REDIS_PREFIX + 'access-token:' + token
          let redisToken = await redis.get(redisKey)
          if (redisToken) {
            // 滑动续期：剩余有效期不足 12 小时就续到 24 小时。
            // 目的：只要还在用面板就不会"用着用着突然掉线"；闲置超过 24 小时才真正过期。
            try {
              const ttl = await redis.ttl(redisKey)
              if (typeof ttl === 'number' && ttl > 0 && ttl < 12 * 3600) {
                await redis.expire(redisKey, 24 * 3600)
              }
            } catch (e) {
              // 续期失败不影响本次请求
            }
            try {
              const payload = jwt.verify(redisToken, cfg.getJwtSecret())
              const user = this._resolveUser(payload)
              // 注入当前登录用户（RBAC：uid/role/perms 供 Controller 做权限判断与审计）
              req.user = user
              const path = this.relativePath(req)
              const guard = this._guard(user, req.method, path)
              if (!guard.ok) {
                const result = Result.noAuth()
                result.message = guard.reason || '没有权限'
                res.status(result.httpStatus).json(result.toJSON())
                return
              }
              req.permOp = guard.op
              next()
              return
            } catch {
            }
          }
        }
      }
      let result = Result.noLogin()
      res.status(result.httpStatus).json(result.toJSON())
    }
  }

  /**
   * 还原登录用户：旧 token 只有 username，回查数据库补齐 uid/role。
   *
   * 安全基线：查不到账号时一律降级为 viewer，绝不再猜 super。
   * 受信任的 super 来源（主人验证码登录 / #荧后台登录快速码 / 密码登录）
   * 已在 LoginService 签名时显式写入 role:'super'，不依赖这里的兜底。
   */
  _resolveUser(payload) {
    if (!payload) return {username: '', role: 'viewer'}
    if (typeof payload === 'string') {
      const row = this._lookup(payload)
      return {username: payload, uid: row?.id ?? null, role: row?.role ?? 'viewer'}
    }
    const user = {...payload}
    if (user.role == null || user.uid == null) {
      const row = this._lookup(user.username)
      if (row) {
        user.uid = row.id
        user.role = user.role ?? row.role
      } else {
        // 无对应后台账号且 token 未声明角色：按只读处理（fail-closed）
        user.role = user.role ?? 'viewer'
      }
    }
    return user
  }

  _lookup(username) {
    if (!username) return null
    try {
      return this.authService?.db?.getUserByUsername?.(username) || null
    } catch {
      return null
    }
  }

  /**
   * 权限判定：鉴权链路必须 fail-closed。
   * 权限服务异常时若放行，等于绕过整个 RBAC；宁可拒绝本次请求，也不能降级。
   */
  _guard(user, method, path) {
    try {
      const permService = this.permService
      if (!permService?.guard) {
        logger?.error?.(`[荧] 权限服务未就绪，已拒绝请求：${path}`)
        return {ok: false, op: '', reason: '权限服务未就绪，请稍后重试'}
      }
      return permService.guard(user, method, path)
    } catch (e) {
      logger?.error?.(`[荧] 权限判定异常，已拒绝请求：${e.message}`)
      return {ok: false, op: '', reason: '权限判定异常，已拒绝本次请求'}
    }
  }

  /** 去掉自定义挂载前缀后的路径 */
  relativePath(req) {
    const {realMountPrefix} = _paths.server
    let {path} = req
    if (path.startsWith(realMountPrefix)) {
      path = path.substring(realMountPrefix.length)
    }
    return path
  }

  /**
   * 检查是否reg是否通过校验，兼容自定义前缀
   * @param {RegExp} reg
   * @param {Request} req
   */
  check(reg, req) {
    return reg.test(this.relativePath(req))
  }

  static priority = 100
}
