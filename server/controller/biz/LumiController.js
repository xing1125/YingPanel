import fs from 'node:fs'
import path from 'node:path'

import {autowired, Result} from '#ying.framework'
import {ApiController} from '#ying.platform'
import * as BotActions from '../../../utils/botActions.js'

/**
 * 荧（lumi）面板接口（/api/admin/lumi）
 *
 * 除「群主动开口开关」（POST /proactive-group）外全部只读——其它配置改动仍然走
 * 「插件配置」那张表单，这里只负责把 bot 看到的好友/群、插件的自检项、以及落盘数据摊开给人看。
 *
 *   GET /overview  自检 + 概览（等于「#荧 自检」+ 预算 + 表情包）
 *   GET /info      bot 好友 / 群 与白名单对照
 *   GET /stats     好感榜 / 会话 / 事实卡 / 摘要 / 最近对话 / 每日用量
 *   GET /metrics   全指标聚合（图表数据源：用量趋势 / 模型分布 / 24 小时活跃 / 好感分档 / 抽取漏斗）
 *   GET /live      实时数（前端轮询：在线、uptime、今日 token/调用、预算占比、模型 Top5）
 *   GET /diary     日记（副库①：一天一条，第一人称，10 年不轮转）
 *   GET /longterm  长期记忆（副库②：只追加不删，按人/群分文件）
 *   GET /bot       bot 运行时（在线号、适配器版本、好友与群数、白名单覆盖）
 *   GET /friend?id=            好友详情（资料 + 好感 + 事实卡 + 最近对话）
 *   GET /group?id=             群详情（资料 + 成员 + 主动开口 + 最近对话）
 *   GET /messages?peer=&limit=&before=   会话消息翻页
 */
export default class LumiController extends ApiController {

  lumiService = autowired('lumiService')
  dbService = autowired('dbService')

  constructor(yingApp) {
    super('/admin/lumi', yingApp)
    this._hits = new Map()
  }

  /** 高危操作二次确认 */
  _confirmed(req) {
    return req.body?.confirm === true || req.body?.confirm === 'true'
  }

  _rateLimit(req, action, times = 3, windowMs = 60_000) {
    const key = `${action}:${req.ip || req.socket?.remoteAddress || 'unknown'}`
    const now = Date.now()
    const list = (this._hits.get(key) || []).filter((t) => now - t < windowMs)
    if (list.length >= times) return false
    list.push(now)
    this._hits.set(key, list)
    if (this._hits.size > 500) {
      for (const [k, v] of this._hits) if (!v.some((t) => now - t < windowMs)) this._hits.delete(k)
    }
    return true
  }

  _audit(req, action, target, detail) {
    try {
      this.dbService?.writeAudit?.({
        actor: String(req.user?.username || req.body?.actor || ''),
        action,
        target: String(target ?? ''),
        detail: detail ?? '',
        ip: String(req.ip || req.socket?.remoteAddress || ''),
      })
    } catch { /* 审计失败不阻断主流程 */ }
  }

  registerRouters() {
    this.get('/overview', this.overview)
    this.get('/self', this.self)
    this.get('/info', this.info)
    this.get('/stats', this.stats)
    this.get('/metrics', this.metrics)
    this.get('/memory', this.memory)
    this.get('/memory/evidence', this.memoryEvidence)
    this.get('/memory/groups', this.memoryGroups)
    this.post('/memory/group-talk', this.setGroupTalk)
    this.get('/memory/questions', this.memoryQuestions)
    this.post('/memory/question-answer', this.answerQuestion)
    this.post('/memory/digest-rebuild', this.digestRebuild)
    this.post('/memory/digest-rebuild-low', this.digestRebuildLow)
    this.get('/memory/fact-issues', this.factIssues)
    this.post('/memory/fact-resolve', this.factResolve)
    this.get('/memory/talk-advice', this.talkAdvice)
    this.get('/memory/proactive-quality', this.proactiveQuality)
    this.get('/memory/injection-log', this.injectionLog)
    this.get('/memory/teacher-audit', this.teacherAudit)
    this.post('/memory/teacher-audit-run', this.teacherAuditRun)
    this.get('/memory/proactive-audit', this.proactiveAudit)
    this.post('/memory/proactive-audit-run', this.proactiveAuditRun)
    this.get('/memory/learn-replay', this.learnReplay)
    this.post('/memory/learn-replay-run', this.learnReplayRun)
    this.get('/memory/health-report', this.healthReport)
    this.post('/memory/health-report-run', this.healthReportRun)
    this.get('/memory/recall', this.memoryRecall)
    this.get('/memory/styles', this.memoryStyles)
    this.get('/memory/who', this.memoryWho)
    this.get('/memory/forget', this.memoryForget)
    this.get('/memory/build', this.memoryBuild)
    this.get('/memory/rp', this.memoryRp)
    this.get('/memory/quality', this.memoryQuality)
    this.get('/memory/gallery', this.memoryGallery)
    this.get('/memory/media', this.memoryMedia)
    this.get('/memory/room', this.memoryRoom)
    // 房间实时状态（2026-12-15）：后台房间窗每 30 秒轮询一次（与 /memory/room 同一把 lite token）
    this.get('/memory/room/state', this.memoryRoomState)
    this.get('/memory/room-video', this.memoryRoomVideo)
    this.post('/memory/fact', this.editFact)
    this.post('/memory/value', this.valueWrite)
    this.post('/memory/loop', this.loopAction)
    this.get('/live', this.live)
    this.get('/diary', this.diary)
    this.post('/diary/save', this.diarySave)
    this.get('/agency', this.agency)
    this.get('/daily', this.daily)
    // 微博只读学习（2026-12-20）：给 lumi-memory/weibo.html
    this.get('/weibo', this.weibo)
    this.get('/drift', this.drift)
    this.post('/drift/action', this.driftAction)
    // 老师待采纳 → 采纳（2026-12-15）：写 lumi 的采纳队列，lumi 15 秒内自己收成表达经验
    this.post('/teacher/adopt', this.teacherAdopt)
    this.get('/day', this.day)
    this.get('/life', this.life)
    this.post('/memory/portrait/save', this.portraitSave)
    this.post('/memory/reference/save', this.referenceSave)
    this.post('/memory/sticker/upload', this.stickerUpload)
    // 角色扮演（RP）：角色设定文件的上传/列表/删除
    this.get('/memory/roles', this.memoryRoles)
    this.post('/memory/role/upload', this.roleUpload)
    this.post('/memory/role/delete', this.roleDelete)
    this.post('/memory/rp/allowed', this.rpAllowed)
    this.post('/memory/sticker/caption', this.stickerCaption)
    this.post('/memory/sticker/delete', this.stickerDelete)
    this.get('/longterm', this.longterm)
    this.get('/bot', this.bot)
    this.get('/friend', this.friend)
    this.get('/group', this.group)
    this.get('/messages', this.messages)
    this.post('/proactive-group', this.setProactiveGroup)
    this.post('/gate-user', this.setGateUser)
    this.post('/gate-group', this.setGateGroup)
    this.post('/proactive-user', this.setProactiveUser)
    this.get('/config', this.consoleConfig)
    this.post('/config/save', this.consoleConfigSave)
    this.post('/restart', this.restart)
  }

