import path from 'path'
import {_paths} from "#ying.platform";

const IPluginService = await Ying.GID('#/service/interface/IPluginService.js')

export default class PluginService extends IPluginService {
  constructor(app) {
    super(app)
    this.exclude = [
      'example',
      'genshin',
      'other',
      'system',
    ]
    this.pluginsPath = path.join(_paths.root, 'plugins')
  }
}
