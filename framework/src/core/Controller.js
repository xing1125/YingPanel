/**
 * 控制器基类
 */
export default class Controller {
  /**
   * @param {YingApplication} yingApp
   */
  constructor(yingApp) {
    this.yingApp = yingApp
    this.app = this.yingApp.app
    this.created()
  }

  created() {
  }

  /** 加载优先级 */
  static priority = 1000

}
