import express from 'express'
import {Controller, YingError, Result, instancesMap} from "../../index.js"

const DEFAULT_OPTIONS = {}

/** 需要统一记请求级审计的写方法（与业务审计互补，不重复） */
const AUDIT_WRITE_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH'])

/**
 * GET 导出类接口：本身是只读，但会导出配置/日志/文件内容，属敏感操作，
 * 需要像写操作一样留痕（否则谁导出了全量日志无从追溯）。
 * 用完整路径精确匹配，避免误伤普通 GET。
 */
// 挂载前缀（如 /guoba-plugin-mock-root）会拼在 path 前，用「前缀任意 + api/admin/... 结尾」精确匹配
const AUDIT_EXPORT_PATHS = [
  /^\/api\/config\/export$/,
  /^\/api\/admin\/logs\/download$/,
  /^\/api\/admin\/data\/file$/,
]
function isExportPath(fullPath) {
  // 剥掉可能存在的挂载前缀：找到 '/api/' 起的位置
  const i = fullPath.indexOf('/api/')
  const relative = i >= 0 ? fullPath.slice(i) : fullPath
  return AUDIT_EXPORT_PATHS.some((re) => re.test(relative))
}

/**
 * restful控制器基类
 */
export default class RestController extends Controller {
  /**
   *
   * @param prefix
   * @param {YingApplication} yingApp
   * @param options
   */
  constructor(prefix = '/', yingApp, options = {}) {
    super(yingApp)
    this.options = Object.assign({}, DEFAULT_OPTIONS, options)
    // 创建路由
    this.router = express.Router()
    // 注册路由
    this.registerRouters()
    // 挂载路由
    let argsPrefix = this.yingApp._args.prefix
    if (argsPrefix && argsPrefix !== '/') {
      if (argsPrefix.endsWith('/')) {
        argsPrefix = argsPrefix.slice(0, -1)
      }
    } else {
      argsPrefix = ''
    }
    this.app.use(`${argsPrefix}${prefix}`, this.router)
  }

  /** 注册路由 */
  registerRouters() {
  }

  all(path, handler, decorators) {
    this.http('all', path, handler, decorators)
  }

  get(path, handler, decorators) {
    this.http('get', path, handler, decorators)
  }

  post(path, handler, decorators) {
    this.http('post', path, handler, decorators)
  }

  put(path, handler, decorators) {
    this.http('put', path, handler, decorators)
  }

  delete(path, handler, decorators) {
    this.http('delete', path, handler, decorators)
  }

  /**
   * 处理http请求
   *
   * @param methods 请求方法
   * @param path 请求路径
   * @param handler 请求处理函数
   * @param decorators 伪装饰器（由于现版本node还不支持，所以暂时使用这种方式替代）
   */
  http(methods, path, handler, decorators = []) {
    let isAll = methods === 'all'
    if (!isAll) {
      if (!methods) throw new Error('methods is required')
      methods = Array.isArray(methods) ? methods : [methods]
      methods = methods.map(method => method.toUpperCase())
    }
    this.router.all(path, async (req, res, next) => {
      if (!isAll && !methods.includes(req.method)) {
        return next()
      }
      const auditStart = Date.now()
      let result = null
      let isCalled = false
      // ProceedingJoinPoint
      let pjp = {
        proceed: async () => {
          if (!isCalled) {
            try {
              result = await handler.call(this, req, res)
            } catch (e) {
              if (e === Result.ERR_CODE_501) {
                result = Result.unrealized()
              } else if (e instanceof Result) {
                result = e
              } else if (e instanceof YingError) {
                result = Result.error(e.message)
              } else {
                console.error(e)
                result = Result.error(e.message || e.toString())
              }
            }
            isCalled = true
          }
          return result
        },
      }
      if (!Array.isArray(decorators)) {
        decorators = []
      }
      if (!Array.isArray(this.yingApp.globalDecorators)) {
        this.yingApp.globalDecorators = []
      }
      // 全局预装饰器
      decorators = [...this.yingApp.globalDecorators, ...decorators]
      // 执行装饰器
      for (const decorator of decorators) {
        let ret = await decorator.execute(pjp, req, res)
        if (ret instanceof Result) {
          isCalled = true
          result = ret
          break
        }
      }
      if (!isCalled) {
        result = await pjp.proceed()
      }

      // 请求级审计：写操作 + GET 敏感导出统一留痕（method + path + actor + 状态码 + 耗时）。
      // 与 Controller 手写的业务审计（改了什么）互补，不重复；审计失败绝不阻断请求。
      // isAll 时 methods 仍是字符串 'all'，用实际请求方法判断（原样 some 会抛 TypeError）
      const fullPath = `${req.baseUrl || ''}${req.path || ''}`
      const isWriteRequest = isAll
        ? AUDIT_WRITE_METHODS.has(req.method)
        : methods.some((m) => AUDIT_WRITE_METHODS.has(m))
      const isExportGet = req.method === 'GET' && isExportPath(fullPath)
      if (isWriteRequest || isExportGet) {
        try {
          const db = instancesMap.get('dbService')
          // actor 只信 token 解析出的 req.user，绝不取 req.body.actor（客户端可伪造）
          const actor = String(req.user?.username || req.user?.uid || '')
          // status 记 HTTP 状态，bizCode 记业务码（很多接口业务失败仍是 HTTP 200 + code=-1，
          // 只看 status 会误判成功）
          const status = result instanceof Result ? result.httpStatus : (res.statusCode || 200)
          const bizCode = result instanceof Result ? result.code : 0
          db?.writeAudit?.({
            actor,
            action: isExportGet ? 'http.export' : 'http.write',
            target: `${req.method} ${fullPath}`,
            detail: JSON.stringify({ method: req.method, path: path, status, bizCode, ms: Date.now() - auditStart }),
            ip: String(req.ip || req.socket?.remoteAddress || ''),
          })
        } catch { /* 审计失败不阻断主流程 */ }
      }

      if (result != null) {
        if (result instanceof Result) {
          res.status(result.httpStatus)
          res.json(result.toJSON())
        } else if (result === Result.VOID) {
        } else {
          res.send(result)
        }
      } else {
        res.send(result)
      }
    })
  }
}
