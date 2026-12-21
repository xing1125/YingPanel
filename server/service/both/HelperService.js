import path from 'path'
import net from 'net'
import dns from 'dns/promises'
import fetch from 'node-fetch'
import {Result, Service, YingError} from '#ying.framework';
import {_paths} from '#ying.platform'
import {readJson} from '#ying.utils'

/** 判断解析出的 IP 是否属于内网/回环/保留地址（SSRF 防护） */
function isPrivateIp(ip) {
  const v = String(ip || '').replace(/^\[|\]$/g, '').toLowerCase()
  // IPv6：回环、未指定、链路本地、IPv4 映射
  if (v === '::1' || v === '::' || v === '0:0:0:0:0:0:0:0' || v.startsWith('fe80:') || v.startsWith('fc') || v.startsWith('fd')) return true
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isPrivateIp(mapped[1])
  if (v.includes(':') && net.isIPv6(v)) return true // 其余 IPv6 一律视为不可信，转发放宽成本太高
  if (!net.isIPv4(v)) return true // 解析不出标准 IP，拒绝
  const parts = v.split('.').map(Number)
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 169 && b === 254) return true // 链路本地
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  if (a === 192 && b === 0) return true // IETF 协议保留
  if (a === 198 && (b === 18 || b === 19)) return true // 基准测试
  return false
}

/** 解析 hostname 的所有 IP，任一命中内网就拒绝（防 DNS 重绑定 / 十进制 IP 绕过） */
async function assertPublicHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) {
    throw new YingError('禁止访问内部地址', 403)
  }
  // URL 构造器会把 2130706433 / 0x7f000001 归一成 127.0.0.1，这里再兜一层
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new YingError('禁止访问内部地址', 403)
    return
  }
  let addresses
  try {
    addresses = await dns.lookup(h, {all: true})
  } catch {
    throw new YingError('域名解析失败', 400)
  }
  if (!Array.isArray(addresses) || !addresses.length) throw new YingError('域名解析失败', 400)
  for (const {address} of addresses) {
    if (isPrivateIp(address)) throw new YingError('禁止访问内部地址', 403)
  }
}

export default class HelperService extends Service {
  constructor(app) {
    super(app)
  }

  /** 转发请求（公开接口：无 token，必须做严格 SSRF 防护） */
  async transitRequest(req, res) {
    let {url} = req.query
    if (!url) {
      return Result.error('url不能为空', 400)
    }
    url = decodeURIComponent(url)
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      return Result.error('无效的URL', 400)
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return Result.error('仅支持 http/https 协议', 400)
    }
    // DNS 解析后校验真实 IP，挡住域名解析到内网 / 编码 IP 绕过
    try {
      await assertPublicHost(parsed.hostname)
    } catch (e) {
      return Result.error(e.message || '禁止访问内部地址', e.httpStatus || 403)
    }
    for (const [name, value] of Object.entries(req.query)) {
      if (name === 'url') {
        continue
      }
      parsed.searchParams.append(name, value)
    }
    // AbortController 超时（与 node-fetch v2/v3 都兼容，不依赖 timeout 选项）
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 15000)
    let response
    try {
      response = await fetch(parsed.toString(), {
        method: req.method,
        body: req.method === 'GET' ? undefined : req.body,
        // 禁止跟随重定向：3xx 直接回传，避免跳转到内网地址绕过上面的校验
        redirect: 'manual',
        signal: ac.signal,
      })
    } finally {
      clearTimeout(timer)
    }
    // 即便 manual，也再挡一次 Location 头指向内网的响应
    const location = response.headers?.get?.('location')
    if (location) {
      try {
        await assertPublicHost(new URL(location, parsed).hostname)
      } catch {
        return Result.error('禁止重定向到内部地址', 403)
      }
    }
    if (!response.ok) {
      return Result.error('请求失败', response.status)
    }
    for (const [key, value] of response.headers.entries()) {
      // 去掉压缩头
      if (key.toLowerCase() === 'content-encoding') {
        continue
      }
      res.setHeader(key, value)
    }
    let buffer = await response.arrayBuffer()
    buffer = Buffer.from(buffer)
    return buffer
  }

  /** 获取天气（中国天气网） */
  async getWeather(city) {
    let cityCode
    if (/^\d{9}$/.test(city)) {
      cityCode = city
    } else {
      let cityJsonPath = path.join(_paths.pluginResources, 'json/city.json')
      let cityMap = readJson(cityJsonPath)
      cityCode = cityMap[city]
      if (!cityCode) {
        return `城市${city}不存在或不支持`
      }
    }
    let url = `http://www.weather.com.cn/data/cityinfo/${cityCode}.html`
    let response
    try {
      response = await fetch(url)
    } catch (e) {
      logger.error(e)
      throw new YingError('天气接口查询失败，请稍后再试')
    }
    if (response.status !== 200) {
      throw new YingError('天气接口查询失败：' + response.status)
    }
    let res = await response.json()
    // noinspection SpellCheckingInspection
    let {weatherinfo: weatherInfo} = res
    if (weatherInfo) {
      let {city, temp1, temp2, weather} = weatherInfo
      return `${city}今日${weather}，最低温${temp1}，最高温${temp2}`
    } else {
      logger.warn('获取天气数据失败', res)
      throw new YingError('获取天气数据失败，请稍后再试')
    }
  }

  /** 获取天气 */
  async getWeather_old(city) {
    let url = `http://wthrcdn.etouch.cn/weather_mini?city=${city}`
    let response
    try {
      response = await fetch(url)
    } catch (e) {
      throw new YingError('天气接口查询失败，请稍后再试')
    }
    let res = await response.json()
    let {status, data} = res
    if (status === 1000) {
      return data
    } else if (status === 1002) {
      throw new YingError(`城市：${city} 数据不存在`)
    } else {
      logger.warn('获取天气数据失败', res)
      throw new YingError('获取天气数据失败，请稍后再试')
    }
  }

}