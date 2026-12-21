import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'

/**
 * Atlas 攻略图库接口（/api/admin/atlas-img，只读）
 *
 *   GET  /catalog                全部游戏 × 分类清单（含计数，5 分钟缓存）
 *   GET  /list?game=&cat=        某分类图片清单（rel 相对 Atlas 根）
 *   GET  /img?rel=               图片二进制直发（rel 限定在 Atlas 图库目录内）
 *
 * 纯浏览接口，无写操作；GET 登录即可访问（与 RBAC 约定一致）。
 */
export default class AtlasImgController extends ApiController {

  atlasImgService = autowired('atlasImgService')

  constructor(yingApp) {
    super('/admin/atlas-img', yingApp)
  }

  registerRouters() {
    this.get('/catalog', this.catalog)
    this.get('/list', this.list)
    this.get('/img', this.img)
  }

  async catalog() {
    try {
      return Result.ok(this.atlasImgService.catalog())
    } catch (e) {
      return Result.error(e.message)
    }
  }

  async list(req) {
    try {
      return Result.ok(this.atlasImgService.list(
        String(req.query?.game || ''),
        String(req.query?.cat || ''),
      ))
    } catch (e) {
      return Result.error(e.message)
    }
  }

  /** 图片二进制直发（鉴权同其它接口：header 或 ?token=） */
  async img(req, res) {
    try {
      const {mime, buffer} = this.atlasImgService.readImage(String(req.query?.rel || ''))
      res.type(mime)
      // 图库是本地成品卡，文件名固定：禁止浏览器长期缓存，改为每次带 ETag 校验（未变则 304，几乎零开销）
      res.set('Cache-Control', 'private, no-cache')
      res.send(buffer)
      return Result.VOID
    } catch (e) {
      return Result.error(e.message)
    }
  }
}
