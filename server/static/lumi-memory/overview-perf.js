/* ============================================================
   概览页 · 运行状态卡（2026-12-03）
   数据源：/guoba/api/admin/lumi/live 的 perf 字段（index.js 定时写 perf.json）。
   排查性能不用再手动 cat perf.json。幂等轮询，不碰打包 JS。
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiPerfCard) return
  window.__lumiPerfCard = {}

  function el (tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  var timer = null
  function render (perf, cache) {
    var card = document.querySelector('[data-perf-card]')
    if (!card) return
    var body = card.querySelector('.perf-body')
    if (!perf) { body.textContent = '暂无快照'; return }
    body.innerHTML = ''
    var up = Math.round(Number(perf.at ? (Date.now() - 0) * 0 + perf.uptimeSec || 0 : 0))
    var items = [
      ['CPU', (Number(perf.cpu) || 0).toFixed(1) + '%'],
      ['内存', Math.round(Number(perf.rssMb) || 0) + ' MB'],
      ['堆', Math.round(Number(perf.heapMb) || 0) + ' MB'],
    ]
    items.forEach(function (it) {
      var c = el('div', '')
      c.style.cssText = 'display:flex;flex-direction:column;gap:2px'
      c.append(el('span', 'd', it[0]), el('b', '', it[1]))
      body.append(c)
    })
    // 2026-12-23：模型调用耗时 P95（按 task）。回答慢了还是读空气拦慢了，这里一眼看清。
    var lat = perf.latency && typeof perf.latency === 'object' ? perf.latency : null
    if (lat) {
      Object.keys(lat).slice(0, 4).forEach(function (k) {
        var v = lat[k] || {}
        var c = el('div', '')
        c.style.cssText = 'display:flex;flex-direction:column;gap:2px'
        c.append(el('span', 'd', k + ' P95'), el('b', '', Math.round(Number(v.p95) || 0) + ' ms'))
        c.title = '最近 ' + (Number(v.n) || 0) + ' 次 · P50 ' + Math.round(Number(v.p50) || 0) + ' ms · 最大 ' + Math.round(Number(v.max) || 0) + ' ms'
        body.append(c)
      })
    }
    // 2026-12-23：前缀缓存命中率（端点真返回 cached_tokens 才出现，不估算）
    if (cache && Number(cache.promptTokens) > 0) {
      var cc = el('div', '')
      cc.style.cssText = 'display:flex;flex-direction:column;gap:2px'
      cc.append(el('span', 'd', '前缀缓存'), el('b', '', (Math.round(Number(cache.hitRate) * 1000) / 10) + '%'))
      cc.title = '今日命中 ' + Number(cache.cachedTokens) + ' / 输入 ' + Number(cache.promptTokens) + ' token · 命中 ' + Number(cache.hitCalls) + '/' + Number(cache.calls) + ' 次'
      body.append(cc)
    }
  }

  async function pull () {
    if (document.hidden) return
    try {
      var token = localStorage.getItem('LUMI__TOKEN__PLAIN') || ''
      var res = await fetch('/guoba/api/admin/lumi/live', {
        credentials: 'same-origin', cache: 'no-store',
        headers: token ? { 'guoba-access-token': token } : {}
      })
      var json = await res.json()
      var result = json.result || json.data || {}
      render(result.perf, result.cache)
    } catch { /* 后台没起时静默 */ }
  }

  setInterval(function () {
    if (document.hidden) return
    // 只在概览页挂卡（.lm-live 存在且未挂过）；别的页不拉接口
    var host = document.querySelector('.lm-live')
    if (!host) {
      // 离开概览页就停 15s 轮询，避免后台空跑（2026-12-03）
      if (timer) { clearInterval(timer); timer = null }
      return
    }
    // 护栏：离开概览页后 host 可能是 Vue 已卸载的旧引用，别再往里插
    if (!host || !host.isConnected) {
      if (timer) { clearInterval(timer); timer = null }
      return
    }
    var card = host.querySelector('[data-perf-card]')
    if (!card) {
      card = el('div', 'g-card lm-cd perf-card')
      card.setAttribute('data-perf-card', '1')
      card.style.cssText = 'padding:12px 16px'
      var head = el('div', '')
      head.style.cssText = 'display:flex;align-items:baseline;justify-content:space-between;margin-bottom:8px'
      head.append(el('b', 'nm', '运行状态'), el('span', 'd', 'perf.json · 定时快照'))
      var body = el('div', 'perf-body')
      body.style.cssText = 'display:flex;gap:18px;flex-wrap:wrap;font-size:13px;color:var(--g-text,inherit)'
      card.append(head, body)
      host.append(card)
      // 防泄漏：卡片被 Vue 移除后重挂会走到这里，旧的 interval 必须先清掉，
      // 否则每次页面切换就多一条 15s 轮询（2026-12-03 自检发现）。
      if (timer) { clearInterval(timer); timer = null }
      pull()
      timer = setInterval(pull, 15000)
    }
  }, 800)
})()