  async overview() {
    try {
      return Result.ok(this.lumiService.overview())
    } catch (e) {
      return Result.error(`读取荧的数据失败：${e?.message || e}`)
    }
  }

  async self() {
    try {
      return Result.ok(this.lumiService.self())
    } catch (e) {
      return Result.error(`读取她的状态失败：${e?.message || e}`)
    }
  }

  async info() {
    try {
      return Result.ok(this.lumiService.info())
    } catch (e) {
      return Result.error(`读取好友/群信息失败：${e?.message || e}`)
    }
  }

  async stats() {
    try {
      return Result.ok(this.lumiService.stats())
    } catch (e) {
      return Result.error(`统计失败：${e?.message || e}`)
    }
  }

  /** 全指标聚合：图表数据源（重，前端按 60s 拉一次） */
  async metrics() {
    try {
      return Result.ok(this.lumiService.metrics())
    } catch (e) {
      return Result.error(`汇总指标失败：${e?.message || e}`)
    }
  }

  /** 记忆体检 + 星图（后台「记忆」页，一次取完） */
  async memory() {
    try {
      return Result.ok({
        health: this.lumiService.memoryHealth(),
        graph: this.lumiService.memoryGraph(),
      })
    } catch (e) {
      return Result.error(`读取记忆数据失败：${e?.message || e}`)
    }
  }

  /** 事实 → 原话证据链（只读） */
  async memoryEvidence(req) {
    try {
      const q = req.query ?? {}
      const peer = String(q.peer ?? '').trim()
      const k = String(q.k ?? '').trim()
      const v = String(q.v ?? '').trim()
      if (!peer || !k) return Result.error('缺少 peer 或 k')
      return Result.ok(this.lumiService.memoryEvidence({ peer, k, v }))
    } catch (e) {
      return Result.error(`读取原话出处失败：${e?.message || e}`)
    }
  }

  /** 群记忆总览（只读） */
  async memoryGroups() {
    try {
      return Result.ok(this.lumiService.memoryGroups())
    } catch (e) {
      return Result.error(`读取群记忆失败：${e?.message || e}`)
    }
  }

