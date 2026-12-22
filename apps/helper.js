import path from 'path'
import {cfg, _paths} from "#ying.platform";
import {sendToMaster} from '#ying.utils'

export class YingHelp extends plugin {

  constructor(e) {
    super({
      name: '荧后台帮助',
      dsc: '荧后台帮助',
      event: 'message',
      priority: 100,
      rule: [
        {
          // 「荧」旧名保留兼容
          reg: '^#?(荧后台|荧)(帮助|菜单|说明|功能|指令|命令|使用说明|help)$',
          fnc: 'getHelp',
          permission: 'master',
        },
        // 可通过`#荧后台重启`重载`guoba.support.js`（兼容协议文件名）
        {
          reg: '^#?(荧后台|荧)重启$',
          fnc: 'restart',
          permission: 'master',
        },
      ],
    })
  }

  async init() {
    // 引导用户进行配置
    this.firstGuide()

  }

  async getHelp() {
    let msg = [
      '荧后台帮助：\n' +
      'https://github.com/xing1125/YingPanel'
    ]

    if(this.e?.platform) {
      msg.push('[请在后台查看地址]')
      for(const item of msg){
        console.log(item)
        this.e.reply(item)
      }
      return 
    }

    return this.e.reply(msg)
  }

  async restart() {
    if (Ying && Ying.reload) {
      const r = await Ying.reload()
      // 共享端口模式下 reload 会拦截：热重载会关掉 Bot 主 server，必须完整重启
      if (r && r.shared) return this.e.reply('当前为共享端口模式，不支持热重载。请重启 Bot 使改动生效')
      return this.e.reply('荧后台重启成功~')
    } else {
      return this.e.reply('奇怪，服务似乎并没有启动……')
    }
  }

  // 首次安装荧时的引导
  async firstGuide() {
    if (!cfg.get('base.guide')) {
      return
    }
    cfg.set('base.guide', false)
    sendToMaster([
      segment.image(path.join(_paths.pluginResources, 'images/help.jpg'))
    ])
  }

}
