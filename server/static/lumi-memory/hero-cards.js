/* ============================================================
   记忆体检 · 指标模块卡（2026-12-02）
   用户要求：一个数据一个独立模块，不要 8 个数字堆一张卡。
   做法：外挂读 .mt-fig 的现成文本（只读快照），拆成
         卡头(指标名) / 主体(数值+单位) / 卡脚(说明)，生成 8 张独立卡。
   不动打包 JS / VNode：原节点 display:none 保留，新卡另插一层。
   幂等 + 轮询，重复执行不会叠卡。
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiHeroCards) return
  window.__lumiHeroCards = {}

  var GROUPS = [
    { name: '记忆覆盖', from: 0, to: 3, cls: 'is-cover' },
    { name: '原话证据', from: 4, to: 7, cls: 'is-evidence' }
  ]

  function el (tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }

  function hero () { var e = document.querySelector('.mt-hero'); return e && e.isConnected ? e : null }
  function figsHost () { var e = document.querySelector('.mt-hero .mt-figs'); return e && e.isConnected ? e : null }

  // 拆 label："有记忆的人 · 22 / 66" → name / detail
  function splitLabel (s) {
    var parts = String(s || '').split(/\s*·\s*/)
    if (parts.length < 2) return { name: String(s || '').trim(), detail: '' }
    return { name: parts[0].trim(), detail: parts.slice(1).join(' · ').trim() }
  }

  function buildCards () {
    var host = figsHost()
    if (!host || host.querySelector('[data-hc]')) return false

    var raw = [].slice.call(host.querySelectorAll('.mt-fig'))
    if (raw.length < 8) return false

    var wrap = el('div', 'hc-wrap')
    wrap.setAttribute('data-hc', '1')

    // 把原标题移进来当模块面板标题，避免它留在 582px 的窄 div 里跟铺开的卡错位
    var kick = document.querySelector('.mt-hero .mt-kick')
    if (kick) { kick.setAttribute('data-hc-kick', '1'); wrap.append(kick) }

    // 先把每组的原始数值读出来，供计数类做「相对本组最大值」的迷你条
    var meta = raw.map(function (f) {
      var b = f.querySelector('b')
      var em = b && b.querySelector('em')
      var unit = em ? em.textContent.trim() : ''
      var num = b ? b.textContent.replace(unit, '').trim() : ''
      var v = parseFloat(num.replace(/,/g, ''))
      return { unit: unit, num: num, v: isFinite(v) ? v : 0, lab: splitLabel(f.querySelector('span') ? f.querySelector('span').textContent : '') }
    })

    GROUPS.forEach(function (g) {
      var sec = el('section', 'hc-group ' + g.cls)
      sec.append(el('div', 'hc-group__title', g.name))
      var grid = el('div', 'hc-grid')
      for (var i = g.from; i <= g.to && i < raw.length; i++) {
        var m = meta[i]
        var unit = m.unit
        var num = m.num
        var lab = m.lab
        var card = el('article', 'hc-card')
        card.append(el('div', 'hc-card__name', lab.name))
        var val = el('div', 'hc-card__value')
        val.append(el('span', 'hc-card__num', num))
        if (unit) val.append(el('span', 'hc-card__unit', unit))
        card.append(val)
        // 进度条只给百分比类（有明确 0-100 语义，真实值）。
        // 计数类量纲不同（条/群/天混在一起），相对比例会误导，不画。
        if (unit === '%') {
          var pct = Math.min(100, Math.max(0, m.v))
          var bar = el('div', 'hc-card__bar')
          var fill = el('div', 'hc-card__bar-fill is-pct')
          fill.style.width = pct + '%'
          bar.append(fill)
          card.append(bar)
        }
        if (lab.detail) card.append(el('div', 'hc-card__detail', lab.detail))
        grid.append(card)
      }
      sec.append(grid)
      wrap.append(sec)
    })

    // 关键：插到 .mt-hero__in 层，不要留在包 kick+figs 的匿名 div 里——
    // 那个 div 是普通 block、宽度被原 figs 撑成 ~582px，会把模块卡挤在中间。
    var inHost = document.querySelector('.mt-hero .mt-hero__in')
    var target = inHost || host.parentNode
    // 护栏：Vue 卸载/重渲染瞬间 target 可能已脱离文档，insertBefore 会炸
    if (!target || !target.isConnected) return false
    target.insertBefore(wrap, target.firstChild)

    // 解读卡移到模块卡下方通栏：让 8 张卡占满宽度、每张更大
    var note = document.querySelector('.mt-hero .mt-hero__note')
    if (note) {
      note.setAttribute('data-hc-note', '1')
      wrap.append(note)   // 从 .mt-hero__in 移入 wrap 末尾（静态节点，Vue 不会 patch）
    }

    document.documentElement.classList.add('hc-on')
    return true
  }

  // 轮询等 DOM 齐（跟项目其他外挂一致）
  setInterval(function () {
    if (document.hidden) return
    if (!hero() || !figsHost()) return
    if (!document.documentElement.classList.contains('hc-on')) buildCards()
  }, 400)
})()
