import path from "path";
import chalk from "chalk";
import Decorator from "../core/Decorator.js";
import {loadClass} from "../utils/common.js";

/**
 * 加载全局装饰器
 * @param {YingApplication} yingApp
 * @return {Promise<*[]>}
 */
export async function useDecorator(yingApp) {
  const {_args: {decorators}} = yingApp
  if (!Array.isArray(decorators) || decorators.length === 0) {
    return []
  }
  const instances = []
  for (const item of decorators) {
    const importItem = await loadClass(item.path, Decorator, true);
    if (importItem == null) {
      continue;
    }
    try {
      instances.push(new importItem(...(item.args ?? [])));
    } catch (e) {
      logger.error(`[荧] load decorator error: ${chalk.red(path.basename(item.path))}`, e)
    }
  }
  yingApp.globalDecorators = instances
  return instances
}