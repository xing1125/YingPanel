import {Constant} from '#ying.platform'

/**
 * 板块 WebSocket —— 走 TRSS 的 WebSocket 处理器注册机制（不再裸挂 upgrade）
 *
 * 背景：TRSS 的 Bot.server 上已有 upgrade 监听器（lib/bot.js wsConnect），
 * 它取 URL 第一段作为处理器名去 Bot.wsf 里找，找不到就 404 并 destroy socket。
 * 裸挂 server.on('upgrade') 根本没机会执行（实测 404 + 日志「WebSocket 处理器 guoba 不存在」）。
 *
 * 所以：注册 Bot.wsf['guoba'] 处理器，TRSS 完成握手后把已建立的 ws 传进来，
 * 我们只管消息收发。URL 形如 /guoba/api/admin/boards/socket（第一段 guoba 命中）。
 *
 * 非 TRSS 环境（独立启动荧）没有 Bot.wsf，退回裸 upgrade 方式。
 */

export function mountBoardSocket(server, realtimeService) {
  const route = '/guoba/api/admin/boards/socket'

  function handleConn(ws, req) {
    let url
    try { url = new URL(req.url, 'http://localhost') } catch { return }
    // 只处理板块 socket，其他 /guoba/... 连接（如适配器）不碰
    if (!url.pathname.startsWith(route)) return

    const token = url.searchParams.get('token') || ''
    const topicRaw = url.searchParams.get('topic') || ''
    const topics = topicRaw.split(',').map((s) => s.trim()).filter(Boolean)

    // 复用已建立的 ws，先做 token 校验；不过就关掉
    Promise.resolve(realtimeService.validateToken(token)).then((ok) => {
      if (!ok) {
        try { ws.close(1008, 'unauthorized') } catch {}
        return
      }
      const id = realtimeService.addWs(ws, topics)
      if (!id) return // 连接数已满，addWs 内部已关闭
      try { ws.send(JSON.stringify({type: 'open', id, topics, ts: Date.now()})) } catch {}

      ws.on('message', (raw) => {
        let msg
        try { msg = JSON.parse(raw.toString()) } catch { return }
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'subscribe') {
          // 只接受格式合法的 topic，避免注入系统频道
          const safeTopics = (Array.isArray(msg.topics) ? msg.topics : [])
            .filter((t) => typeof t === 'string' && /^[a-zA-Z0-9_.*-]{1,80}$/.test(t))
          realtimeService.subscribeWs(id, safeTopics)
          try { ws.send(JSON.stringify({type: 'subscribed', topics: safeTopics})) } catch {}
        } else if (msg.type === 'ping') {
          try { ws.send(JSON.stringify({type: 'pong', ts: Date.now()})) } catch {}
        } else if (msg.type === 'publish') {
          // 客户端只能往白名单前缀推事件，禁止伪造系统/业务频道
          if (typeof realtimeService.canClientPublish === 'function' && !realtimeService.canClientPublish(msg.topic)) {
            try { ws.send(JSON.stringify({type: 'error', message: 'topic 不被允许发布'})) } catch {}
            return
          }
          realtimeService.publish(msg.topic, msg.payload)
        }
      })
      ws.on('close', () => realtimeService.removeWs(id))
      ws.on('error', () => realtimeService.removeWs(id))
    })
  }

  // TRSS：注册到 Bot.wsf['guoba']（幂等，避免重复加载时叠处理器）
  if (typeof Bot !== 'undefined' && Bot && Bot.wsf) {
    if (!Array.isArray(Bot.wsf.guoba)) Bot.wsf.guoba = []
    if (!Bot.wsf.guoba.includes(handleConn)) {
      Bot.wsf.guoba.push(handleConn)
      Bot.wsf.__boardHandler = handleConn
      logger?.mark?.('[Boards] WebSocket 已注册到 TRSS wsf.guoba')
    }
    return handleConn
  }

  // 非 TRSS：裸 upgrade（荧独立运行）
  if (!server || typeof server.on !== 'function') {
    logger?.warn?.('[Boards] 没有可用 server，WebSocket 未挂载')
    return null
  }
  if (server.__boardWss) return server.__boardWss
  // 动态 import ws，避免影响独立模式的加载
  return import('ws').then(({WebSocketServer}) => {
    const wss = new WebSocketServer({noServer: true, maxPayload: 256 * 1024})
    server.__boardWss = wss
    server.on('upgrade', (req, socket, head) => {
      let pathname = ''
      try { pathname = new URL(req.url, 'http://localhost').pathname } catch { return }
      if (pathname !== route && pathname !== route + '/') return
      const token = new URL(req.url, 'http://localhost').searchParams.get('token') || ''
      Promise.resolve(realtimeService.validateToken(token)).then((ok) => {
        if (!ok) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        wss.handleUpgrade(req, socket, head, (ws) => handleConn(ws, req))
      })
    })
    logger?.mark?.('[Boards] WebSocket 已挂载到独立 server')
    return wss
  }).catch((e) => {
    logger?.warn?.(`[Boards] 独立模式 WS 挂载失败：${e.message}`)
    return null
  })
}
