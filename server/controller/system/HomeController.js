import fs from 'fs'
import path from 'path'
import lodash from 'lodash'
import {_paths, ApiController} from '#ying.platform'
import {autowired, Result} from '#ying.framework'

/**
 * 首页相关查询
 */
export class HomeController extends ApiController {

  botService = autowired('botService')
  oicqService = autowired('oicqService')

  constructor(yingApp) {
    super('/home', yingApp)
  }

  registerRouters() {
    this.get('/data', this.getHomeData)
    this.get('/random-image', this.randomImage)
  }

  /** 获取首页数据 */
  async getHomeData() {
    return Result.ok({
      cookieCount: await this.botService.getCookieCount(),
      friendCount: await this.oicqService.getFriendCount(),
      groupCount: await this.oicqService.getGroupCount(),
    })
  }

  // 随机角色图片
  randomImage(req, res) {
    let imgPath = this.getRandomRoleImage()
    if (imgPath != null) {
      res.sendFile(imgPath)
    } else {
      res.sendFile(path.join(_paths.pluginResources, 'images/no-miao.png'))
    }
    return Result.VOID
  }

  // 安装了喵喵插件后，获取随机角色图片
  getRandomRoleImage() {
    if (!this.dirPaths) {
      let miaoPath = path.join(_paths.root, 'plugins', 'miao-plugin')
      this.dirPaths = [
        path.join(miaoPath, 'resources/character-img'),
        path.join(miaoPath, 'resources/miao-res-plus/character-img'),
      ]
      this.dirPaths = this.dirPaths.filter(p => fs.existsSync(p))
    }
    if (this.dirPaths.length === 0) {
      return null
    }
    let dirPath = null
    let rolePath = null
    let picPaths = []
    let rolePaths = []
    for (let i = 0; i < 10; i++) {
      // 每次都重新随机选目录：character-img 新版结构图在 se/upload 子目录，
      // 第一层可能近乎全空，固定选一个会大概率落空而返回兜底图
      dirPath = lodash.sample(this.dirPaths)
      rolePaths = []
      fs.readdirSync(dirPath).forEach(p => rolePaths.push(path.join(dirPath, p)))
      if (rolePaths.length === 0) {
        continue
      }
      rolePath = lodash.sample(rolePaths)
      if (fs.statSync(rolePath).isDirectory()) {
        picPaths = []
        fs.readdirSync(rolePath).filter((p) => /\.(jpg|png|jpeg|webp)$/i.test(p)).forEach(p => picPaths.push(path.join(rolePath, p)))
        // 兼容新版结构：图在 se/upload 等一级子目录里
        if (picPaths.length === 0) {
          for (let sub of fs.readdirSync(rolePath)) {
            let subPath = path.join(rolePath, sub)
            try {
              if (fs.statSync(subPath).isDirectory()) {
                fs.readdirSync(subPath).filter((p) => /\.(jpg|png|jpeg|webp)$/i.test(p)).forEach(p => picPaths.push(path.join(subPath, p)))
              }
            } catch (e) { }
            if (picPaths.length > 0) break
          }
        }
        // 好可怜，居然一张图片都没有，最多尝试10次
        if (picPaths.length > 0) {
          break
        }
      } else {
        rolePath = null
      }
    }
    if (picPaths.length === 0) {
      return null
    }
    return lodash.sample(picPaths)
  }

}
