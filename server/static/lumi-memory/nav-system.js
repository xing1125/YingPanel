/* ============================================================
   LUMI 导航系统 · 全局协调层（2026-12-03）
   统一四层导航的「状态记忆 / 切换反馈 / 键盘导航 / 位置感」，
   不重写任何 Vue 逻辑：只监听既有按钮的 click，用状态镜像做持久化，
   用 CSS class 驱动反馈。原按钮、原事件链、原 DOM 全部保留。

   覆盖：
     L1 顶栏多标签（Ant Tabs）  —— 键盘 + 点击反馈
     L2 面板分页 / L3 记忆子页 —— 状态持久化 + 滑动指示条 + 淡入
     L4 iframe                 —— 加载骨架 + 内容淡入
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiNavSystem) return
  window.__lumiNavSystem = { version: 1 }

  var PREFIX = 'LUMI_NAV::'
  // 每个 tablist 一个稳定 key（用 aria-label，label 来自 Vue 源码，稳定）
  var LIST_KEYS = {
    '面板分页': 'l2',
    '记忆子页': 'l3',
    '设置分段': 'setting'
  }

  function lsGet (k) { try { return localStorage.getItem(PREFIX + k) } catch (e) { return null } }
  function lsSet (k, v) { try { localStorage.setItem(PREFIX + k, v) } catch (e) {} }

  function tablists () {
    return Array.prototype.slice.call(document.querySelectorAll('[role="tablist"]'))
  }
  function isOurs (list) {
    return !!LIST_KEYS[list.getAttribute('aria-label') || '']
  }
  /** L2 是页面级主导航，用标准下划线形态；L3/L4 保持胶囊 */
  function shapeLists () {
    tablists().forEach(function (l) {
      if (l.getAttribute('aria-label') === '面板分页') l.classList.add('nav-underline')
    })
  }
  function tabs (list) {
    return Array.prototype.slice.call(list.querySelectorAll(':scope > button[role="tab"]'))
  }
  function activeTab (list) {
    return tabs(list).find(function (b) { return b.getAttribute('aria-selected') === 'true' || b.classList.contains('is-active') })
  }

  /* ---------------- 状态持久化 ---------------- */

  /** 记录点击：按钮上没有 value，用文本作为稳定标识（label 来自 Vue 的 TABS/SUB 常量） */
  function recordClick (list, btn) {
    // 自定义页按钮（她的决定/她的一天）虽挂在 g-seg 里，但不是 Vue 的 tab，单独存 custom
    if (btn.classList.contains('tbn-custom-btn')) {
      lsSet('custom', btn.textContent.trim())
      return
    }
    var key = LIST_KEYS[list.getAttribute('aria-label')]
    if (!key) return
    lsSet(key, btn.textContent.trim())
    // 2026-12-03：点原生 tab = 用户明确要离开自定义页，必须清掉待恢复标记。
    // 原来不清，hideAgency 去掉 tbn-agency-on 的同一帧，restoreOnce 又把
    // 「她的决定」点回来 → 从自定义页点原生 tab 弹回去，像卡死（实测复现）。
    lsSet('custom', '')
  }

  /** 恢复：DOM 就绪后点击目标按钮一次，走原来的 Vue 事件链 */
  var restored = {}
  function restoreOnce () {
    if (document.hidden) return
    tablists().forEach(function (list) {
      var label = list.getAttribute('aria-label')
      var key = LIST_KEYS[label]
      if (!key || restored[key]) return
      var items = tabs(list)
      if (!items.length) return
      var saved = lsGet(key)
      var cur = activeTab(list)
      restored[key] = true
      if (!saved || !cur) return
      if (cur.textContent.trim() === saved) return
      var target = items.find(function (b) { return b.textContent.trim() === saved })
      if (target && !target.disabled) target.click()
    })

    // 自定义页（她的决定 / 她的一天）不在 Vue tablist 里，单独恢复。
    // 2026-12-03：标记必须在尝试前就置位——原来只在真的点下去时置位，
    // 用户手动点原生 tab 退出后 restoreOnce 还会再补一次，导致"退不出去"。
    if (!restored.custom) {
      restored.custom = true
      var savedCustom = lsGet('custom')
      if (savedCustom && !document.documentElement.classList.contains('tbn-agency-on')) {
        var cb = Array.prototype.slice.call(document.querySelectorAll('.tbn-custom-btn'))
          .find(function (b) { return b.textContent.trim() === savedCustom })
        if (cb && !cb.classList.contains('is-on')) cb.click()
      }
    }
  }

  /* ---------------- WAI-ARIA 链 + roving tabindex ---------------- */

  /** slug：把中文 label 变成稳定 id 片段 */
  function slug (s) {
    return String(s).replace(/[^\w\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '')
  }
  /**
   * 面板是 Vue v-show 动态显隐，无法静态一一对应。
   * 做法：每个 tab 用「归一化 id」关联当前可见的内容面板容器：
   *   L2 → .mem / .lm-live / .set-domain 等 .db.g-page.lm 的直接子内容
   *   L3 → .mem 下当前可见的 .mt / .dr / iframe
   * 切换时把 aria-controls / aria-labelledby / role=tabpanel 重新挂到当前面板。
   */
  function syncA11y (list) {
    if (!list || !isOurs(list)) return
    var label = list.getAttribute('aria-label')
    var key = LIST_KEYS[label]
    var items = tabs(list)
    // active 只取 Vue 原生 tab：自定义页按钮虽有 aria-selected，但它没有对应 tabpanel，
    // 让它参与 active 会把面板绑定挂到自定义页上（错误）。
    var active = items.find(function (b) {
      return !b.classList.contains('tbn-custom-btn') &&
             (b.getAttribute('aria-selected') === 'true' || b.classList.contains('is-active'))
    })
    var customOn = items.find(function (b) { return b.classList.contains('tbn-custom-btn') && b.classList.contains('is-on') })

    // roving tabindex：整个 tablist 只有一个 tabindex=0。
    // 自定义页激活时它拿 0，Vue 原生 tab 全退到 -1（自定义页是同一个 tablist 的成员）。
    items.forEach(function (b) {
      var isCustom = b.classList.contains('tbn-custom-btn')
      b.setAttribute('tabindex', b === customOn ? '0' : (b === active && !customOn ? '0' : '-1'))
      if (isCustom) return  // 自定义页没有 Vue tabpanel，不挂 aria-controls
      var pid = 'lumi-panel-' + key + '-' + slug(b.textContent.trim())
      b.setAttribute('aria-controls', pid)
    })

    // 找出当前可见的内容面板
    var panel = null
    var pid = ''
    if (active) pid = 'lumi-panel-' + key + '-' + slug(active.textContent.trim())
    if (label === '面板分页') {
      var page = document.querySelector('.db.g-page.lm')
      if (page && active) {
        panel = Array.prototype.slice.call(page.children).find(function (c) {
          return !c.classList.contains('lm-tabbar') && !c.classList.contains('db-hero') &&
                 getComputedStyle(c).display !== 'none'
        })
      }
    } else if (label === '记忆子页') {
      var mem = document.querySelector('.mem')
      if (mem && active) {
        var name = active.textContent.trim()
        panel = Array.prototype.slice.call(mem.children).find(function (c) {
          if (c.classList.contains('g-seg') || c.classList.contains('tbn-switch') ||
              c.classList.contains('tbn-nav') || c.classList.contains('nav-ink')) return false
          if (getComputedStyle(c).display === 'none') return false
          // 按 label 粗匹配 iframe src / 内容块
          var map = {
            '群记忆': 'groups', '召回': 'recall', '口吻相处': 'styles', '在场人物': 'who',
            '禁记词': 'forget', '角色扮演': 'rp', '对话质量': 'quality'
          }
          if (map[name]) return (c.tagName === 'IFRAME') && (c.getAttribute('src') || '').indexOf(map[name]) >= 0
          return c.classList.contains('mt') || c.classList.contains('dr')
        })
      }
    }

    if (!panel || !pid) return
    if (panel.id !== pid) {
      // 清掉旧面板上的关联，避免残留
      panel.id = pid
    }
    panel.setAttribute('role', 'tabpanel')
    panel.setAttribute('aria-labelledby', 'lumi-tab-' + key + '-' + slug(active.textContent.trim()))
    active.setAttribute('id', 'lumi-tab-' + key + '-' + slug(active.textContent.trim()))
  }
  function syncAllA11y () {
    tablists().forEach(function (l) {
      if (isOurs(l)) syncA11y(l)
      else syncGenericRoving(l)
    })
  }
  /**
   * 业务页的 GSegmented（统计范围 3/7/14 天等）是筛选型 tablist：
   * 打包组件硬编码了 role=tab 但没有 aria-controls/tabpanel，我们改不了 bundle。
   * 兜底：至少补 roving tabindex，让键盘 Tab 序列正确（一次进入、方向键切换、一次离开）。
   */
  function syncGenericRoving (list) {
    var items = Array.prototype.slice.call(list.querySelectorAll(':scope > button[role="tab"]'))
    if (!items.length) return
    var active = items.find(function (b) { return b.getAttribute('aria-selected') === 'true' || b.classList.contains('is-active') })
    if (!active) active = items[0]
    items.forEach(function (b) { b.setAttribute('tabindex', b === active ? '0' : '-1') })
    if (!list.getAttribute('aria-label') && !list.getAttribute('aria-labelledby')) {
      // 运行日志页等缺失 label 的 tablist：用首个 tab 文本作为可读标签
      list.setAttribute('aria-label', '选项：' + items.map(function (b) { return b.textContent.trim() }).join(' / '))
    }
  }

  /* ---------------- 滑动指示条 ----------------
     2026-12-03 重写：原来 appendChild 一个 .nav-ink span 到 Vue 管理的 tablist 里，
     破坏 VNode 与 DOM 节点对应 → 路由切换时 Vue patch 抛 "nextSibling of null" 白屏。
     现在只写 CSS 变量，由 ::after 伪元素绘制，零 DOM 插入。 */
  function moveInk (list, animate) {
    if (!isOurs(list)) return
    // 自定义页激活时，指示条跟到自定义按钮（它不在 Vue 的 active 链里）
    var customOn = list.querySelector(':scope > .tbn-custom-btn.is-on')
    var a = customOn || activeTab(list)
    // B 模式下原生 g-seg 被 CSS 隐藏，此时宽度算出来是 0，直接隐藏伪元素
    var hidden = getComputedStyle(list).display === 'none'
    if (!a || hidden) { list.style.setProperty('--nav-ink-op', '0'); return }
    list.style.setProperty('--nav-ink-w', Math.round(a.offsetWidth) + 'px')
    list.style.setProperty('--nav-ink-x', Math.round(a.offsetLeft - 2) + 'px')
    list.style.setProperty('--nav-ink-op', '1')
    if (animate === false) {
      list.classList.add('nav-ink-noanim')
      requestAnimationFrame(function () { list.classList.remove('nav-ink-noanim') })
    }
  }
  function moveAllInk (animate) {
    tablists().forEach(function (l) { if (isOurs(l)) moveInk(l, animate) })
  }

  /* ---------------- 内容淡入 ---------------- */

  function fadeIn (el) {
    if (!el) return
    el.classList.remove('nav-fade')
    // 强制回流让 animation 重播
    void el.offsetWidth
    el.classList.add('nav-fade')
  }
  function fadeForList (list) {
    var label = list.getAttribute('aria-label')
    if (label === '记忆子页') {
      var mem = document.querySelector('.mem')
      if (!mem) return
      // 所有 v-show 面板（.mt / .dr / iframe / 自定义 box）
      Array.prototype.forEach.call(mem.children, function (c) {
        if (c.classList.contains('g-seg') || c.classList.contains('tbn-switch') ||
            c.classList.contains('tbn-nav')) return
        if (getComputedStyle(c).display !== 'none') fadeIn(c)
      })
    } else if (label === '面板分页') {
      var page = document.querySelector('.db.g-page.lm')
      if (!page) return
      Array.prototype.forEach.call(page.children, function (c) {
        if (c.classList.contains('lm-tabbar')) return
        if (getComputedStyle(c).display !== 'none') fadeIn(c)
      })
    }
  }

  /* ---------------- iframe 加载反馈 ---------------- */

  function markFrame (f) {
    if (!f || f.dataset.navFrameBound) return
    f.dataset.navFrameBound = '1'
    var src = f.getAttribute('src') || ''
    if (!src || src === 'about:blank') return
    // 已缓存的 iframe 不会再次触发 load，先探测
    try {
      if (f.contentDocument && f.contentDocument.readyState === 'complete') return
    } catch (e) {}
    f.classList.add('nav-loading')
    f.addEventListener('load', function () {
      f.classList.remove('nav-loading')
      f.classList.add('nav-ready')
      fadeIn(f)
    }, { once: true })
  }
  function bindFrames () {
    Array.prototype.forEach.call(document.querySelectorAll('iframe'), markFrame)
  }

  /* ---------------- 键盘导航（左右 / Home / End） ---------------- */

  document.addEventListener('keydown', function (e) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    var btn = e.target && e.target.closest ? e.target.closest('[role="tab"]') : null
    if (!btn) return
    var list = btn.closest('[role="tablist"]')
    if (!list) return
    var items = tabs(list).filter(function (b) { return !b.disabled })
    var i = items.indexOf(btn)
    if (i < 0) return
    e.preventDefault()
    var next = e.key === 'Home' ? 0
      : e.key === 'End' ? items.length - 1
      : e.key === 'ArrowLeft' ? (i - 1 + items.length) % items.length
      : (i + 1) % items.length
    items[next].focus()
    items[next].click()
  }, true)

  /* ---------------- 事件委托：点击 → 记录 + 反馈 ---------------- */

  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[role="tab"]') : null
    var list = btn && btn.closest('[role="tablist"]')
    if (list && isOurs(list)) {
      recordClick(list, btn)
      requestAnimationFrame(function () {
        moveInk(list, true)
        fadeForList(list)
        // Vue 的 aria-selected 在下一帧才更新，面包屑和 a11y 必须等它
        syncA11y(list)
      })
      return
    }
    if (list) {
      // 业务页筛选型 tablist：只同步 roving（不记录状态、不做动画）
      requestAnimationFrame(function () { syncGenericRoving(list) })
      return
    }
    // 自定义页按钮（她的决定 / 她的一天）：记住选择 + 刷新面包屑/roving/指示条（延迟等 class 落定）
    if (e.target.closest && e.target.closest('.tbn-custom-btn')) {
      var customBtn = e.target.closest('.tbn-custom-btn')
      var customList = customBtn.closest('[role="tablist"]')
      setTimeout(function () {
        syncAllA11y()
        if (customList) moveInk(customList, true)
      }, 60)
    }
  }, true)

  /* ---------------- 启动 ---------------- */

  function boot () {
    shapeLists()
    bindFrames()
    restoreOnce()
    moveAllInk(false)
    syncAllA11y()
  }

  // DOM 变化：新 tablist / 新 iframe / 激活态变化。
  // 只观察子树新增（childList），不观察属性——属性变化由 click 委托主动处理。
  // 2026-12-03：不再往 Vue 容器插任何节点，observer 无自触发风险。
  var moScheduled = false
  var mo = new MutationObserver(function () {
    if (moScheduled || document.hidden) return
    moScheduled = true
    setTimeout(function () {
      moScheduled = false
      shapeLists()
      bindFrames()
      restoreOnce()
      moveAllInk(false)
      syncAllA11y()
    }, 60)
  })
  mo.observe(document.documentElement, { childList: true, subtree: true })

  // 窗口尺寸变化后指示条要重新定位
  var rz
  window.addEventListener('resize', function () {
    clearTimeout(rz)
    rz = setTimeout(function () { moveAllInk(false) }, 120)
  })

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot)
  else boot()

  // 调试接口
  window.__lumiNavSystem.api = {
    restore: restoreOnce,
    refreshInk: function () { moveAllInk(false) },
    keys: LIST_KEYS
  }
})()
