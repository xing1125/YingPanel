/* ============================================================
   记忆域 Tab 导航模块（2026-12-02）
   一个模块、数据驱动、两种模式可切：
     A 平铺  — 10 个 tab 一行，CSS 分隔线分三组
     B 分组  — 组选择器 + 组内 tab（真两级导航）
   不碰打包 JS / VNode：原按钮始终保留（Vue 事件绑定不动），
   B 模式只是隐藏原按钮 + 用代理按钮 .click() 触发同一条切换链。
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiTabNav) return
  window.__lumiTabNav = {}   // 模块句柄（对象，供末尾挂 api）

  // ── CONFIG：分组与模式的唯一真源 ────────────────────────────
  var CONFIG = {
    storageKey: 'LUMI_TABNAV_MODE',
    defaultMode: 'A',
    // idx 对应原按钮顺序；改分组/加 tab 只改这里
    groups: [
      { name: '看现状', idx: [0, 1, 2] },
      { name: '查记忆', idx: [3, 4, 5] },
      { name: '调行为', idx: [6, 7, 8, 9] }
    ],
    modes: [
      { key: 'A', label: '平铺', hint: '一行显示全部' },
      { key: 'B', label: '分组', hint: '按意图折叠' }
    ],
    pollMs: 400
  }

  // ── ModeManager ────────────────────────────────────────────
  function getMode () {
    try { return localStorage.getItem(CONFIG.storageKey) === 'B' ? 'B' : 'A' } catch { return CONFIG.defaultMode }
  }
  function setMode (m) {
    try { localStorage.setItem(CONFIG.storageKey, m) } catch {}
    apply()
  }

  // ── DOM helpers ────────────────────────────────────────────
  function el (tag, cls, text) {
    var n = document.createElement(tag)
    if (cls) n.className = cls
    if (text != null) n.textContent = text
    return n
  }
  function mem () { return document.querySelector('.mem') }
  function seg () { return mem() ? mem().querySelector('.g-seg') : null }
  function rawBtns () {
    var s = seg()
    return s ? Array.prototype.slice.call(s.querySelectorAll(':scope > button.g-seg__item')) : []
  }

  // ── Renderer ───────────────────────────────────────────────
  var nav = null          // B 模式的两级导航容器
  var switcher = null     // 正式切换控件
  var currentGroup = 0
  var lastRender = ''
  var agencyOn = false    // 「她的决定」自定义页是否在显示
  var agencyBox = null    // iframe 容器

  function groupOf (idx) {
    for (var i = 0; i < CONFIG.groups.length; i++) {
      if (CONFIG.groups[i].idx.indexOf(idx) >= 0) return i
    }
    return 0
  }

  // ── 自定义页机制：外挂自管切换，不走 Vue sub（她的决定 / 她的一天）──
  var CUSTOM_PAGES = [
    { key: 'agency', label: '她的决定', src: '/guoba/lumi-memory/agency.html', title: '她的决定' },
    { key: 'daily', label: '她的一天', src: '/guoba/lumi-memory/daily.html', title: '她的一天' },
    // 2026-12-20：微博只读学习后台页（数据来自 /guoba/api/admin/lumi/weibo）
    { key: 'weibo', label: '微博学习', src: '/guoba/lumi-memory/weibo.html', title: '微博学习' }
  ]
  function showAgency (key) {
    var host = mem()
    var page = CUSTOM_PAGES.find(function (x) { return x.key === key })
    if (!host || !page) return
    if (!agencyBox) agencyBox = {}
    // 2026-12-03：轮询每 400ms 都会调这里，原来每次都重写 display / 按钮 class，
    // 造成切页卡顿。已经在看的页直接返回——DOM 没变就不碰，浏览器不用重算。
    if (agencyOn === key && agencyBox[key] && agencyBox[key].style.display !== 'none' &&
        document.documentElement.classList.contains('tbn-agency-on')) return
    if (!agencyBox[key]) {
      var box = el('div', 'tbn-agency')
      box.setAttribute('data-tbn', 'custom')
      box.setAttribute('data-page', key)
      var f = el('iframe')
      f.src = page.src
      f.title = page.title
      f.style.width = '100%'
      f.style.minHeight = '820px'
      f.style.border = '0'
      f.style.borderRadius = '14px'
      f.style.background = 'transparent'
      box.append(f)
      host.append(box)
      agencyBox[key] = box
    }
    agencyOn = key
    Object.keys(agencyBox).forEach(function (k) {
      var b = agencyBox[k]
      if (!b || !b.style) return
      b.style.display = k === key ? '' : 'none'
      // CSS 用 .is-on 决定谁可见（!important 会压过 inline display），必须同步
      b.classList.toggle('is-on', k === key)
    })
    document.documentElement.classList.add('tbn-agency-on')
    // 不再移除原生按钮的 is-active：那是 Vue 管的，手改会让 B 模式 activeIdx 推断错乱（2026-12-03）
    Array.prototype.forEach.call(document.querySelectorAll('.tbn-custom-btn'), function (b) {
      var on = b.getAttribute('data-page') === key
      b.classList.toggle('is-on', on)
      b.setAttribute('aria-selected', on ? 'true' : 'false')
    })
  }
  function hideAgency () {
    agencyOn = null
    Object.keys(agencyBox).forEach(function (k) {
      var b = agencyBox[k]
      if (!b) return
      if (b.style) b.style.display = 'none'
      if (b.classList) b.classList.remove('is-on')
    })
    document.documentElement.classList.remove('tbn-agency-on')
    // 同步自定义按钮选中态，避免切回原生 tab 后按钮还亮着（2026-12-03）
    Array.prototype.forEach.call(document.querySelectorAll('.tbn-custom-btn'), function (b) {
      b.classList.remove('is-on')
      b.setAttribute('aria-selected', 'false')
    })
  }
  /** 自定义页按钮（A 模式挂原生 tab 末尾；B 模式 renderGroup 里重挂） */
  function buildCustomBtn (page, cls) {
    var b = el('button', cls + ' tbn-custom-btn' + (agencyOn === page.key ? ' is-on' : ''), page.label)
    b.type = 'button'
    b.setAttribute('data-page', page.key)
    b.setAttribute('role', 'tab')
    b.setAttribute('aria-selected', agencyOn === page.key ? 'true' : 'false')
    b.onclick = function () { if (agencyOn !== page.key) showAgency(page.key) }
    return b
  }
  // 点任何真按钮 → 收起 agency 页，交还 Vue
  function watchRealClicks () {
    var s = seg()
    if (!s || s.getAttribute('data-agency-watch') === '1') return
    s.setAttribute('data-agency-watch', '1')
    s.addEventListener('click', function (e) {
      var t = e.target
      if (t && t.classList && t.classList.contains('tbn-custom-btn')) return
      if (agencyOn) hideAgency()
    }, true)
  }

  function buildSwitcher (host) {
    var box = el('div', 'tbn-switch')
    box.setAttribute('role', 'group')
    box.setAttribute('aria-label', '导航模式')
    box.append(el('span', 'tbn-switch__label', '视图'))
    CONFIG.modes.forEach(function (m) {
      var b = el('button', 'tbn-switch__btn', m.label)
      b.type = 'button'
      b.title = m.hint
      b.setAttribute('data-mode', m.key)
      b.onclick = function () { setMode(m.key) }
      box.append(b)
    })
    host.insertBefore(box, host.firstChild)
    return box
  }

  function buildNav (host) {
    var box = el('div', 'tbn-nav')
    box.setAttribute('data-tbn', '1')
    var groups = el('div', 'tbn-groups')
    CONFIG.groups.forEach(function (g, gi) {
      var b = el('button', 'tbn-group', g.name)
      b.type = 'button'
      b.onclick = function () { currentGroup = gi; renderGroup() }
      groups.append(b)
    })
    box.append(groups)
    box.append(el('div', 'tbn-tabs'))
    host.insertBefore(box, host.firstChild)
    return box
  }

  var lastRenderGroup = -1
  var lastActiveIdx = -1

  /** 只更新组内 tab 的选中态，不重建节点（2026-12-03：切页瞬间重建会丢点击/闪一下） */
  function syncTabStates () {
    if (!nav) return
    var btns = rawBtns()
    var tabs = nav.querySelectorAll('.tbn-tabs > .tbn-tab:not(.tbn-custom-btn)')
    CONFIG.groups[currentGroup].idx.forEach(function (i, n) {
      var raw = btns[i], b = tabs[n]
      if (raw && b) b.classList.toggle('is-on', raw.classList.contains('is-active'))
    })
  }

  function renderGroup () {
    if (!nav) return
    var btns = rawBtns()
    var box = nav.querySelector('.tbn-tabs')
    // 2026-12-03：原来每次 innerHTML='' 重建整条 tab 栏；
    // 现在只在组真的变化时重建，组内切换只改 class。
    if (lastRenderGroup === currentGroup) { syncTabStates(); return }
    lastRenderGroup = currentGroup
    Array.prototype.forEach.call(box.querySelectorAll(':scope > .tbn-tab'), function (b) { b.remove() })
    Array.prototype.forEach.call(nav.querySelectorAll('.tbn-group'), function (g, gi) {
      g.classList.toggle('is-on', gi === currentGroup)
    })
    CONFIG.groups[currentGroup].idx.forEach(function (i) {
      var raw = btns[i]
      if (!raw) return
      var b = el('button', 'tbn-tab', raw.textContent.trim())
      b.type = 'button'
      b.onclick = function () {
        raw.click()   // 触发原按钮 → Vue sub.value 切换
        // Vue 的 is-active 下一帧才更新：这里主动同步高亮，不再等 400ms 轮询（2026-12-03）
        requestAnimationFrame(function () { requestAnimationFrame(syncTabStates) })
      }
      box.append(b)
    })
    // 「她的决定」挂在「调行为」组（最后一组）末尾
    if (currentGroup === CONFIG.groups.length - 1) {
      CUSTOM_PAGES.forEach(function (page) { box.append(buildCustomBtn(page, 'tbn-tab tbn-custom-btn')) })
    }
    syncTabStates()
  }

  function syncSwitcher (mode) {
    if (!switcher) return
    // 每 400ms 轮询都会调；mode 没变就别碰 classList（重复 toggle 也会触发样式失效 → 切页卡顿）
    if (switcher._lastMode === mode) return
    switcher._lastMode = mode
    Array.prototype.forEach.call(switcher.querySelectorAll('.tbn-switch__btn'), function (b) {
      b.classList.toggle('is-on', b.getAttribute('data-mode') === mode)
    })
  }

  function apply () {
    var host = mem()
    var s = seg()
    var btns = rawBtns()
    if (!host || !s || !btns.length) return
    var mode = getMode()
    // 同上：只在真的变了才写 DOM（轮询 400ms 一次，重复 toggle 会拖慢切换）
    if (document.documentElement.classList.contains('tbn-b') !== (mode === 'B')) {
      document.documentElement.classList.toggle('tbn-b', mode === 'B')
    }
    syncSwitcher(mode)

    if (mode === 'B') {
      if (!nav) nav = buildNav(host)
      nav.style.display = ''
      var activeIdx = -1
      for (var i = 0; i < btns.length; i++) { if (btns[i].classList.contains('is-active')) { activeIdx = i; break } }
      // 只在原生 active 真的变化时跟着切组；用户手动选的组不能被 400ms 轮询拉回去（2026-12-03）
      if (activeIdx !== lastActiveIdx) {
        lastActiveIdx = activeIdx
        if (activeIdx >= 0) { currentGroup = groupOf(activeIdx); renderGroup() }
      } else {
        renderGroup()   // 组没变：只同步选中态，不重建节点
      }
    } else {
      if (nav) nav.style.display = 'none'
      lastRender = ''
      lastRenderGroup = -1
      lastActiveIdx = -1
    }
  }

  // 轮询等 DOM 就绪（跟项目其他外挂一致，不用 MutationObserver）
  setInterval(function () {
    // 后台页不可见时不做任何 DOM 读写（2026-12-03：多外挂 400ms 轮询叠加会拖慢切页）
    if (document.hidden) return
    if (!mem() || !rawBtns().length) return
    if (!switcher) switcher = buildSwitcher(mem())
    watchRealClicks()
    // A 模式：原生 tab 末尾挂「她的决定」——幂等补缺，不 remove+append。
    // 2026-12-03 修：原来每轮先删再挂，点击瞬间按钮从 DOM 消失会丢点击/闪一下；
    // 现在只在缺失时补（Vue 重渲染清掉了就补回来），已有的一律不动。
    var s = seg()
    var existing = {}
    Array.prototype.forEach.call(s.querySelectorAll('.tbn-custom-btn'), function (b) {
      var k = b.getAttribute('data-page') || ''
      if (k && !existing[k]) existing[k] = b
      else b.remove() // 同 key 重复的（异常残留）清掉
    })
    CUSTOM_PAGES.forEach(function (page) {
      if (existing[page.key]) return
      s.append(buildCustomBtn(page, 'g-seg__item tbn-custom-btn'))
    })
    // 只在 agency 页状态真的丢了时才补（比如 Vue 重渲染把容器清了）。
    // 原来这里每 400ms 无条件 showAgency → 反复写 display/class → 切页卡顿。
    if (agencyOn && getMode() === 'A') {
      var cur = agencyBox && agencyBox[agencyOn]
      if (!cur || !cur.isConnected || cur.style.display === 'none') showAgency(agencyOn)
    }
    apply()
  }, CONFIG.pollMs)

  // 调试接口
  window.__lumiTabNav.api = { config: CONFIG, getMode: getMode, setMode: setMode }
})()
