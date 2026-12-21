/* ============================================================
   独立页主题同步（2026-12-02，2026-12-03 改事件驱动）
   问题：theme.css 的深色只跟系统 prefers-color-scheme，后台手动
   切浅色（data-theme=light）时，系统深色的用户会看到深色 iframe。
   做法：同源 iframe 读父页面 html 的 data-theme，同步到本页 html。
   2026-12-03：原来每 400ms 轮询父文档，7 个 iframe 叠加 = 每秒 17 次
   跨框架 DOM 读取，切记忆子页时明显卡顿。改为 MutationObserver，
   父页面属性变化才同步；无父页面（直接打开）时保持系统偏好不变。
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiThemeSync) return
  window.__lumiThemeSync = true

  var last = null
  function apply (theme) {
    if (!theme || theme === last) return
    last = theme
    // 显式设置（不移除）：系统深色下移除属性会让 media 深色规则再次命中，
    // 必须用 data-theme="light" 的更高特异性压过 @media 深色。
    document.documentElement.setAttribute('data-theme', theme)
  }

  try {
    var parentDoc = window.parent && window.parent.document
    if (parentDoc && parentDoc !== document) {
      var root = parentDoc.documentElement
      apply(root.getAttribute('data-theme'))
      var mo = new MutationObserver(function () { apply(root.getAttribute('data-theme')) })
      mo.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
      window.__lumiThemeSyncObserver = mo
    }
  } catch (e) { /* 跨域不可读时保持系统偏好 */ }

  /* ============================================================
     导航状态记忆（L4 iframe 层，2026-12-03）
     各 iframe 内部用 .chip 做过滤、daily 用「前一天/后一天」翻页，
     原来都是内存变量，刷新即丢。这里用事件委托 + localStorage
     记住选择，并在下次加载后自动恢复（click 原按钮，走原逻辑）。
     ============================================================ */
  (function navState () {
    var PREFIX = 'LUMI_NAV::IFRAME::'
    var page = (location.pathname.split('/').pop() || '').replace(/\.html$/, '')
    function get (k) { try { return localStorage.getItem(PREFIX + page + '::' + k) } catch (e) { return null } }
    function set (k, v) { try { localStorage.setItem(PREFIX + page + '::' + k, v) } catch (e) {} }

    // chip 过滤：点击记录（chip 的 onclick 是各页自己绑的，这里只旁路记录）
    document.addEventListener('click', function (e) {
      var chip = e.target && e.target.closest ? e.target.closest('.chip') : null
      if (!chip) return
      set('chip', chip.textContent.trim())
    }, true)

    // 恢复 chip：等 DOM 就绪（各页 fetch 后动态生成 chip），点一次目标
    var chipDone = false
    var chipTries = 0
    var chipTimer = setInterval(function () {
      if (document.hidden) return
      var chips = Array.prototype.slice.call(document.querySelectorAll('.chip'))
      if (chips.length) {
        var saved = get('chip')
        chipDone = true
        clearInterval(chipTimer)
        if (!saved) return
        var t = chips.find(function (c) { return c.textContent.trim() === saved && !c.classList.contains('on') })
        if (t) t.click()
      } else if (++chipTries > 60) {
        chipDone = true
        clearInterval(chipTimer)
      }
    }, 150)

    // daily 日期：记住 CUR，恢复时通过点击「前一天/后一天」逼近目标日期
    if (page === 'daily') {
      var dayDone = false
      var dayTries = 0
      var dayTimer = setInterval(function () {
        if (document.hidden) return
        var h1 = document.getElementById('h1') || document.querySelector('.h1')
        if (!h1 || /读取中/.test(h1.textContent)) {
          if (++dayTries > 80) clearInterval(dayTimer)
          return
        }
        clearInterval(dayTimer)
        if (dayDone) return
        dayDone = true
        // 当前日期从 CUR 变量（函数作用域内）拿不到，从标题/副标题解析 YYYYMMDD
        var sub = document.getElementById('sub')
        var m = sub && /(\d{4})[-/]?(\d{2})[-/]?(\d{2})/.exec(sub.textContent)
        var cur = m ? m[1] + m[2] + m[3] : ''
        var saved = get('day')
        if (!saved || !cur || saved === cur) return
        // 逐日逼近（最多 14 天，避免死循环）
        var target = new Date(+saved.slice(0, 4), +saved.slice(4, 6) - 1, +saved.slice(6, 8))
        var from = new Date(+cur.slice(0, 4), +cur.slice(4, 6) - 1, +cur.slice(6, 8))
        var delta = Math.round((target - from) / 86400000)
        var btn = Array.prototype.slice.call(document.querySelectorAll('.daynav .btn'))
          .find(function (b) { return /前/.test(b.textContent) ? delta < 0 : /后/.test(b.textContent) ? delta > 0 : false })
        if (!btn || !delta) return
        var left = Math.min(Math.abs(delta), 14)
        var step = function () {
          if (left-- <= 0) return
          btn.click()
          setTimeout(step, 220)
        }
        setTimeout(step, 300)
      }, 200)
      // 每次 load 成功后记录 CUR（从 DOM 反推，保证与渲染一致）
      document.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('.daynav .btn') : null
        if (!b) return
        setTimeout(function () {
          var sub = document.getElementById('sub')
          var m = sub && /(\d{4})[-/]?(\d{2})[-/]?(\d{2})/.exec(sub.textContent)
          if (m) set('day', m[1] + m[2] + m[3])
        }, 350)
      }, true)
    }

    // chip 键盘左右切换
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      var chip = e.target && e.target.closest ? e.target.closest('.chip') : null
      if (!chip) return
      var all = Array.prototype.slice.call(chip.parentElement.querySelectorAll('.chip'))
      var i = all.indexOf(chip)
      if (i < 0) return
      e.preventDefault()
      var next = e.key === 'ArrowLeft' ? (i - 1 + all.length) % all.length : (i + 1) % all.length
      all[next].focus()
      all[next].click()
    }, true)

    window.__lumiNavIframe = { page: page, get: get, set: set }
  })()
})()
