import chalk from 'chalk';
import {autowired, Result} from '#ying.framework';
import {ApiController} from '#ying.platform'

export class LoginController extends ApiController {

  loginService = autowired('loginService')

  constructor(yingApp) {
    super('', yingApp)
  }

  registerRouters() {
    this.post('/login', this.login)
    this.post('/logout', this.logout)
    // 主人快速登录
    this.post('/login/quick', this.quickLogin)
    // 前端验证码登录
    this.post('/login/code/request', this.codeLoginRequest)
    this.post('/login/code/check', this.codeLoginCheck)
  }

  async login(req) {
    const {username, password} = req.body || {}
    if (!username || !password) {
      return Result.error('请输入用户名和密码')
    }
    // IP 用于登录限流计数，必须不可伪造：
    // 只有「同机反代」（socket 对端是本机回环）才信任 X-Forwarded-For，
    // 否则任何人加一个 XFF 头就能换 IP，把 20 次/10 分钟的 IP 维度限流绕过去。
    const socketIp = (req.socket?.remoteAddress || '').toString()
    const isLocalPeer = /^(::1|::ffff:127\.|127\.)/.test(socketIp)
    const xff = req.headers?.['x-forwarded-for']
    const ip = (isLocalPeer && xff ? String(xff).split(',')[0].trim() : socketIp)
    const ua = req.headers?.['user-agent'] || ''
    const res = await this.loginService.passwordLogin({username, password, ip, ua})
    if (res.ok) {
      logger.mark(`[荧] 账号 ${username} 登录成功`)
      return Result.ok({token: res.token, user: res.user})
    }
    return Result.error(res.reason || '用户名或密码错误')
  }

  async logout(req) {
    let {token} = req.body
    this.loginService.logout(token)
    return Result.ok('注销成功')
  }

  async quickLogin(req) {
    let {code} = req.body
    return Result.ok(await this.loginService.getQuickLogin(code))
  }

  async codeLoginRequest() {
    const code = await this.loginService.codeLoginRequest()
    if (code) {
      logger.mark('[荧] '
        + chalk.yellow('您正在请求验证码登录，若没有输出验证码，请将日志级别调整为 ')
        + chalk.green('info')
        + chalk.yellow(' 或以上')
      )
      logger.info('#'.repeat(54))
      logger.info('# ' + chalk.green('[荧] 验证码登录请求') + '                             #')
      logger.info('# 您的登录验证码为: ' + chalk.yellow(code) + '                 #')
      logger.info('# 验证码五分钟内有效且失效前不会再次打印，请尽快输入 #')
      logger.info('# ' + chalk.red('若非本人操作请忽略并考虑是否泄露了登录地址') + '         #')
      logger.info('#'.repeat(54))
      return Result.ok({}, 'code generated')
    }
    return Result.error('code generate failed')
  }

  async codeLoginCheck(req) {
    let {code} = req.body
    code = typeof code === 'string' ? code.trim() : code
    const token = await this.loginService.codeLoginCheck(code)
    if (token) {
      logger.mark('[荧] 验证码登录成功')
      return Result.ok({token})
    }
    return Result.error('验证码错误或已失效')
  }

}
