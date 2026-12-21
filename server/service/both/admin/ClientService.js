import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Service } from '#ying.framework'

/**
 * ComWeChat 客户端（YunzaiConnector）运行数据服务
 *
 * 只读。采集客户端进程的实时状态 + 客户端日志目录，供面板「运行大屏」tab 使用：
 *   - status()       进程级监控（在线 / 运行时长 / 内存 / 线程 / 句柄 / CPU% / CWeChatRobot 注入）
 *   - listLogs()     客户端日志文件清单
 *   - read()         按级别 / 关键字取尾部条目
 *   - createTail()   文件增长跟随，供 SSE 实时日志流
 *
 * 客户端目录默认 D:\yunzai-yingbot\ComWeChat-Client-v0.0.8，可用环境变量
 * COMWECHAT_CLIENT_DIR 覆盖（部署机若换了路径）。
 */

const DEFAULT_CLIENT_DIR = 'D:/yunzai-yingbot/ComWeChat-Client-v0.0.8'
const PROC_NAME = 'YunzaiConnector'
const INJECT_NAME = 'CWeChatRobot'
const MAX_WINDOW = 1.5 * 1024 * 1024
const TAIL_POLL_MS = 500

const LEVEL_ALIAS = {
  I: 'INFO', INFO: 'INFO', SUCCESS: 'INFO', MARK: 'INFO',
  W: 'WARN', WARN: 'WARN', WARNING: 'WARN',
  E: 'ERROR', ERRO: 'ERROR', ERROR: 'ERROR', F: 'FATAL', FATAL: 'FATAL',
  D: 'DEBUG', DEBU: 'DEBUG', DEBUG: 'DEBUG',
  T: 'TRACE', TRAC: 'TRACE',
}

function normLevel(raw) {
  const k = String(raw || '').toUpperCase()
  return LEVEL_ALIAS[k] || 'INFO'
}

export class ClientService extends Service {

  constructor(app) {
    super(app)
    this.clientDir = process.env.COMWECHAT_CLIENT_DIR
      ? path.resolve(process.env.COMWECHAT_CLIENT_DIR)
      : DEFAULT_CLIENT_DIR
    this.logDir = path.join(this.clientDir, 'log')
  }

  /* ----------------------------------------------------- 进程级监控 */

