/**
 * 服务基类
 */
export default class Service {
  /**
   * @param {YingApplication} yingApp
   */
  constructor(yingApp) {
    this.yingApp = yingApp
    this.app = this.yingApp.app
  }

  static priority = 1000
}