  /**
   * 群话量档位（gate.groupTalk）：群记忆页按群调节随机翻牌倍率。
   * 只动 config.override.yaml 的 gate.groupTalk；lumi watchFile 2 秒内热重载，不用重启。
   * 她自己的 selfwill 生效时仍以她为准（lumi/core/gate.js 里的优先级，这里不碰）。
   */
  async setGroupTalk(req) {
    const id = String(req.body?.id ?? '').trim()
    const value = req.body?.value
    if (!id) return Result.error('缺少群号')
    if (!this._rateLimit(req, 'lumi.group.talk', 30)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.group.talk', id, JSON.stringify(value ?? ''))
      const data = this.lumiService.setGroupTalk(id, value)
      const tip = data.cleared ? '已恢复默认（照旧 ×1.0）' : `群档位已设为「${data.value}」`
      return Result.ok(data, `${tip}，2 秒内生效`)
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  /** 「拿不准就问主人」待确认队列（Phase1，只读） */
  async memoryQuestions(req) {
    try {
      const status = String(req.query?.status ?? 'open').trim() || 'open'
      return Result.ok(this.lumiService.questions({ status, limit: 50 }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 回答一条待确认（Phase1）：POST { id, answer }；道歉类会记成教训 */
  async answerQuestion(req) {
    const id = Number(req.body?.id)
    const answer = String(req.body?.answer ?? '').trim()
    if (!Number.isInteger(id) || id <= 0) return Result.error('缺少 id')
    if (!answer) return Result.error('回答不能为空')
    if (!this._rateLimit(req, 'lumi.question.answer', 30)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.question.answer', String(id), answer.slice(0, 80))
      const r = await this.lumiService.answerQuestion(id, answer)
      return Result.ok(r, r.lesson ? '已记下，并学成教训' : '已记下')
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  /** 重建某会话某天的摘要（Phase1）：POST { peer, day }；走溯源审计，不达标退回逐字摘录 */
  async digestRebuild(req) {
    const peer = String(req.body?.peer ?? '').trim()
    const day = String(req.body?.day ?? '').trim()
    if (!peer || !/^\d{8}$/.test(day)) return Result.error('参数不对：需要 peer 和 8 位日期 day')
    if (!/^(private|group):/.test(peer)) return Result.error('peer 格式不对')
    if (!this._rateLimit(req, 'lumi.digest.rebuild', 20)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.digest.rebuild', `${peer}/${day}`, '')
      const r = await this.lumiService.rebuildDigest(peer, day)
      const tip = r.audit?.fallback ? '摘要不可靠，已退回逐字摘录' : `摘要已重建（溯源覆盖 ${Math.round((r.audit?.coverage ?? 0) * 100)}%）`
      return Result.ok(r, tip)
    } catch (e) {
      return Result.error(`重建失败：${e?.message || e}`)
    }
  }

  /** 批量重建低覆盖旧摘要（Phase1 尾巴）：POST { limit? }，默认 20 条上限 */
  async digestRebuildLow(req) {
    const limit = Math.max(1, Math.min(30, Number(req.body?.limit) || 20))
    if (!this._rateLimit(req, 'lumi.digest.rebuildlow', 6)) return Result.error('操作过于频繁，请稍后再试（批量重建很慢/费 token）')
    try {
      this._audit(req, 'lumi.digest.rebuildlow', String(limit), '')
      const r = await this.lumiService.rebuildLowDigest(limit)
      return Result.ok(r, `批量重建：尝试 ${r.tried}，通过 ${r.ok}，退回摘录 ${r.fallback}，失败 ${r.failed}`)
    } catch (e) {
      return Result.error(`批量重建失败：${e?.message || e}`)
    }
  }

  /** 老师记忆审计结果（Phase3，只读） */
  async teacherAudit(req) {
    try {
      return Result.ok(this.lumiService.teacherAudit({ limit: 6 }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 手动触发一次老师记忆审计（调异源老师端点，较慢） */
  async teacherAuditRun(req) {
    if (!this._rateLimit(req, 'lumi.teacher.audit', 6)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.teacher.audit', 'manual', '')
      const r = await this.lumiService.runTeacherAudit()
      if (!r?.ok) if (r?.why) return Result.error(`没审成：${r.why}`)
      if (r?.found > 0) return Result.ok(r, `老师发现 ${r.found} 条可疑（只报告，不改记忆）`)
      return Result.ok(r, '老师审了一遍，没发现明显问题')
    } catch (e) {
      return Result.error(`审计失败：${e?.message || e}`)
    }
  }

  /** 老师主动消息审计结果（Phase3，只读） */
  async proactiveAudit(req) {
    try {
      return Result.ok(this.lumiService.proactiveAudit({ limit: 4 }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 手动触发一次老师主动消息审计 */
  async proactiveAuditRun(req) {
    if (!this._rateLimit(req, 'lumi.teacher.proaudit', 6)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.teacher.proaudit', 'manual', '')
      const r = await this.lumiService.runProactiveAudit()
      if (!r?.ok && r?.why) return Result.error(`没审成：${r.why}`)
      if (r?.suspect > 0) return Result.ok(r, `老师看了 ${r.count} 条主动消息，挑出 ${r.suspect} 条可疑`)
      return Result.ok(r, `老师看了 ${r.count} 条主动消息，没发现明显问题`)
    } catch (e) {
      return Result.error(`审计失败：${e?.message || e}`)
    }
  }

  /** learn 换模型 replay 结果（Phase3，只读） */
  async learnReplay(req) {
    try {
      return Result.ok(this.lumiService.learnReplay({ limit: 4 }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 手动触发一次 learn 换模型 replay */
  async learnReplayRun(req) {
    if (!this._rateLimit(req, 'lumi.teacher.learnreplay', 6)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.teacher.learnreplay', 'manual', '')
      const r = await this.lumiService.runLearnReplay()
      if (!r?.ok && r?.why) return Result.error(`没跑成：${r.why}`)
      if (r?.disagree > 0) return Result.ok(r, `老师复核 ${r.total} 条，${r.disagree} 条不同意（只报告，不改她的经验）`)
      return Result.ok(r, `老师复核 ${r.total} 条，都同意`)
    } catch (e) {
      return Result.error(`replay 失败：${e?.message || e}`)
    }
  }

  /** 每日体检日报（Phase3，只读） */
  async healthReport(req) {
    try {
      return Result.ok(this.lumiService.healthReport({ limit: 7 }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 手动生成一份体检日报（只读数据、不调模型） */
  async healthReportRun(req) {
    if (!this._rateLimit(req, 'lumi.health.report', 6)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.health.report', 'manual', '')
      const r = await this.lumiService.runHealthReport()
      return Result.ok(r, `体检日报已生成：${r.errors} 错 / ${r.warns} 警告`)
    } catch (e) {
      return Result.error(`生成失败：${e?.message || e}`)
    }
  }

  /** 记忆注入可视化（Phase3，只读）：最近 N 轮 prompt 带进了哪些块、哪些被预算裁了 */
  async injectionLog(req) {
    try {
      return Result.ok(this.lumiService.injectionLog({
        limit: Number(req.query?.limit) || 8,
        peer: String(req.query?.peer ?? '').trim()
      }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 主动消息质量（Phase2，只读）：近 N 天主动消息发出后 60 分钟内有没有人理 */
  async proactiveQuality(req) {
    try {
      return Result.ok(this.lumiService.proactiveQuality({
        days: Number(req.query?.days) || 14,
        windowMin: Number(req.query?.windowMin) || 60
      }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 群话量档位建议（Phase2，只读）：近 7 天翻牌→接话率 */
  async talkAdvice(req) {
    try {
      return Result.ok(this.lumiService.talkAdvice({ days: Number(req.query?.days) || 7 }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 事实冲突/知识更新列表（只读） */
  async factIssues(req) {
    try {
      return Result.ok(this.lumiService.factIssues({ limit: 30 }))
    } catch (e) {
      return Result.error(`读取失败：${e?.message || e}`)
    }
  }

  /** 裁决事实冲突（Phase1 尾巴）：POST { peer, k, a, b, action: keep-old|accept-new|pin } */
  async factResolve(req) {
    const peer = String(req.body?.peer ?? '').trim()
    const action = String(req.body?.action ?? '').trim()
    const target = { k: String(req.body?.k ?? ''), a: String(req.body?.a ?? ''), b: String(req.body?.b ?? '') }
    if (!peer || !target.k) return Result.error('缺少 peer / k')
    if (!['keep-old', 'accept-new', 'pin'].includes(action)) return Result.error('action 只支持 keep-old / accept-new / pin')
    if (!this._rateLimit(req, 'lumi.fact.resolve', 30)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.fact.resolve', `${peer}/${target.k}`, action)
      const r = await this.lumiService.resolveFactConflict(peer, target, action)
      return Result.ok(r, action === 'accept-new' ? '已采纳新说法' : (action === 'pin' ? '已钉住旧说法' : '已保留旧说法'))
    } catch (e) {
      return Result.error(`裁决失败：${e?.message || e}`)
    }
  }

  /** 召回缺口总览（只读） */
  async memoryRecall(req) {
    try {
      const force = String(req?.query?.force || '') === '1'
      return Result.ok(this.lumiService.memoryRecall({ force }))
    } catch (e) {
      return Result.error(`读取召回缺口失败：${e?.message || e}`)
    }
  }

  /** 说话方式层总览（只读） */
  async memoryStyles() {
    try {
      return Result.ok(this.lumiService.memoryStyles())
    } catch (e) {
      return Result.error(`读取说话方式失败：${e?.message || e}`)
    }
  }

  /** 在场人物锚点镜像（只读） */
  async memoryWho() {
    try {
      return Result.ok(this.lumiService.memoryWho())
    } catch (e) {
      return Result.error(`读取在场人物失败：${e?.message || e}`)
    }
  }

  /** 禁记词总览（只读） */
  async memoryForget() {
    try {
      return Result.ok(this.lumiService.memoryForget())
    } catch (e) {
      return Result.error(`读取禁记词失败：${e?.message || e}`)
    }
  }

  /** 对话质量采样（只读） */
  async memoryQuality() {
    try { return Result.ok(this.lumiService.memoryQuality()) }
    catch (e) { return Result.error(`读取质量采样失败：${e?.message || e}`) }
  }

  /** RP 总览（只读） */
  async memoryRp() {
    try { return Result.ok(this.lumiService.memoryRp()) }
    catch (e) { return Result.error(`读取 RP 状态失败：${e?.message || e}`) }
  }

  /** 当前构建标记（只读） */
  async memoryBuild() {
    try {
      return Result.ok(this.lumiService.memoryBuild())
    } catch (e) {
      return Result.error(`读取构建标记失败：${e?.message || e}`)
    }
  }

  /**
   * 改一条事实。整个面板唯一的写接口。
   * action: update（改文案/重要度）| pin | unpin | delete
   */
  async editFact(req) {
    const body = req.body ?? {}
    const peer = String(body.peer ?? '').trim()
    const k = String(body.k ?? '').trim()
    if (!peer || !k) return Result.error('缺少 peer 或 k')
    if (!this._rateLimit(req, 'lumi.fact', 20)) return Result.error('操作过于频繁，请稍后再试')

    const action = ['update', 'pin', 'unpin', 'delete'].includes(body.action) ? body.action : 'update'
    try {
      this._audit(req, `lumi.fact.${action}`, peer, String(k).slice(0, 80))
      const r = this.lumiService.saveFact({
        peer,
        k,
        v: body.v,
        oldV: body.oldV,
        importance: body.importance,
        pinned: body.pinned,
        valence: body.valence,
        action,
      })
      if (!r?.ok) return Result.error(r?.error || '保存失败')
      return Result.ok(r, action === 'delete' ? '已删除' : '已保存')
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  /** 价值判断标注：把挂起标成好/不好、教一句、删一条（2026-12-04） */
  async valueWrite(req) {
    const body = req.body ?? {}
    const action = ['settle', 'drop-pending', 'teach', 'pend', 'drop-lesson'].includes(body.action) ? body.action : 'settle'
    if (!this._rateLimit(req, 'lumi.value', 30)) return Result.error('操作过于频繁，请稍后再试')
    const good = Number(body.good) >= 0 ? 1 : -1
    try {
      this._audit(req, `lumi.value.${action}`, String(body.id ?? body.text ?? '').slice(0, 40), `${action}/${good}`)
      const r = this.lumiService.valueWrite({
        action,
        id: String(body.id ?? ''),
        text: String(body.text ?? ''),
        good,
        who: String(body.who ?? ''),
      })
      if (!r?.ok) return Result.error(r?.error || '标注失败')
      return Result.ok(r, '已记下')
    } catch (e) {
      return Result.error(`标注失败：${e?.message || e}`)
    }
  }

  /** 未完之事：完成 / 放弃 */
  async loopAction(req) {
    const body = req.body ?? {}
    const peer = String(body.peer ?? '').trim()
    const v = String(body.v ?? '').trim()
    if (!peer || !v) return Result.error('缺少 peer 或 v')
    const action = body.action === 'drop' ? 'drop' : 'done'
    if (!this._rateLimit(req, 'lumi.loop', 20)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, `lumi.loop.${action}`, peer, String(v).slice(0, 80))
      const r = this.lumiService.loopAction({ peer, v, action })
      if (!r?.ok) return Result.error(r?.error || '处理失败')
      return Result.ok(r, action === 'drop' ? '已放弃' : '已完成')
    } catch (e) {
      return Result.error(`未完之事处理失败：${e?.message || e}`)
    }
  }

  /** 房间页本体（自包含 html，iframe 按需加载） */
  async memoryRoom(req, res) {
    try {
      const p = this.lumiService.roomPath()
      if (!p) return Result.error('房间页不存在')
      let html = fs.readFileSync(p, 'utf8')
      // 2026-12-15：后台「房间」= 她此刻的实时窗口。
      // 原来直接吐 room.html：页面用的是自己 localStorage/默认（永远春天 14:00 晴 醒着），
      // 跟她的世界（world.json：她在哪、睡没睡、窗外什么天）完全脱节。
      // 这里把真实状态注入 window.__STATE__（跟 #小屋 卡片同一口径），再挂 30 秒轮询；
      // 页面自带的操作台只能改本地状态（会跟真实状态打架），在实时窗里收起。
      try {
        const st = this.lumiService.roomState()
        if (st && html.includes('<body>')) {
          const state = JSON.stringify({
            weather: st.weather, time: st.time, season: st.season,
            doll: st.doll, screen: st.screen, light: st.light
          })
          html = html.replace('<body>', '<body><script>window.__LIVE__=1;window.__STATE__=' + state + ';</script>')
          const bridge = [
            '<script>(function(){',
            'var m=/[?&]token=([^&]+)/.exec(location.search||"");var tk=m?decodeURIComponent(m[1]):"";',
            'var s=document.createElement("style");s.textContent="#panel{display:none!important}#stage-wrap{width:100%;padding:0;justify-content:center}";document.head.appendChild(s);',
            'var chip=document.createElement("div");',
            'chip.style.cssText="position:fixed;left:14px;top:14px;z-index:99;padding:5px 11px;border-radius:99px;font:12px/1.5 system-ui,Microsoft YaHei;color:#e8f1fb;background:rgba(16,26,48,.62);border:1px solid rgba(178,212,255,.25);backdrop-filter:blur(6px)";',
            'chip.textContent="她的此刻 · 同步中…";document.body.appendChild(chip);',
            'var WN={clear:"晴",cloudy:"多云",rain:"雨",snow:"雪"};',
            'function paint(st){try{if(st&&typeof st==="object"){chip.textContent="她此刻 · "+(WN[st.weather]||"窗外看不出")+" · "+String(st.time).padStart(2,"0")+":00 · "+(st.doll==="sleep"?"睡着":"醒着")}}catch(e){}}',
            'paint(window.__STATE__);',
            'function pull(){if(!tk)return;fetch("/guoba/api/admin/lumi/memory/room/state?token="+encodeURIComponent(tk),{credentials:"same-origin",cache:"no-store"}).then(function(r){return r.json()}).then(function(j){var st=j&&(j.result||j.data);if(st&&typeof st==="object"){try{if(window.__setAndRender)window.__setAndRender(st)}catch(e){}paint(st)}}).catch(function(){})}',
            'setInterval(pull,30000);',
            '})();</script></body>'
          ].join('')
          html = html.replace('</body>', bridge)
        }
      } catch { /* 注入失败就发原页，不影响打开 */ }
      res.type('text/html')
      // 房间内容会随插件更新而变（且已瘦身到 ~30KB），不缓存，避免后台仍显示旧房间
      res.set('Cache-Control', 'no-cache')
      res.send(html)
      return Result.VOID
    } catch (e) {
      return Result.error(`读取房间页失败：${e?.message || e}`)
    }
  }

  /** 房间实时状态：她此刻的天气/时间/季节/睡没睡（后台房间窗 30 秒轮询） */
  async memoryRoomState() {
    try {
      return Result.ok(this.lumiService.roomState())
    } catch (e) {
      return Result.error(`读取房间状态失败：${e?.message || e}`)
    }
  }

  /** 房间日常视频（睡觉 / 玩手机 / 用电脑的参考片段，按需加载，支持 Range 便于 seek） */
  async memoryRoomVideo(req, res) {
    try {
      const room = this.lumiService.roomPath()
      if (!room) return Result.error('房间页不存在')
      const p = path.join(path.dirname(room), 'actions.mp4')
      if (!fs.existsSync(p)) return Result.error('日常视频不存在')
      const size = fs.statSync(p).size
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '')
      res.set('Cache-Control', 'no-cache')
      res.set('Accept-Ranges', 'bytes')
      res.type('video/mp4')
      if (m) {
        const start = m[1] ? parseInt(m[1], 10) : 0
        const end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1
        if (start >= size || end < start) {
          res.status(416).set('Content-Range', `bytes */${size}`).end()
          return Result.VOID
        }
        res.status(206)
        res.set('Content-Range', `bytes ${start}-${end}/${size}`)
        res.set('Content-Length', String(end - start + 1))
        fs.createReadStream(p, { start, end }).pipe(res)
      } else {
        res.set('Content-Length', String(size))
        fs.createReadStream(p).pipe(res)
      }
      return Result.VOID
    } catch (e) {
      return Result.error(`读取日常视频失败：${e?.message || e}`)
    }
  }

  /* 形象资产管理：图片本体走 base64 dataURL（JSON 50mb 上限足够） */
  async portraitSave(req) {
    if (!this._rateLimit(req, 'lumi.portrait', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.portrait.save', 'ying', '')
      const r = this.lumiService.savePortrait(req.body?.dataUrl)
      if (!r?.ok) return Result.error(r?.error || '保存失败')
      return Result.ok(r, '立绘已更换')
    } catch (e) { return Result.error(`保存失败：${e?.message || e}`) }
  }

  async referenceSave(req) {
    if (!this._rateLimit(req, 'lumi.reference', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.reference.save', 'ying', '')
      const r = this.lumiService.saveReference(req.body?.dataUrl)
      if (!r?.ok) return Result.error(r?.error || '保存失败')
      return Result.ok(r, '设定图已更新')
    } catch (e) { return Result.error(`保存失败：${e?.message || e}`) }
  }

  async memoryRoles() {
    try { return Result.ok(this.lumiService.listRoleFiles()) }
    catch (e) { return Result.error(`读取角色失败：${e?.message || e}`) }
  }

  async roleUpload(req) {
    if (!this._rateLimit(req, 'lumi.role.upload', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.role.upload', String(req.body?.filename ?? '').slice(0, 40), '')
      const r = this.lumiService.saveRoleFile(req.body?.filename, req.body?.text)
      if (!r?.ok) return Result.error(r?.error || '上传失败')
      return Result.ok(r, '角色设定已保存')
    } catch (e) { return Result.error(`上传失败：${e?.message || e}`) }
  }

  async rpAllowed(req) {
    if (!this._rateLimit(req, 'lumi.rp.allowed', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.rp.allowed', '', String(req.body?.uids ?? '').slice(0, 60))
      const r = this.lumiService.setRpAllowed(req.body?.uids)
      if (!r?.ok) return Result.error(r?.error || '保存失败')
      return Result.ok(r, '白名单已更新')
    } catch (e) { return Result.error(`保存失败：${e?.message || e}`) }
  }

  async roleDelete(req) {
    if (!this._rateLimit(req, 'lumi.role.delete', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.role.delete', String(req.body?.file ?? '').slice(0, 40), '')
      const r = this.lumiService.deleteRoleFile(req.body?.file)
      if (!r?.ok) return Result.error(r?.error || '删除失败')
      return Result.ok(r, '角色设定已删除')
    } catch (e) { return Result.error(`删除失败：${e?.message || e}`) }
  }

  async stickerUpload(req) {
    if (!this._rateLimit(req, 'lumi.sticker.upload', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.sticker.upload', '', String(req.body?.caption ?? '').slice(0, 60))
      const r = this.lumiService.uploadSticker(req.body?.dataUrl, req.body?.caption)
      if (!r?.ok) return Result.error(r?.error || '上传失败')
      return Result.ok(r, '表情已上传')
    } catch (e) { return Result.error(`上传失败：${e?.message || e}`) }
  }

  async stickerCaption(req) {
    if (!this._rateLimit(req, 'lumi.sticker.caption', 20)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.sticker.caption', String(req.body?.file ?? ''), String(req.body?.caption ?? '').slice(0, 60))
      const r = this.lumiService.setStickerCaption(req.body?.file, req.body?.caption)
      if (!r?.ok) return Result.error(r?.error || '保存失败')
      return Result.ok(r, '标注已更新')
    } catch (e) { return Result.error(`保存失败：${e?.message || e}`) }
  }

  async stickerDelete(req) {
    if (!this._rateLimit(req, 'lumi.sticker.delete', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.sticker.delete', String(req.body?.file ?? ''), '')
      const r = this.lumiService.deleteSticker(req.body?.file)
      if (!r?.ok) return Result.error(r?.error || '删除失败')
      return Result.ok(r, '已删除')
    } catch (e) { return Result.error(`删除失败：${e?.message || e}`) }
  }

  /** 表情包与立绘清单（不含内容） */
  async memoryGallery() {
    try {
      return Result.ok(this.lumiService.stickerGallery())
    } catch (e) {
      return Result.error(`读取表情包失败：${e?.message || e}`)
    }
  }

  /**
   * 图片本体。沿用图库（atlas-img）的做法：buffer + mime + 一天缓存，
   * token 放 query 里，<img> 才带得上鉴权。
   */
  async memoryMedia(req, res) {
    try {
      const p = this.lumiService.mediaPath(String(req.query?.kind ?? 'sticker'), String(req.query?.file ?? ''))
      if (!p) return Result.error('文件不存在')
      const mime = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'}[path.extname(p).toLowerCase()] || 'image/png'
      res.type(mime)
      res.set('Cache-Control', 'private, max-age=86400')
      res.send(fs.readFileSync(p))
      return Result.VOID
    } catch (e) {
      return Result.error(`读取图片失败：${e?.message || e}`)
    }
  }

  /** 实时数：轻量轮询（前端 10s 一次，页面隐藏时暂停） */
  async live() {
    try {
      return Result.ok(this.lumiService.live())
    } catch (e) {
      return Result.error(`读取实时数据失败：${e?.message || e}`)
    }
  }

  /** 日记：她自己写的第一人称记录（一天一条，次日补写昨天） */
  async diarySave(req) {
    if (!this._rateLimit(req, 'lumi.diary.save', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      const body = req.body ?? {}
      this._audit(req, 'lumi.diary.save', String(body.day ?? ''), String(body.text ?? '').slice(0, 80))
      const r = this.lumiService.saveDiary({ day: body.day, text: body.text })
      if (!r?.ok) return Result.error(r?.error || '保存失败')
      return Result.ok(r, '已保存')
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  async diary(req) {
    try {
      return Result.ok(this.lumiService.diary({
        limit: Number(req.query?.limit) || 60,
      }))
    } catch (e) {
      return Result.error(`读取日记失败：${e?.message || e}`)
    }
  }

  /** 日报：她的一天聚合（只读） */
  /** 微博只读学习（2026-12-20）：只读聚合，cookie 只返回 hasCookie 布尔 */
  async weibo() {
    try {
      return Result.ok(this.lumiService.weibo())
    } catch (e) {
      return Result.error(`读取微博学习数据失败：${e?.message || e}`)
    }
  }

  async daily(req) {
    try {
      return Result.ok(this.lumiService.daily({ day: String(req.query?.day || "") }))
    } catch (e) {
      return Result.error("读取日报失败：" + (e?.message || e))
    }
  }

  /** 她的决定：决策中枢留痕（P1 观察期，dry-run 只读） */
  async agency(req) {
    try {
      return Result.ok(this.lumiService.agency({
        limit: Number(req.query?.limit) || 80,
      }))
    } catch (e) {
      return Result.error(`读取决策留痕失败：${e?.message || e}`)
    }
  }

  /** 今天：她这一天怎么过的 */
  /** 她的一天：计划/上课/心事/世界反馈/自我时间线/话题偏好/心情底子 */
  async life() {
    try {
      return Result.ok(this.lumiService.life())
    } catch (e) {
      return Result.error(`读取她的一天失败：${e?.message || e}`)
    }
  }

  async day() {
    try {
      return Result.ok(this.lumiService.day())
    } catch (e) {
      return Result.error(`读取今天失败：${e?.message || e}`)
    }
  }

  /** 说法演化：她养成的说法（生效中）+ 等他批准的 */
  async drift() {
    try {
      return Result.ok(this.lumiService.drift())
    } catch (e) {
      return Result.error(`读取说法失败：${e?.message || e}`)
    }
  }

  async driftAction(req) {
    if (!this._rateLimit(req, 'lumi.drift', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      const body = req.body ?? {}
      // 人格漂移审批会改写人设，必须留痕
      this._audit(req, `lumi.drift.${body.action ?? 'unknown'}`, String(body.id ?? ''), '')
      const r = this.lumiService.driftAction({ id: body.id, action: body.action })
      if (!r?.ok) return Result.error(r?.error || '操作失败')
      return Result.ok(r, body.action === 'approve' ? '已生效' : '已驳回')
    } catch (e) {
      return Result.error(`操作失败：${e?.message || e}`)
    }
  }

  /**
   * 老师待采纳 → 一键采纳（2026-12-15）：把「收下这条毛病当经验」放进 lumi 的队列
   * （dataDir/teacher-adopt.json），lumi 每 15 秒的 cron 自己取走、调 learn.adoptIssue，
   * 跟 #荧 老师 采纳 <序号> 同一条路。不直接改 learn.json——那份文件有内存 cache。
   */
  async teacherAdopt(req) {
    const body = req.body ?? {}
    const issue = String(body.issue ?? '').trim()
    if (!issue) return Result.error('缺少问题类型')
    if (!this._rateLimit(req, 'lumi.teacher.adopt', 20)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.teacher.adopt', issue, String(body.why ?? '').slice(0, 60))
      const r = this.lumiService.teacherAdopt({
        issue,
        why: String(body.why ?? ''),
        answer: String(body.answer ?? ''),
        by: 'panel',
      })
      if (!r?.ok) return Result.error(r?.error || '提交失败')
      return Result.ok(r, r.dup ? '这条刚提交过，正在等它收下' : '已放到她的案头，十几秒内收成经验')
    } catch (e) {
      return Result.error(`提交失败：${e?.message || e}`)
    }
  }

  /** 长期记忆：副库（只追加不删），按人/群分文件 */
  async longterm(req) {
    try {
      return Result.ok(this.lumiService.longterm({
        limit: Number(req.query?.limit) || 24,
      }))
    } catch (e) {
      return Result.error(`读取长期记忆失败：${e?.message || e}`)
    }
  }

  /** bot 运行时信息（在线号 / 适配器 / 好友与群数） */
  async bot() {
    try {
      return Result.ok(this.lumiService.botInfo())
    } catch (e) {
      return Result.error(`读取 bot 信息失败：${e?.message || e}`)
    }
  }

  /** 好友详情：资料 + 好感 + 事实卡 + 最近对话 */
  async friend(req) {
    const id = String(req.query?.id ?? '').trim()
    if (!id) return Result.error('缺少好友 id')
    try {
      const data = this.lumiService.friendDetail(id)
      if (!data) return Result.error(`找不到好友：${id}`)
      return Result.ok(data)
    } catch (e) {
      return Result.error(`读取好友详情失败：${e?.message || e}`)
    }
  }

  /** 群详情：资料 + 成员 + 主动开口 + 最近对话 */
  async group(req) {
    const id = String(req.query?.id ?? '').trim()
    if (!id) return Result.error('缺少群号')
    try {
      const data = this.lumiService.groupDetail(id)
      if (!data) return Result.error(`找不到群：${id}`)
      return Result.ok(data)
    } catch (e) {
      return Result.error(`读取群详情失败：${e?.message || e}`)
    }
  }

  /** 会话消息翻页（before 传上一页最早一条的时间戳） */
  async messages(req) {
    const peer = String(req.query?.peer ?? '').trim()
    if (!peer) return Result.error('缺少会话（peer）')
    try {
      return Result.ok(this.lumiService.messages(peer, {
        limit: Number(req.query?.limit) || 60,
        before: Number(req.query?.before) || 0,
      }))
    } catch (e) {
      return Result.error(`读取聊天记录失败：${e?.message || e}`)
    }
  }

  /**
   * 单个群的主动开口开关。
   * 只动 config.override.yaml 的 proactive.groups；lumi 那边 watchFile 盯着这个文件，
   * 2 秒内自己重载，不用重启 bot。
   */
  async setProactiveGroup(req) {
    const id = String(req.body?.id ?? '').trim()
    const enabled = req.body?.enabled === true
    if (!id) return Result.error('缺少群号')
    if (!this._rateLimit(req, 'lumi.proactive.group', 20)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.proactive.group', id, enabled ? 'on' : 'off')
      const data = this.lumiService.setProactiveGroup(id, enabled)
      return Result.ok(data, enabled ? '已开启这个群的主动开口' : '已关闭这个群的主动开口')
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  /** 好友 AI 开启（进 / 移出私聊白名单 gate.users） */
  async setGateUser(req) {
    const id = String(req.body?.id ?? '').trim()
    const enabled = req.body?.enabled === true
    if (!id) return Result.error('缺少好友 id')
    if (!this._rateLimit(req, 'lumi.gate.user', 20)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.gate.user', id, enabled ? 'on' : 'off')
      const data = this.lumiService.setGateUser(id, enabled)
      return Result.ok(data, enabled ? '已开启这个好友的 AI' : '已关闭这个好友的 AI')
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  /** 群 AI 开启（进 / 移出群白名单 gate.groups） */
  async setGateGroup(req) {
    const id = String(req.body?.id ?? '').trim()
    const enabled = req.body?.enabled === true
    if (!id) return Result.error('缺少群号')
    if (!this._rateLimit(req, 'lumi.gate.group', 20)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.gate.group', id, enabled ? 'on' : 'off')
      const data = this.lumiService.setGateGroup(id, enabled)
      return Result.ok(data, enabled ? '已开启这个群的 AI' : '已关闭这个群的 AI')
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  /** 好友主动开口（proactive.users） */
  async setProactiveUser(req) {
    const id = String(req.body?.id ?? '').trim()
    const enabled = req.body?.enabled === true
    if (!id) return Result.error('缺少好友 id')
    if (!this._rateLimit(req, 'lumi.proactive.user', 20)) return Result.error('操作过于频繁，请稍后再试')
    try {
      this._audit(req, 'lumi.proactive.user', id, enabled ? 'on' : 'off')
      const data = this.lumiService.setProactiveUser(id, enabled)
      return Result.ok(data, enabled ? '已开启这个好友的主动开口' : '已关闭这个好友的主动开口')
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  /** 控制台：读合并后的运行配置（安全子集） */
  async consoleConfig() {
    try {
      return Result.ok(this.lumiService.consoleConfig())
    } catch (e) {
      return Result.error(`读取配置失败：${e?.message || e}`)
    }
  }

  /**
   * 控制台：保存运行配置。白名单外的键后端直接忽略。
   * config.override.yaml 是 watchFile 热重载的，保存后 2 秒内生效，不用重启。
   */
  async consoleConfigSave(req) {
    if (!this._rateLimit(req, 'lumi.config.save', 10)) return Result.error('操作过于频繁，请稍后再试')
    try {
      // 只记键名不记值（配置里可能有 API key）
      this._audit(req, 'lumi.config.save', 'config.override.yaml', Object.keys(req.body ?? {}).join(','))
      const r = this.lumiService.saveConsoleConfig(req.body ?? {})
      if (!r?.ok) return Result.error(r?.error || '保存失败')
      return Result.ok(r, `已保存 ${r.applied.length} 项，2 秒内自动生效`)
    } catch (e) {
      return Result.error(`保存失败：${e?.message || e}`)
    }
  }

  /**
   * 控制台：受控重启（统一走 BotActions.doRestart）。
   *
   * 原先这里直接 process.exit(0)，绕过 Bot.restart() 的 redisExit()（等 Redis 存盘）、
   * start_type 分支和插件退出清理；且与后台其它重启入口（BotController/CronService）
   * 走的主体 Restart 类是两套机制。现统一到 BotActions，保证三个入口行为一致：
   * 先回响应 → 延迟触发 → 走主体优雅重启 → pm2 拉起。
   */
  async restart(req) {
    // 进程级操作：前端 ConsoleTab 已有两段式武装确认（restartArmed），
    // 后端这里做限流 + 审计，操作码提到 system:write（仅 super），三重收紧。
    if (!this._rateLimit(req, 'lumi.restart', 2, 120_000)) return Result.error('操作过于频繁，请稍后再试')
    this._audit(req, 'system.restart', 'bot-process', 'via lumi panel')
    setTimeout(() => {
      try { BotActions.doRestart() } catch (e) {
        logger?.error?.('[Lumi] 统一重启失败，回退 process.exit：' + (e?.message || e))
        try { process.exit(0) } catch {}
      }
    }, 800)
    return Result.ok({ exitIn: 800 }, '重启指令已发出，bot 将在几秒内重新上线')
  }
}