  status() {
    // PowerShell：取进程快照 → 睡眠 500ms → 再取一次，用 CPU（累计秒）差值算瞬时占用率。
    // 全程只用到 Get-Process / Get-CimInstance，Windows 自带、无需额外依赖。
    const psScript = `
$p = Get-Process -Name ${PROC_NAME} -ErrorAction SilentlyContinue | Select-Object -First 1
$cw = Get-Process -Name ${INJECT_NAME} -ErrorAction SilentlyContinue | Select-Object -First 1
$out = @{running=$false; cwechatRunning=$false}
if ($p) {
  $cpu0 = $p.CPU
  Start-Sleep -Milliseconds 500
  $p2 = Get-Process -Name ${PROC_NAME} -ErrorAction SilentlyContinue | Select-Object -First 1
  $cpu1 = $p2.CPU
  $cores = (Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
  $cpuPct = if ($cores -gt 0) { [math]::Round(($cpu1 - $cpu0) / (0.5 * $cores) * 100, 1) } else { $null }
  $out.running = $true
  $out.pid = $p.Id
  $out.name = $p.Name
  $out.startedAt = ($p.StartTime).ToUniversalTime().ToString('o')
  $out.uptimeMs = [int64]((Get-Date) - $p.StartTime).TotalMilliseconds
  $out.memRssBytes = $p.WorkingSet
  $out.memVirtualBytes = $p.VirtualMemorySize
  $out.threads = $p.Threads.Count
  $out.handles = $p.HandleCount
  $out.cpuPercent = $cpuPct
  $out.cpuCores = $cores
}
if ($cw) { $out.cwechatRunning = $true; $out.cwechatPid = $cw.Id }
$out | ConvertTo-Json -Compress
`
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { encoding: 'utf8', timeout: 9000, windowsHide: true },
      )
      const data = JSON.parse(out.trim())
      data.clientDir = this.clientDir
      data.logDir = this.logDir
      return data
    } catch (e) {
      // 进程不存在 / PowerShell 不可用：返回离线态，不抛错（面板要能优雅显示「未运行」）
      return {
        running: false,
        cwechatRunning: false,
        error: e?.message || String(e),
        clientDir: this.clientDir,
        logDir: this.logDir,
      }
    }
  }

  /* ----------------------------------------------------- 日志清单 */

  listLogs() {
    const dir = this.logDir
    const files = []
    const walk = (sub, kind) => {
      const base = sub ? path.join(dir, sub) : dir
      let names = []
      try {
        names = fs.readdirSync(base)
      } catch {
        return
      }
      for (const n of names) {
        if (n === '.' || n === '..') continue
        const abs = path.join(base, n)
        let st
        try {
          st = fs.statSync(abs)
        } catch {
          continue
        }
        if (st.isFile()) {
          files.push({
            file: sub ? `${sub}/${n}` : n,
            name: n,
            kind: sub || 'run',
            size: st.size,
            mtime: st.mtimeMs,
          })
        } else if (st.isDirectory() && !sub) {
          walk(n, n) // 仅一层（debug / error / info）
        }
      }
    }
    walk('', 'run')
    files.sort((a, b) => b.mtime - a.mtime)
    return { dir, files, total: files.length }
  }

  /* ----------------------------------------------------- 解析 / 读取 */

  /** 解析相对「客户端日志目录」的文件路径，防目录穿越 */
  _resolve(file) {
    if (!file) throw new Error('file 不能为空')
    const abs = path.resolve(this.logDir, file)
    const rel = path.relative(this.logDir, abs)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('非法文件路径')
    }
    return abs
  }

  _parseLine(line) {
    // 1) glog: [IWEF]yyyymmdd hh:mm:ss.uuuuuu threadid file:line] msg
    const g = /^\[([IWEF])\]\d{8} \d{2}:\d{2}:\d{2}/.exec(line)
    if (g) {
      return { level: normLevel(g[1]), text: line }
    }
    // 2) 方括号级别: [INFO] / [SUCCESS] / [WARNING] / [ERROR]
    const b = /^\[([A-Za-z]{3,8})\]/.exec(line)
    if (b) {
      return { level: normLevel(b[1]), text: line }
    }
    return { level: 'INFO', text: line }
  }

  _match(e, level, q) {
    if (level && level !== 'ALL' && e.level !== level) return false
    if (q && !e.text.toLowerCase().includes(String(q).toLowerCase())) return false
    return true
  }

  read(opts = {}) {
    const file = String(opts.file || '')
    const level = opts.level ? String(opts.level) : ''
    const q = opts.q ? String(opts.q) : ''
    const lines = Number(opts.lines) || 300
    const abs = this._resolve(file)
    const st = fs.statSync(abs)
    const window = Math.min(st.size, MAX_WINDOW)
    const fd = fs.openSync(abs, 'r')
    const buf = Buffer.alloc(window)
    fs.readSync(fd, buf, 0, window, st.size - window)
    fs.closeSync(fd)
    const text = buf.toString('utf8')
    const start = text.indexOf('\n') + 1
    const body = start > 0 ? text.slice(start) : text
    const rawLines = body.split(/\r?\n/).filter(Boolean)
    const tail = rawLines.slice(-lines)
    const entries = []
    for (const l of tail) {
      const e = this._parseLine(l)
      if (this._match(e, level, q)) entries.push(e)
    }
    return { file, size: st.size, count: entries.length, entries }
  }

  /* ----------------------------------------------------- 实时跟随 */

  createTail(file, opts = {}, cbs = {}) {
    const abs = this._resolve(file)
    let offset = (() => {
      try {
        return fs.statSync(abs).size
      } catch {
        return 0
      }
    })()
    let partial = ''
    const level = opts.level ? String(opts.level) : ''
    const q = opts.q ? String(opts.q) : ''

    const timer = setInterval(() => {
      let st
      try {
        st = fs.statSync(abs)
      } catch {
        return
      }
      if (st.size < offset) {
        // 被清空 / 轮转
        offset = 0
        partial = ''
        cbs.onReset && cbs.onReset()
        return
      }
      if (st.size > offset) {
        const len = st.size - offset
        const fd = fs.openSync(abs, 'r')
        const buf = Buffer.alloc(len)
        try {
          fs.readSync(fd, buf, 0, len, offset)
        } finally {
          fs.closeSync(fd)
        }
        offset = st.size
        const text = partial + buf.toString('utf8')
        const parts = text.split(/\r?\n/)
        partial = parts.pop() || ''
        const entries = []
        for (const l of parts) {
          if (!l) continue
          const e = this._parseLine(l)
          if (this._match(e, level, q)) entries.push(e)
        }
        if (entries.length && cbs.onEntries) cbs.onEntries(entries)
      }
    }, TAIL_POLL_MS)

    return { stop() { clearInterval(timer) } }
  }

  validateFile(file) {
    const abs = this._resolve(file)
    fs.accessSync(abs, fs.constants.R_OK)
    return abs
  }
}
