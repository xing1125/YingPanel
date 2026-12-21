if (!global.segment) {
  global.segment = (await import("oicq")).segment
}
import {isV3, isV4} from '#ying.adapter'
import {checkPackage} from './utils/adapter/check.js'
import {createImport, GI, GID} from './utils/yingImport.js'

let passed = await checkPackage()

if (!passed) {
  throw 'Missing necessary dependencies'
}

global.Ying = {GI, GID, createImport}

const apps = {}, rule = {}

let appRouter = null

if (isV3 || isV4) {
  await (await import('./utils/adapter/initV3.js')).init(apps)
} else {
  appRouter = await (await import('./utils/adapter/initV2.js')).init(rule)
}

export {apps, rule, appRouter}
