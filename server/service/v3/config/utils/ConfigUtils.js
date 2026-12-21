import path from 'path'
import {YamlReader, YingError} from "#ying.framework";
import {_paths} from "#ying.platform";

export const configReader = new Map()

export function getConfigReader(key, configFile) {
  let reader = configReader.get(key)
  if (!reader) {
    let filePath = configFile[key]
    if (filePath) {
      filePath = path.join(_paths.root, filePath)
      reader = new YamlReader(filePath, true)
      configReader.set(key, reader)
    } else {
      throw new YingError(`没有找到配置文件：${key}`)
    }
  }
  return reader
}
