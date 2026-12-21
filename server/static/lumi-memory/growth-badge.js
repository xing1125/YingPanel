/* ============================================================
   学习成长徽标条（2026-12-05）
   位置：记忆页「体检」tab（默认 tab）的 MemoryHero 之后——
   她这几天新长的学习机制（差分原则 / 压扁记忆 / 老话题 / 网络自学）
   不能只藏在「对话质量」子页里，第一眼就该看见她在学习。
   数据源：quality API（与 quality.html 同一份，只读）。
   纪律（防重犯清单 2b）：轮询等节点 + painting 并发锁 + paint 前清
   自己的节点（幂等）；失败静默——徽标不该挡主界面。
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiGrowthBadge) return
  window.__lumiGrowthBadge = { painting: false, timer: null }

  var TOKEN_KEY = 'LUMI__TOKEN__PLAIN'
  var MARK = 'data-growth-badge'

  function el (tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }
  function seg (label, items) {
    var s = el('div', 'gb-seg')
    s.append(el('span', 'gb-seg__label', label))
    for (var i = 0; i < items.length; i++) {
      var it = items[i]
      if (!it) continue
      var tag = el('span', 'gb-tag' + (it.cls ? ' ' + it.cls : ''), it.text)
      if (it.title) tag.title = it.title
      s.append(tag)
    }
    return s
  }

  function paint (heroEl, d) {
    // 幂等：先清自己的节点再插，重复 fetch 不会叠条
    var old = heroEl.parentElement && heroEl.parentElement.querySelector('[' + MARK + ']')
    if (old) old.remove()
    var L = (d && d.learn) || {}
    var lp = Array.isArray(L.principles) ? L.principles : []
    var le = Array.isArray(L.experiences) ? L.experiences : []
    var lm = (L.metrics && typeof L.metrics === 'object') ? L.metrics : {}
    var profs = Array.isArray(d.profiles) ? d.profiles : []
    var squashed = 0
    var oldTopics = 0
    for (var i = 0; i < profs.length; i++) {
      squashed += Number(profs[i].squashed) || 0
      var ts = profs[i].topics || []
      for (var j = 0; j < ts.length; j++) if (ts[j].old) oldTopics++
    }
    var NI = (d.net && typeof d.net === 'object') ? d.net : {}
    var nItems = Array.isArray(NI.items) ? NI.items : []
    var nActive = 0
    for (var k = 0; k < nItems.length; k++) if (nItems[k].status === 'active') nActive++

    var bar = el('div', 'gb-bar')
    bar.setAttribute(MARK, '1')
    bar.append(el('span', 'gb-title', '她在学习'))
    bar.append(seg('表达', [
      { text: '原则 ' + lp.length, cls: lp.length ? 'is-ok' : '', title: lp.length ? lp.map(function (p) { return p.rule }).join('、') : '还没压成原则' },
      { text: '经验 ' + le.length, title: '从被改掉的稿子里学来的单次经验' },
      { text: '改稿率 ' + (lm.turns ? Math.round((Number(lm.edited) || 0) / lm.turns * 100) : 0) + '%' }
    ]))
    bar.append(seg('记忆', [
      { text: '压着 ' + squashed, cls: squashed ? 'is-warn' : '', title: '立住过但很久没提——注入变「大概记得」，被提起自动解压' },
      { text: '老话题 ' + oldTopics, cls: oldTopics ? 'is-ok' : '', title: '同类事实 ≥3 条——她能自然说「你们老聊这个」' }
    ]))
    bar.append(seg('网上自学', [
      { text: '学来 ' + nItems.length, cls: nItems.length ? 'is-ok' : '', title: '从刷到的视频里提炼的说法' },
      { text: '转正 ' + nActive, title: '用出去没被改才转正' }
    ]))
    if (heroEl.nextSibling) heroEl.parentElement.insertBefore(bar, heroEl.nextSibling)
    else heroEl.parentElement.append(bar)
  }

  function tick () {
    var heroEl = document.querySelector('.mt-hero')
    if (!heroEl || !heroEl.isConnected) return
    if (heroEl.parentElement && heroEl.parentElement.querySelector('[' + MARK + ']')) {
      // 已有徽标：不重复 fetch（节点在就视为完成，靠切页重进刷新）
      return
    }
    if (window.__lumiGrowthBadge.painting) return
    window.__lumiGrowthBadge.painting = true

    var token = ''
    try { token = localStorage.getItem(TOKEN_KEY) || '' } catch (e) { token = '' }
    fetch('/guoba/api/admin/lumi/memory/quality', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: token ? { 'guoba-access-token': token } : {}
    }).then(function (r) { return r.json() }).then(function (json) {
      var d = (json && (json.result || json.data)) || null
      if (d) paint(heroEl, d)
    }).catch(function () { /* 拉不到就静默，别挡主界面 */ }).finally(function () {
      window.__lumiGrowthBadge.painting = false
    })
  }

  function loop () {
    try { tick() } catch (e) { /* 静默 */ }
    window.__lumiGrowthBadge.timer = setTimeout(loop, 800)
  }
  loop()
})()
