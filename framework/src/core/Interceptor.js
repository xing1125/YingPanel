/**
 * 拦截器基类
 */
export default class Interceptor {
  /**
   * @param {YingApplication} yingApp
   */
  constructor(yingApp) {
    this.yingApp = yingApp
    this.app = this.yingApp.app
    this.app.use(this.handler.bind(this))
  }

  handler() {

  }

  /** 加载优先级 */
  static priority = 1000

}
