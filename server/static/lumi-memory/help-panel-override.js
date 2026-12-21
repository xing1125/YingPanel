/* Lumina 帮助菜单后台预览同步：修正旧 HelpPanel 打包资源里的页脚署名 */
(function () {
  'use strict'
  if (window.__lumiHelpPanelSync) return
  window.__lumiHelpPanelSync = true

  function fixFooter () {
    var nodes = document.querySelectorAll(
      '.guoba-miao-plugin-help-panel .copyright, .wrap[data-v-bcfcccc2] .copyright'
    )
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i]
      if (el.getAttribute('data-lumina-sync') === '1') continue
      var text = el.textContent || ''
      if (/Yunzai|Miao-Plugin/i.test(text) || text.trim() !== 'Created By Lumina') {
        el.innerHTML = 'Created By <span class="version">Lumina</span>'
      }
      el.setAttribute('data-lumina-sync', '1')
    }
  }

  function start () {
    fixFooter()
    var timer = null
    var ob = new MutationObserver(function () {
      if (timer) return
      timer = setTimeout(function () {
        timer = null
        fixFooter()
      }, 80)
    })
    if (document.documentElement) {
      ob.observe(document.documentElement, { childList: true, subtree: true, characterData: true })
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start)
  else start()
})()
