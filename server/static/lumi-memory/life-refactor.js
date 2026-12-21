/* ============================================================
   生活页整体重构（2026-12-02）
   用户要求：重新设计排版/卡片，回退被淡化的时间轴，视频按来源分两栏。
   后端 narrative.js 已改为「B站6 + 抖音6」共 12 条。
   做法：外挂 DOM 重排 + CSS，不动打包 LifeTab JS / VNode。
   幂等 + 轮询（沿用 hero-cards 套路）。
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiLifeRefactor) return
  window.__lumiLifeRefactor = {}

  function el (tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }
  function life () { var e = document.querySelector('.life'); return e && e.isConnected ? e : null }
  function wband () { return life() ? life().querySelector('.wband') : null }
  function wlist () { return wband() ? wband().querySelector('.wband__list') : null }

  // ── 1. 视频按来源分两栏（不删原卡片，移动到分组容器） ──
  function splitWatch () {
    var list = wlist()
    if (!list) return false
    var cards = [].slice.call(list.querySelectorAll('.wcard'))
    if (!cards.length) return false

    // 固定三行：B站 → 抖音 → 微博（其他来源若出现也兜底成一行）
    var groups = [
      { key: 'bilibili', name: 'B站', cls: 'is-bili', re: /B站|bili/i },
      { key: 'douyin', name: '抖音', cls: 'is-douyin', re: /抖音|douyin/i },
      { key: 'weibo', name: '微博', cls: 'is-weibo', re: /微博|weibo/i },
      { key: 'other', name: '其他', cls: 'is-other', re: null }
    ]
    var buckets = {}
    cards.forEach(function (c) {
      var srcEl = c.querySelector('.wcard__src')
      var t = srcEl ? srcEl.textContent.trim() : ''
      var g = null
      for (var gi = 0; gi < groups.length; gi++) {
        if (groups[gi].re && groups[gi].re.test(t)) { g = groups[gi]; break }
      }
      if (!g) g = groups[3]
      var k = g.key
      ;(buckets[k] || (buckets[k] = [])).push(c)
    })

    var frag = document.createDocumentFragment()
    groups.forEach(function (g) {
      var mine = buckets[g.key] || []
      if (g.key === 'other' && !mine.length) return // 其他行只在真有陌生来源时出现
      var sec = list.querySelector(':scope > [data-lr-group="' + g.key + '"]')
      if (!sec) {
        if (list.querySelector('[data-lr-created]') && g.key !== 'other') { /* 复用下面的已有节点逻辑 */ }
        sec = el('section', 'lr-wgroup ' + g.cls)
        sec.setAttribute('data-lr-group', g.key)
        var hd = el('div', 'lr-wgroup__hd')
        hd.append(el('b', '', g.name), el('span', '', ''))
        sec.append(hd)
        sec.append(el('div', 'lr-wgroup__grid'))
        frag.append(sec)
      }
      var hd2 = sec.querySelector('.lr-wgroup__hd')
      var cnt = hd2 && hd2.querySelector('span')
      var want = mine.length + ' 条'
      if (cnt && cnt.textContent !== want) cnt.textContent = want
      var grid = sec.querySelector('.lr-wgroup__grid')
      if (!grid) return
      // 归位：已在目标格的不动；其余 append 移动（保留 Vue 事件）
      mine.forEach(function (c) {
        if (c.parentElement !== grid) grid.append(c)
        var srcEl = c.querySelector('.wcard__src')
        if (g.key === 'weibo' && srcEl && /weibo/i.test(srcEl.textContent)) srcEl.textContent = '微博'
        if (g.key === 'weibo') {
          var go = c.querySelector('.wcard__go')
          if (go && /原片/.test(go.textContent)) go.textContent = '原文 ↗'
        }
      })
      // 空行占位
      var ph = grid.querySelector('.lr-wempty')
      if (!mine.length) {
        if (!ph) { ph = el('div', 'lr-wempty', '今天没刷到这一条线'); grid.append(ph) }
      } else if (ph) ph.remove()
    })
    // 护栏：Vue 卸载瞬间 list 可能已脱离文档
    if (!list || !list.isConnected) return false
    if (frag.childNodes.length) list.append(frag)
    document.documentElement.classList.add('lr-on')
    return true
  }

  // 侧栏网格：纯 CSS 对 .side__cards 做 2 列即可。
  // 之前用 JS 套了一层 .lr-side-grid → 双重 grid 嵌套，卡片被压成半宽、右侧空白（已撤销）。

  // ── 填补左栏空白：左时间轴 712px / 右侧栏 1372px，左下 660px 空白。
  // 把右侧三张内容最长的卡（世界怎么回的/以前的你/兴趣）移到 life__body 第二行第一列
  // （2 列 grid，新子项自动落第二行左列 = 时间轴正下方，宽 1056px）。
  function balanceColumns () {
    var body = life() && life().querySelector('.life__body')
    if (!body || body.querySelector('[data-lr-extra]')) return
    var holder = body.querySelector('.side__cards')
    if (!holder) return
    var cards = [].slice.call(holder.children)
    var pick = []
    cards.forEach(function (c) {
      var t = c.textContent || ''
      if (/^世界怎么回的/.test(t.trim()) || /^以前的你/.test(t.trim()) || /^兴趣/.test(t.trim())) pick.push(c)
    })
    if (pick.length < 3) return
    var extra = el('div', 'lr-left-extra')
    extra.setAttribute('data-lr-extra', '1')
    if (!body || !body.isConnected) return
    pick.forEach(function (c) { extra.append(c) })
    body.append(extra)   // grid 自动放第二行第一列
  }

  // ── 时间轴行距归一（2026-12-03）──
  // .row 是 position:absolute + inline top，按时间比例排。两个问题一起出现：
  //   ① 行卡加了内边距后高 61px，13:50→15:10 只隔 46px → 两张卡直接压在一起；
  //   ② 15:55→21:15 按比例算出 ~190px，中间空一大片。
  // 做法：顺序扫一遍，把每行的 top 夹在 [上一行底+MIN, 上一行底+MAX] 之间。
  //   近的不会压、远的不留白，先后顺序仍然由时间决定；轨道高度跟着内容收紧。
  //   轴上的 tick / cap / nowline 是独立定位的时间刻度，不受影响。
  var ROW_MIN_GAP = 14
  var ROW_MAX_GAP = 72
  function normalizeRows () {
    var track = life() && life().querySelector('.tl__track')
    if (!track) return
    var rows = [].slice.call(track.children).filter(function (n) {
      return n.classList && n.classList.contains('row')
    })
    if (rows.length < 2) return
    rows.sort(function (a, b) { return a.offsetTop - b.offsetTop })
    var prevBottom = -1e9
    var moved = false
    rows.forEach(function (r) {
      var top = r.offsetTop
      var want = top
      if (prevBottom > -1e8) {
        var lo = prevBottom + ROW_MIN_GAP
        var hi = prevBottom + ROW_MAX_GAP
        if (top < lo) want = lo
        else if (top > hi) want = hi
      }
      want = Math.round(want)
      if (Math.abs(want - top) > 0.5) {
        var cur = parseFloat(r.style.top)
        if (!(Math.abs(cur - want) < 0.5)) { r.style.top = want + 'px'; moved = true }
        top = want
      }
      prevBottom = top + r.offsetHeight
    })
    if (moved) {
      // 行距收紧后轨道要跟着变，否则底部留一大截空
      var last = rows[rows.length - 1]
      var need = last.offsetTop + last.offsetHeight + 10
      if (Math.abs(track.offsetHeight - need) > 1) track.style.height = need + 'px'
    }
  }

  // 轮询等 DOM 齐（跟其他外挂一致，不靠 MutationObserver）
  setInterval(function () {
    if (document.hidden) return
    if (!life() || !wlist()) return
    document.documentElement.classList.add('lr-on')
    splitWatch()
    balanceColumns()
    normalizeRows()
  }, 400)
})()
