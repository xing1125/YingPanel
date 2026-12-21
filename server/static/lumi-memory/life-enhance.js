/* ============================================================
   生活层增强（2026-12-02）
   不碰 Vue bundle / patchFlag：用原生 DOM 插图。
   三块：①今日主线 ②时间轴分段折叠 ③生活层健康度
   数据来自 /life 的 headline / health 字段（后端算，只读）。

   动态更新：
   - 数据指纹对比，变了才重绘，没变跳过（不无谓重建 DOM）
   - 60s 自动刷新（跟 LifeTab 自己的轮询对齐）
   - 切回生活页立即刷新一次
   - painting 并发锁 + paint 幂等，任何路径下都只有一份
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiLifeEnhance) return

  var TOKEN_KEY = 'LUMI__TOKEN__PLAIN'
  var POLL_MS = 400        // DOM 挂载检测
  var REFRESH_MS = 60000   // 数据刷新
  var lastFingerprint = ''
  var painting = false
  var lastData = null

  function el (tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  function clear () {
    var old = document.querySelectorAll('[data-lfe]')
    for (var i = 0; i < old.length; i++) old[i].remove()
    document.documentElement.classList.remove('lfe-on')
  }

  function ready () {
    // 2026-12-03 护栏：外挂操作的是 Vue 管理的节点。切页/卸载瞬间旧引用可能
    // 已脱离文档，此时 insertBefore(hd.nextSibling) 会抛 "nextSibling of null"。
    var life = document.querySelector('.life')
    var tl = document.querySelector('.tl')
    var side = document.querySelector('.side')
    return !!(life && life.isConnected && tl && tl.isConnected && side && side.isConnected)
  }

  function fetchLife () {
    var token = localStorage.getItem(TOKEN_KEY) || ''
    return fetch('/guoba/api/admin/lumi/life', {
      credentials: 'same-origin', cache: 'no-store',
      headers: token ? { 'guoba-access-token': token } : {}
    }).then(function (r) { return r.ok ? r.json() : null })
      .then(function (j) { return j && j.ok ? (j.result || j.data || {}) : null })
      .catch(function () { return null })
  }

  // 只比对会显示的部分，避免无关字段变动触发重绘
  function fingerprint (data) {
    if (!data) return ''
    return JSON.stringify({ headline: data.headline || null, health: data.health || [] })
  }

  function renderHeadline (life) {
    var hd = document.querySelector('.life__hd')
    if (!hd || !life.headline || life.headline.empty) return
    var box = el('div', 'lfe-headline')
    box.setAttribute('data-lfe', 'headline')
    box.append(el('span', 'lfe-headline__tag', '今天'))
    box.append(el('span', 'lfe-headline__text', life.headline.text))
    // 护栏：hd 可能已在 Vue 重渲染中被换掉，parentNode/nextSibling 不再可靠
    if (!hd || !hd.isConnected || !hd.parentNode) return
    hd.parentNode.insertBefore(box, hd.nextSibling)
  }

  function hhmm (t) {
    if (!t) return '—'
    var d = new Date(Number(t))
    var p = function (n) { return String(n).padStart(2, '0') }
    return p(d.getHours()) + ':' + p(d.getMinutes())
  }

  function renderHealth (life) {
    var side = document.querySelector('.side')
    if (!side || !Array.isArray(life.health) || !life.health.length) return
    var card = el('div', 'lfe-health side__card')
    card.setAttribute('data-lfe', 'health')
    // 原生 LifeTab 的卡片样式是 .side__card[data-v-2368f159] 作用域选择器，
    // 外挂节点必须带上同一个 data-v 才能继承原生 padding/radius/材质。
    card.setAttribute('data-v-2368f159', '')

    // 标题行：标题 + 自动更新标识（更新时间取数据自带 at，随数据刷新）
    var hd = el('div', 'lfe-health__hd')
    hd.append(el('span', 'lfe-health__title', '生活层健康度'))
    var live = el('span', 'lfe-health__live')
    live.append(el('i', 'lfe-health__pulse'))   // 呼吸点：一眼看出"它是活的"
    live.append(el('span', '', '自动 · ' + hhmm(life.at)))
    hd.append(live)
    card.append(hd)

    var bad = life.health.filter(function (x) { return !x.ok }).length
    card.append(el('div', 'lfe-health__sum', bad ? bad + ' 项值得关注' : '各项正常'))
    for (var i = 0; i < life.health.length; i++) {
      var h = life.health[i]
      var row = el('div', 'lfe-health__row')
      row.append(el('span', 'lfe-health__dot ' + (h.ok ? 'is-ok' : 'is-bad')))
      row.append(el('span', 'lfe-health__label', h.label))
      row.append(el('span', 'lfe-health__hint', h.hint))
      card.append(row)
    }
    if (side.isConnected) side.insertBefore(card, side.firstChild)
  }

  function renderFold () {
    var tl = document.querySelector('.tl')
    if (!tl) return
    var head = tl.querySelector('.tl__head')
    if (!head || head.querySelector('.lfe-fold')) return
    var expanded = document.documentElement.classList.contains('lfe-expanded')
    var btn = el('button', 'lfe-fold', expanded ? '只看现在' : '展开全部')
    btn.setAttribute('data-lfe', 'fold')
    btn.type = 'button'
    btn.onclick = function () {
      var on = document.documentElement.classList.toggle('lfe-expanded')
      btn.textContent = on ? '只看现在' : '展开全部'
    }
    head.append(btn)
  }

  // 幂等：先清自己的节点再插；保留折叠状态（lfe-expanded 在 html 上，clear 不碰）
  function paint (data) {
    if (!ready()) return false
    clear()
    document.documentElement.classList.add('lfe-on')
    renderFold()
    renderHeadline(data)
    renderHealth(data)
    return true
  }

  // 数据刷新：指纹没变就不动 DOM；并发锁防止交错重复
  function refresh (force) {
    if (painting || !ready()) return
    painting = true
    fetchLife().then(function (data) {
      painting = false
      if (!data || !ready()) return
      var fp = fingerprint(data)
      if (!force && fp === lastFingerprint) return
      lastData = data
      lastFingerprint = fp
      paint(data)
    })
  }

  // 挂载检测：等 DOM 齐了做首次刷新；离开页面清标记，回来时强制刷新
  var inLife = false
  setInterval(function () {
    if (document.hidden) return
    var now = ready()
    if (!now) {
      if (inLife) { clear(); inLife = false; lastFingerprint = '' }
      return
    }
    if (!inLife) {
      inLife = true
      refresh(true)           // 进入生活页：立即刷新
    }
  }, POLL_MS)

  // 定时刷新：跟 LifeTab 的 60s 轮询对齐
  setInterval(function () { if (!document.hidden && inLife) refresh(false) }, REFRESH_MS)

  // 暴露手动刷新接口（调试/验证用）
  window.__lumiLifeEnhance = { refresh: refresh, fingerprint: fingerprint }

  // 折叠状态变化时只切 class，不重绘（纯 CSS 响应）
})()
