/* ============================================================
   LUMI 菜单改名外挂（2026-12-05）
   目标：让「板块管理」页配置的 L1 分组名（groupTitles）显示在顶栏。
   原则：
     - 只改显示文本，不动路由 / data-submenu-id / icon / Vue 内部状态
     - 通过后端 /admin/menus/prefs 读取配置（同源，带 TOKEN__）
     - MutationObserver 兜底：Vue 重绘菜单后自动重挂
     - 改名只作用于 L1 六个系统分组；插件配置组与其它不动
   ============================================================ */
(function () {
  'use strict'
  if (window.__lumiMenuRename) return
  window.__lumiMenuRename = {version: 1, applied: 0}

  var GROUP_KEYS = ['overview', 'data', 'plugin', 'content', 'account', 'system']
  var cfg = {}            // { overview: '新名', ... }
  var appliedMap = {}     // submenuId -> 新名，用于判断是否重挂

  function findToken () {
    try {
      var p = localStorage.getItem('LUMI__TOKEN__PLAIN')
      if (p && p.length > 20 && p.split('.').length === 3) return p
    } catch (e) {}
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i)
        if (k && /TOKEN__$/.test(k)) {
          var v = localStorage.getItem(k)
          try { v = JSON.parse(v) } catch (e2) {}
          if (typeof v === 'string' && v && v !== 'null') return v.replace(/^Bearer\s+/i, '')
        }
      }
    } catch (e3) {}
    return ''
  }

  function loadCfg () {
    var token = findToken()
    // 登录前没有 token，请求只会 401 刷屏；返回 null，等下一轮重试
    if (!token) return Promise.resolve(null)
    var headers = {'TOKEN__': token}
    return fetch('/guoba/api/admin/menus/prefs', {headers: headers})
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (j) {
        cfg = (j && j.ok && j.result && j.result.groupTitles) || {}
        return cfg
      })
      .catch(function () { cfg = {}; return cfg })
  }

  /** 找 .ant-menu-title-content 里最后一个文本节点（icon 是前面的 span，不动） */
  function textNodeOf (titleEl) {
    var walker = document.createTreeWalker(titleEl, NodeFilter.SHOW_TEXT, null, false)
    var last = null, node
    while ((node = walker.nextNode())) {
      if (node.nodeValue && node.nodeValue.trim()) last = node
    }
    return last
  }

  function apply () {
    if (!cfg || !Object.keys(cfg).length) return
    GROUP_KEYS.forEach(function (key) {
      var newName = cfg[key]
      if (!newName) return
      var li = document.querySelector('[data-submenu-id="submenu-/__group_' + key + '"]')
      if (!li) return
      var titleEl = li.querySelector('.ant-menu-title-content')
      if (!titleEl) return
      var node = textNodeOf(titleEl)
      if (!node) return
      // 已应用且文本一致则跳过，避免 MutationObserver 自触发循环
      if (appliedMap[li.getAttribute('data-submenu-id')] === newName && node.nodeValue.trim() === newName) return
      node.nodeValue = newName
      appliedMap[li.getAttribute('data-submenu-id')] = newName
      window.__lumiMenuRename.applied++
      try { console.info('[menu-rename] ' + key + ' → ' + newName) } catch (e) {}
    })
  }

  function boot () {
    var tries = 0
    var gotCfg = false
    var t = setInterval(function () {
      // 登录前 token 为空会 401；登录后重试直到读到配置。
      // 首屏菜单也是异步挂载，apply() 在配置就绪后反复调用即可。
      if (!gotCfg) {
        loadCfg().then(function (c) {
          if (c && Object.keys(c).length) { gotCfg = true }
          apply()
        })
      } else {
        apply()
      }
      if (++tries >= 30) clearInterval(t)   // 最多 12s，之后靠 message 广播或刷新
    }, 400)
  }

  // Vue 重绘菜单后重挂（只观察 body 子树的 childList，节流，避免 attributes 自触发）
  var timer = null
  var mo = new MutationObserver(function () {
    if (timer) return
    timer = setTimeout(function () {
      timer = null
      if (Object.keys(cfg).length) apply()
    }, 120)
  })
  function startObserver () {
    var target = document.getElementById('app') || document.body
    if (target) mo.observe(target, {childList: true, subtree: true})
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { boot(); startObserver() })
  } else {
    boot(); startObserver()
  }

  // 板块管理页保存后广播改名更新：window.postMessage({type:'lumi-menu-rename-reload'})
  window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'lumi-menu-rename-reload') {
      loadCfg().then(apply)
    }
  })
})()
