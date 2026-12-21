import path from 'node:path'
import express from 'express'
import multer from 'multer'

/**
 * 静态资源缓存策略
 *
 * 原设计（immutable 1年）假设 assets/* 是真·vite 构建产物：hash 变了就是新文件，
 * 旧文件留着给旧标签页。但本机的实际工作流是「热定制」——直接原地手改 hash 命名的
 * 文件（index.C8z1Jl4Nying.js 等），URL 不变内容变。immutable 会让浏览器整整一年
 * 不回源验证，旧 chunk 和新 chunk 混跑直接把 Vue patch 干崩（nextSibling 白屏），
 * 且软刷新清不掉。
 *
 * 所以全部改 no-cache（保留 ETag，未变的文件回源只收 304，代价可忽略）：
 *   · index.html / _app.config.js → no-store      换版本立刻生效
 *   · 其它（含 assets/*）          → no-cache      每次回源校验，热改立即生效
 */
function staticCacheHeaders(staticPath) {
  return (res, filePath) => {
    const rel = path.relative(staticPath, filePath).split(path.sep).join('/')
    if (rel === 'index.html' || rel === '_app.config.js') {
      res.setHeader('Cache-Control', 'no-store')
    } else {
      res.setHeader('Cache-Control', 'no-cache')
    }
  }
}

/**
 * 一些辅助工具
 * @param {YingApplication} yingApp
 */
export function useHelper(yingApp) {
  const {app, _args} = yingApp
  if (_args.staticPath) {
    // 静态资源
    app.set('views', _args.staticPath)
    app.use(_args.prefix, express.static(_args.staticPath, {
      setHeaders: staticCacheHeaders(_args.staticPath),
    }))
    app.get('/robots.txt', (req, res) => {
      res.type('text/plain').send('User-agent: *\nDisallow: /\n')
    })
  }
  // parse application/json
  app.use(express.json({limit: '50mb'}))
  app.use(express.urlencoded({limit: '50mb', extended: true}))
  // 上传文件
  const upload = multer({dest: 'data/upload_tmp/'})
  app.post('*splat', upload.any(), function (req, res, next) {
    next()
  })
}
