/**
 * 全局返回结果
 *
 * @class
 * @property {Function} ok 成功
 * @property {Function} error 失败
 * @property noLogin 未登录
 * @property noAuth 无权限
 * @property notFound 未找到
 * @property unrealized 尚未实现
 */
export default class Result {
  constructor(code, result, message, httpStatus = 200) {
    this.code = code
    this.result = result
    this.message = message
    this.httpStatus = httpStatus
  }

  /** 无返回值 */
  static VOID = Symbol();
  /** 尚未实现错误码 */
  static ERR_CODE_501 = Symbol();

  /**
   * 成功
   * @static
   * @param result 返回结果
   * @param message 返回消息
   * @returns {Result}
   */
  static ok(result, message = 'ok') {
    return new Result(0, result, message)
  }

  /**
   * 内部异常原文脱敏：Controller 常用 Result.error(e.message) 回显错误，
   * 可能把绝对路径、堆栈、SQL、模块解析错误泄露给前端。这里识别明确的技术特征
   * 并替换为通用文案；业务错误文案（如"用户名或密码错误"）不含这些特征，原样保留。
   */
  static _sanitize(msg) {
    if (typeof msg !== 'string') return msg
    const TECH = /([A-Za-z]:[\\/]|node_modules[\\/]|\bat\s+\S+\s+\(|\bCannot find module\b|\bENOENT\b|\bEACCES\b|\bEADDRINUSE\b|\bECONNREFUSED\b|\bSQLITE_\w+\b|\bno such table\b|\bno such column\b|\bSELECT\s+.+\s+FROM\b|\bINSERT\s+INTO\b|\bSyntaxError\b|\bTypeError\b|\bReferenceError\b|\bUnexpected token\b)/
    if (!TECH.test(msg)) return msg
    try { globalThis.logger?.warn?.(`[Result] 已脱敏内部异常：${msg.slice(0, 300)}`) } catch {}
    return '操作失败，详情请查看 Bot 运行日志'
  }

  /** 公开别名：SSE/服务层等非 Result.error 路径复用同一脱敏规则 */
  static sanitize(msg) {
    return Result._sanitize(msg)
  }

  /**
   * 错误
   * @static
   * @returns {Result}
   */
  static error(...args) {
    const S = Result._sanitize
    switch (args.length) {
      // Result.error(code)
      // Result.error(reason)
      case 1:
        if (typeof args[0] === 'number') {
          return new Result(args[0], {}, 'error')
        } else {
          return new Result(-1, {}, S(args[0]))
        }
      // Result.error(code, reason)
      // Result.error(reason, result)
      // Result.error(reason, httpStatus)
      case 2:
        if (typeof args[0] === 'number') {
          return new Result(args[0], {}, S(args[1] ?? 'error'))
        } else if (typeof args[1] === 'number') {
          return new Result(-1, {}, S(args[0]), args[1])
        } else {
          return new Result(-1, args[1], S(args[0]))
        }
      // Result.error(code, reason, result)
      // Result.error(reason, result, httpStatus)
      case 3:
        if (typeof args[0] === 'number') {
          return new Result(args[0], args[1], S(args[2]))
        } else {
          // args[0]=result, args[1]=message, args[2]=httpStatus
          return new Result(-1, args[0], S(args[1]), args[2])
        }
      // Result.error(code, reason, result, httpStatus)
      case 4:
        return new Result(args[0], args[1], S(args[2]), args[3])
    }
  }

  /**
   * 尚未登录
   *
   * @returns {Result}
   */
  static noLogin() {
    return new Result(401, null, 'Token失效或尚未登录', 401)
  }

  /**
   * 尚未授权
   *
   * @returns {Result}
   */
  static noAuth() {
    return new Result(403, null, '没有权限', 403)
  }

  /**
   * 404未找到
   *
   * @returns {Result}
   */
  static notFound() {
    return new Result(404, null, '404 Not Found', 404)
  }

  /**
   * 功能尚未实现
   *
   * @returns {Result}
   */
  static unrealized() {
    return new Result(501, null, '该功能在当前版本中尚未实现', 501)
  }

  get isOk() {
    return this.code === 0
  }

  toJSON() {
    return {
      ok: this.isOk,
      code: this.code,
      result: this.result,
      message: this.message,
    }
  }
}
