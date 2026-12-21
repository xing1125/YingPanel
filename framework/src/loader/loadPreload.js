import fs from "fs";
import path from 'path'
import chalk from 'chalk'
import {Preload} from "../../index.js";
import {loadClass} from "../utils/common.js";

/**
 * 依次创建页面预加载
 * @param {YingApplication} yingApp
 */
export async function usePreload(yingApp) {
  const {_args: {preloads}} = yingApp
  for (const item of preloads) {
    await hookAppPreloads(yingApp, item)
  }
}

/**
 * @param {YingApplication} yingApp
 * @param {PreloadType} preload
 */
async function hookAppPreloads(yingApp, preload) {
  const importItem = await loadClass(preload.path, Preload, true);
  if (importItem == null) {
    return
  }
  let instance = null
  try {
    // noinspection JSValidateTypes
    instance = new importItem(yingApp)
  } catch (e) {
    logger.error(`[荧] load preload error: ${chalk.red(path.basename(preload.path))}`, e)
    return
  }
  const reg = new RegExp('<!--#GUO\\{' + preload.code + '}BA#-->');
  yingApp.app.use(async (req, res, next) => {
    const flag = await preload.hook(req)
    if (flag) {
      // 替换tag
      const tag = instance.createScriptTag()
      const content = fs.readFileSync(preload.staticPath, 'utf8').replace(reg, tag)
      // index.html 走的是这条预加载通道（不是 express.static），缓存头要在这里单独给，
      // 否则浏览器会按启发式缓存首页，部署完新版本用户还看旧 chunk（双版本发布的一半就废了）
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.send(content)
    } else if (req.path === instance.scriptSrc) {
      const content = await instance.getPreloadContent()
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache')
      res.send(content)
    } else {
      next();
    }
  })
}
