// host-precompact.mjs — 从 index.mjs apply 闭包机械下沉的宿主模块（行为不变）。
import { readContextWindowTokens, sessionEvents, surfaceNodesOf } from './host-core.mjs'
import { MARKER_SOURCE_KIND, COMPACT_STATS_RECORD_TYPE } from './constants.mjs'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { buildCompactionStats, countSummarizedSteps, measureSummaryTokens, pickTokensBefore, pickTokensAfter } from './compaction-stats.mjs'
import { createPrecompactManager, measureContextTokens, measurePressureSignals } from './precompact.mjs'
import { installCompactionOverride, resolveCompactionPolicy, resolveRetainBudgetTokens } from './compaction-engine.mjs'
import { messageOf } from './errors.mjs'
import { COMPACT_FRAMING_LINE, detectTurnState, planCompact, stripTurnFramingLines, turnFraming } from './compaction.mjs'
import { stripTeamHint } from './squad-team-hint.mjs'
import { buildContextPanel } from './context-panel.mjs'
import { estimateSessionTokens, shrinkOldToolResults } from './tool-prune.mjs'
import { shrinkBeforeSummary } from './shrink-before-summary.mjs'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { loadBreakerState, reduceCompactionBreaker, saveBreakerState } from './compaction-breaker.mjs'

export function createHostPrecompact(deps) {
  const { ctx, dataDirOf, getLive, handoffHost, warn } = deps
  const activity = { mostRecentSessionId: '' }
  // #42 压缩熔断：状态按 sessionId 持久化在插件数据目录。
  const breakerDir = () => { try { return typeof dataDirOf === 'function' ? dataDirOf() : undefined } catch { return undefined } }
  const breakerStateOf = (sessionId) => loadBreakerState(breakerDir(), sessionId)
  const saveBreaker = (sessionId, state) => saveBreakerState(breakerDir(), sessionId, state)
  const breakerTriggerBySession = new Map()
  async function notifyUser(agent, text) {
    if (!agent || typeof agent.followup !== 'function') { warn('kt-rewind: 压缩熔断挂起但当前无用户可见通知通道'); return false }
    try {
      await agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin:kt-rewind-notice' } }))
      return true
    } catch (error) {
      warn(`kt-rewind: 压缩熔断用户通知失败: ${messageOf(error)}`)
      return false
    }
  }
  // 后台预写草稿管理器（纯内存；不写会话事件/归档，回退与压缩时自动作废）
  const precompact = deps.precompact ?? createPrecompactManager({
    getLive,
    warn,
    isAutoCompactionSuspended: sessionId => breakerStateOf(sessionId).phase === 'suspended',
    generate: async ({ sessionId, signal, shadowedSeqs, batchTokens, modelContextWindow }) => {
      const session = resolveSessionForPrecompact(sessionId)
      if (!session) return { ok: false, error: '预写时会话不可用' }
      const { runProgressSummary } = await import('./compaction-host.mjs')
      const r = await runProgressSummary({
        ctx, dataDir: dataDirOf(), sessionId, session, events: sessionEvents(session),
        plan: { shadowedSeqs },
        focus: '', batchTokens, modelContextWindow, signal, warn,
      })
      if (!r || r.ok !== true || typeof r.markdown !== 'string') return { ok: false, error: r?.error || '预写摘要未产出正文' }
      return { ok: true, markdown: r.markdown, provider: r.provider, model: r.model }
    },
  })
  try { ctx.effect(() => () => precompact.dispose(), 'kt-rewind.precompact.dispose') } catch { /* noop */ }

  function resolveSessionForPrecompact(sessionId) {
    try {
      const s = ctx.get('sessions')?.get?.(sessionId)
      if (s) return s
    } catch { /* noop */ }
    try { return ctx.get('agents')?.get?.(sessionId)?.session } catch { return undefined }
  }

  // 非 tool/result 的 surface replace（回退/删除标记、压缩交接文档、撤销标记）一律作废预写草稿；
  // 只有插件回退/删除标记进入回退冷静期，压缩替换只递增 epoch 清草稿。
  /** 记录最近产生事件的会话（多会话并存/回退分叉后，设置页用量必须跟随正在交互的会话）。 */
  function noteActiveSession(session) {
    try {
      if (session?.id !== undefined && session?.id !== null && String(session.id) !== '') activity.mostRecentSessionId = String(session.id)
    } catch { /* noop */ }
  }
  ctx.on('session/event', (session, event) => {
    noteActiveSession(session)
    try {
      if (!session || !event || event.type === 'tool/result') return
      if (event.type === 'user/message' && event.surfaceOp?.op === 'replace' && String(event.data?.source?.kind || '') === 'compact-checkpoint') {
        const pending = pendingAutoStats.get(String(session.id))
        if (pending) {
          pendingAutoStats.delete(String(session.id))
          // 宿主 append 已同步完成、projection 已更新；微任务中读压缩后同源计量并写账目记录。
          queueMicrotask(() => {
            try {
              const sessionId = String(session.id)
              let tokensAfter
              try { tokensAfter = pickTokensAfter(readContextUsage(sessionId)) } catch { /* 计量失败不阻塞 */ }
              const stats = buildCompactionStats({
                mode: pending.mode,
                stepsSummarized: pending.stepsSummarized,
                tokensBefore: pending.tokensBefore,
                tokensAfter,
                summaryTokens: pending.summaryTokens,
                durationMs: Date.now() - pending.startedAt,
              })
              if (stats) {
                appendPluginRecord(session, COMPACT_STATS_RECORD_TYPE, {
                  markerSeq: event.seq, startSeq: event.surfaceOp.startSeq, endSeq: event.surfaceOp.endSeq, stats,
                })
              }
            } catch (error) {
              try { warn(`kt-rewind: 自动压缩账目写入降级: ${messageOf(error)}`) } catch { /* noop */ }
            }
          })
        }
      }
      if (event.type === 'turn/end') {
        handoffHost.scheduleTurnEndPrebuild?.(session)
        return
      }
      if (event.surfaceOp?.op !== 'replace') return
      const kind = String(event.data?.source?.kind || '')
      precompact.invalidate(String(session.id), { rewind: kind === MARKER_SOURCE_KIND, reason: `surface replace ${kind}` })
      try { handoffHost.invalidateDraft?.(String(session.id)) } catch { /* noop */ }
    } catch { /* 绝不干扰会话事件提交 */ }
  })

  /**
   * 统一拼接最终进度摘要正文 + 用户硬规则原话区 + 机械实时清单 + 元数据注释（不含外层 <compacted-summary> 包装）。
   * 手动压缩再用 composeCompactReplacement 包装；引擎接管直接把返回值交给宿主 frameSummary。
   */
  async function buildCompactDocument({ session, progressMarkdown, focus = '', agent, manual = false, turnState }) {
    const { collectHardRulesBlock, collectMechanicalBlocks, renderMetaComment, parseMetaFromText } = await import('./preserve-blocks.mjs')
    // #44：文档拼装前先按统一瘦身函数在副本上收缩旧工具结果（两遍扫描，只动旧工具结果，不污染原事件）。
    const rawEvents = sessionEvents(session)
    const allEvents = shrinkOldToolResults({ events: rawEvents, planOnly: true }).events
    const bySeq = new Map(allEvents.map(e => [e.seq, e]))
    const surfaceEvents = (session.surface?.nodes || []).map(seq => bySeq.get(seq)).filter(Boolean)
    const hardRules = collectHardRulesBlock({ allEvents, surfaceEvents, focus })

    let prevMechanical = { readFiles: [], modifiedFiles: [] }
    for (let i = surfaceEvents.length - 1; i >= 0; i -= 1) {
      const e = surfaceEvents[i]
      if (e.type === 'user/message' && String(e.data?.source?.kind || '').includes('compact')) {
        const text = (e.data?.content || []).map(b => b?.text || '').join('')
        const meta = parseMetaFromText(text)
        if (meta && (Array.isArray(meta.readFiles) || Array.isArray(meta.modifiedFiles))) {
          prevMechanical = { readFiles: Array.isArray(meta.readFiles) ? meta.readFiles : [], modifiedFiles: Array.isArray(meta.modifiedFiles) ? meta.modifiedFiles : [] }
        }
        break
      }
    }
    const mech = collectMechanicalBlocks({ surfaceEvents, prevMechanical })
    const { collectPreservationFromEvents, buildPreservationAppendix } = await import('./preservation.mjs')
    const carried = buildPreservationAppendix({ ...collectPreservationFromEvents(allEvents, session.surface?.nodes || []), agentRules: [] })
    const { collectLiveStateSnapshot, renderLiveStateBlock, stripLiveStateBlocks } = await import('./live-state.mjs')
    let liveStateBlock = ''
    try {
      const snapshot = await collectLiveStateSnapshot({ ctx, agent, session, warn })
      liveStateBlock = renderLiveStateBlock(snapshot)
    } catch (error) {
      warn(`kt-rewind: live-state 快照采集降级（已跳过）: ${messageOf(error)}`)
    }
    // 旧 <live-state> 一律剥除，只保留本次最新采集（覆盖不累积、不残留已结束成员）；#47 旧 team_hint 不进入摘要素材。
    const progressClean = stripTeamHint(stripLiveStateBlocks(String(progressMarkdown || '').trim()))
    const carriedClean = stripTeamHint(stripLiveStateBlocks(carried))
    const parts = [progressClean, carriedClean, stripTeamHint(hardRules.text), stripTeamHint(liveStateBlock), stripTeamHint(mech.text)]
      .filter(s => typeof s === 'string' && s.trim() !== '')
    const metaText = renderMetaComment({
      ruleSeqs: Array.isArray(hardRules.ruleSeqs) ? hardRules.ruleSeqs : [],
      readFiles: mech.readFiles || [],
      modifiedFiles: mech.modifiedFiles || [],
    })
    const body = parts.join('\n\n') + metaText
    // issue #36：自动路径正文同样带记录框定句；#38：自动/手动路径都按 turn 三态写入开场白与正文尾巴，旧框定行先剥除避免重复。
    // #49：turn 判定只看当前 surface 事件（被回滚/删除的最终回复不再让手动压缩误判 settled）。
    const state = turnState ?? detectTurnState(surfaceEvents, { manual: manual === true, surfaceSeqs: surfaceEvents.map(event => event.seq) })
    const framing = turnFraming(state)
    const cleanBody = stripTurnFramingLines(body)
    return `${COMPACT_FRAMING_LINE}\n\n${framing.opening}\n\n${cleanBody}\n\n${framing.tail}`
  }

  // 自动压缩后台预写：只在接近自动压缩触发线（阈值 - 60,000 token）时尝试启动，内部再做开关与冷静期判定。
  /** @type {Map<string, number>} A 层预警节流：每会话 30s 最多一次，避免每步刷屏。 */
  const pressureWarnedAt = new Map()
  function readSessionRoute(session) {
    try {
      const hdr = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
      const cfg = hdr?.config ?? hdr ?? {}
      const provider = typeof cfg.provider === 'string' ? cfg.provider : ''
      const model = typeof cfg.model === 'string' ? cfg.model : ''
      const maxTokens = Number.isFinite(cfg.maxTokens) && cfg.maxTokens >= 0 ? cfg.maxTokens : undefined
      return { provider, model, maxTokens }
    } catch {
      return { provider: '', model: '', maxTokens: undefined }
    }
  }

  async function precompactTick(agent, options = {}) {
    const session = agent?.session
    if (!session) return
    const live = getLive()
    const route = readSessionRoute(session)
    const hostBaseConfig = (() => { try { return compactionOverride.hostBaseConfig?.() } catch { return undefined } })()
    // 当前会话窗口就地写入压缩引擎配置换算入口，避免全量扫描与跨窗口失真。
    try { compactionOverride.setActiveContextWindow(String(session.id), readContextWindowTokens(ctx, session)) } catch { /* 窗口未知则降级原生 */ }
    // A 层：三路机械计量与预警（零额外模型调用，与压缩阈值共享 token 计量）。
    try {
      const signals = measurePressureSignals({
        session,
        tokenMeter: ctx.get('tokenMeter'),
        warnSteps: live.pressureWarnSteps !== false,
        warnImages: live.pressureWarnImages !== false,
        warnTokens: live.pressureWarnTokens !== false,
      })
      const state = resolveCompactionPolicy({
        thresholdTokens: live.compactThresholdTokens,
        thresholdPercent: live.compactThresholdPercent,
        contextWindow: readContextWindowTokens(ctx, session),
        reservedCompletionTokens: route.maxTokens ?? 0,
        baseConfig: hostBaseConfig,
        provider: route.provider,
        model: route.model,
      })
      if (state.thresholdTruncated) {
        signals.warnings.push(`kt-rewind: ${state.mode === 'percent' ? `compactThresholdPercent ${state.thresholdPercent}%（窗口 ${state.contextWindow} 的 ${Math.floor(state.contextWindow * state.thresholdPercent / 100)} token）` : `compactThresholdTokens ${state.thresholdTokens}`} 被 headroom 截断为 ${state.effectiveThresholdTokens} token（contextWindow=${state.contextWindow}，headroom=${state.headroomTokens}）`)
      }
      const lastWarn = pressureWarnedAt.get(String(session.id))
      const now = Date.now()
      if (signals.warnings.length > 0 && (!lastWarn || now - lastWarn >= 30_000)) {
        pressureWarnedAt.set(String(session.id), now)
        for (const warning of signals.warnings) warn(warning)
      }
    } catch (error) {
      warn(`kt-rewind: pressure metering failed: ${messageOf(error)}`)
    }
    let contextTokens
    let contextWindow
    let usageMeasured = false
    try {
      const tm = ctx.get('tokenMeter')
      const p = measureContextTokens(tm, session)
      if (p) {
        if (Number.isFinite(p.tokens)) { contextTokens = p.tokens; usageMeasured = true }
        else if (Number.isFinite(p.projectedTokens)) { contextTokens = p.projectedTokens; usageMeasured = true }
        if (Number.isFinite(p.contextWindow) && p.contextWindow > 0) contextWindow = p.contextWindow
      }
    } catch { /* fallback 到最近 usage */ }
    if (!contextWindow) contextWindow = readContextWindowTokens(ctx, session)
    if (!contextWindow || contextWindow <= 0) return
    if (!Number.isFinite(contextTokens)) {
      const tail = sessionEvents(session).slice(-120)
      for (let i = tail.length - 1; i >= 0; i -= 1) {
        const u = tail[i]?.type === 'assistant/message' ? tail[i].data?.usage : undefined
        if (u) { contextTokens = (u.inputTokens || 0) + (u.cacheReadTokens || 0); usageMeasured = true; break }
      }
    }
    // #42：无实测 usage 时用插件估算兜底，并在熔断状态/通知里注明来源。
    if (!Number.isFinite(contextTokens)) { contextTokens = estimateSessionTokens(session, ctx.get('tokenMeter')); usageMeasured = false }
    if (!Number.isFinite(contextTokens) || contextTokens <= 0) return
    // #44/#7：在 await resolveModelInfo 之前先用与 pre-step 相同的路由策略同步收缩旧工具结果，
    // 保证不晚于宿主开始构建请求；autoPruneToolResults=false 或 compactReplaceNative!=true 时不收缩。
    let shrunkBelowLine = false
    {
      const early = shrinkBeforeSummary({
        session,
        tokenMeter: ctx.get('tokenMeter'),
        live,
        contextWindow,
        contextTokens,
        route,
        baseConfig: hostBaseConfig,
        warn,
      })
      if (early.changed > 0) {
        contextTokens = early.contextTokensAfter
        shrunkBelowLine = early.belowTriggerAfter
        warn(`kt-rewind: shrunk ${early.changed} old tool outputs before auto compaction (${early.saved} tokens saved)`)
      }
    }
    // 输出预留 O：请求头显式 maxTokens 优先；缺失时与宿主一致回退模型默认输出上限（拿不到按 0）。
    let reservedCompletionTokens = route.maxTokens ?? 0
    if (route.maxTokens === undefined && (route.provider !== '' || route.model !== '')) {
      try {
        const llm = ctx.get('llm')
        const info = await llm?.resolveModelInfo?.(route.provider, route.model)
        if (Number.isFinite(info?.defaultMaxTokens) && info.defaultMaxTokens >= 0) reservedCompletionTokens = info.defaultMaxTokens
      } catch { /* 模型信息不可读时按无预留处理，与宿主无声明上限口径一致 */ }
    }
    const policy = resolveCompactionPolicy({
      thresholdTokens: live.compactThresholdTokens,
      thresholdPercent: live.compactThresholdPercent,
      contextWindow,
      reservedCompletionTokens,
      baseConfig: hostBaseConfig,
      provider: route.provider,
      model: route.model,
    })
    // 预写触发线必须等于宿主真实触发线（含 headroom 截断与输出预留）；不得再用未截断的 raw 阈值。
    const triggerTokens = policy.effectiveThresholdTokens
    if (!Number.isFinite(triggerTokens) || triggerTokens <= 0) return
    const sessionId = String(session.id)
    breakerTriggerBySession.set(sessionId, { budgetTokens: triggerTokens, windowTokens: contextWindow })
    // 模型默认输出预留可能让真实触发线低于路由策略线：拿到 resolveModelInfo 后再按最终策略补一次收缩。
    if (!shrunkBelowLine && contextTokens >= triggerTokens) {
      const refined = shrinkBeforeSummary({
        session,
        tokenMeter: ctx.get('tokenMeter'),
        live,
        contextWindow,
        contextTokens,
        route,
        baseConfig: hostBaseConfig,
        policy,
        warn,
      })
      if (refined.changed > 0) {
        contextTokens = refined.contextTokensAfter
        shrunkBelowLine = refined.belowTriggerAfter
        warn(`kt-rewind: shrunk ${refined.changed} old tool outputs before auto compaction (${refined.saved} tokens saved)`)
      }
    }
    // #42：实测 usage（或估算兜底）喂熔断状态机；verify 仍≥预算→挂起+用户可见通知；挂起期间不再自动触发摘要。
    const breakerResult = reduceCompactionBreaker(breakerStateOf(sessionId), { type: 'usage', tokens: contextTokens, measured: usageMeasured, budgetTokens: triggerTokens, windowTokens: contextWindow, at: Date.now() })
    saveBreaker(sessionId, breakerResult.state)
    if (breakerResult.notify && breakerResult.message) await notifyUser(agent, breakerResult.message)
    if (breakerResult.state.phase === 'suspended' || shrunkBelowLine || options?.skipStart === true) return
    if (live.precompactBackground === false || live.compactReplaceNative !== true) return
    if (precompact.status(sessionId).cooldown) return
    const shadowedSeqs = (() => {
      try {
        const plan = planCompact(sessionEvents(session), surfaceNodesOf(session), {
          keepTokens: resolveRetainBudgetTokens(contextWindow, {
            thresholdTokens: live.compactThresholdTokens,
            thresholdPercent: live.compactThresholdPercent,
            reservedCompletionTokens,
            baseConfig: hostBaseConfig,
            provider: route.provider,
            model: route.model,
          }),
        })
        return plan.ok ? plan.shadowedSeqs : null
      } catch { return null }
    })()
    if (!shadowedSeqs) return
    const modelKey = `${route.provider}/${route.model}`
    precompact.maybeStart({
      sessionId: String(session.id), contextTokens, triggerTokens,
      modelContextWindow: contextWindow, batchTokens: live.compactSummaryBatchTokens,
      shadowedSeqs, modelKey,
    })
  }

  // 可选：接管宿主原生压缩（compactReplaceNative 开关打开时生效；关闭时原样走原生摘要）。
  /** 自动接管压缩的待提交账目（宿主随后追加 compact-checkpoint replace 时落盘）。 */
  const pendingAutoStats = new Map()
  const resetBreaker = (sessionId) => {
    const r = reduceCompactionBreaker(breakerStateOf(sessionId), { type: 'manual-compaction', at: Date.now() })
    saveBreaker(sessionId, r.state)
  }
  const compactionOverride = installCompactionOverride({
    ctx, getLive, dataDirOf, warn, buildDocument: buildCompactDocument, precompact, precompactTick,
    isAutoCompactionSuspended: sessionId => breakerStateOf(sessionId).phase === 'suspended',
    onManualCompaction: (sessionId) => { resetBreaker(sessionId); try { precompact.noteCompactionSucceeded?.(sessionId) } catch { /* noop */ } },
    onAutoCompactionSummary: (info) => {
      try {
        const session = info?.session
        if (!session || typeof session.id === 'undefined' || session.id === null) return
        const sessionId = String(session.id)
        let tokensBefore
        try { tokensBefore = pickTokensBefore(readContextUsage(sessionId)) } catch { /* 计量失败不阻塞 */ }
        pendingAutoStats.set(sessionId, {
          mode: info.mode === 'precompact-hit' ? 'precompact-hit' : 'auto',
          stepsSummarized: countSummarizedSteps(sessionEvents(session), info.shadowedSeqs),
          tokensBefore,
          summaryTokens: measureSummaryTokens(ctx.get('tokenMeter'), info.finalText),
          startedAt: Number.isFinite(info.startedAt) ? info.startedAt : Date.now(),
        })
      } catch (error) {
        warn(`kt-rewind: 自动压缩账目登记降级: ${messageOf(error)}`)
      }
      // #42：自动提交压缩后置 verify 标记；手动压缩复位熔断；通知/挂起由后续 usage tick 判定。
      try {
        const session = info?.session
        if (!session || typeof session.id === 'undefined' || session.id === null) return
        const sessionId = String(session.id)
        if (info?.manual === true) { resetBreaker(sessionId); return }
        const known = breakerTriggerBySession.get(sessionId)
        let windowTokens = known?.windowTokens ?? 0
        let budgetTokens = known?.budgetTokens ?? 0
        if (!(windowTokens > 0)) { try { windowTokens = readContextWindowTokens(ctx, session) ?? 0 } catch { windowTokens = 0 } }
        if (!(budgetTokens > 0) && windowTokens > 0) {
          try {
            const lv = getLive()
            budgetTokens = resolveCompactionPolicy({ thresholdTokens: lv.compactThresholdTokens, thresholdPercent: lv.compactThresholdPercent, contextWindow: windowTokens, reservedCompletionTokens: 0 }).effectiveThresholdTokens
          } catch { budgetTokens = 0 }
        }
        const r = reduceCompactionBreaker(breakerStateOf(sessionId), { type: 'auto-submitted', budgetTokens, windowTokens, at: Date.now() })
        saveBreaker(sessionId, r.state)
      } catch (error) {
        warn(`kt-rewind: 压缩熔断状态更新降级: ${messageOf(error)}`)
      }
    },
  })

  /**
   * 解析用量/面板对应的会话：显式 sessionId 优先；否则跟随最近产生事件的会话（多会话并存、回退分叉后不会错拿别的窗口）；
   * 尚无任何会话事件时才回退到列表末尾的活跃会话。
   * @param {string} [sessionId] - 可选显式会话 id。
   * @returns {any} 宿主会话（可能为 undefined）。
   */
  function resolveContextSession(sessionId) {
    const liveSessions = (ctx.get('agents')?.list?.() ?? []).map(a => a?.session).filter(Boolean)
    let session
    if (typeof sessionId === 'string' && sessionId !== '') {
      session = liveSessions.find(s => String(s.id) === sessionId)
      if (!session) { try { session = ctx.get('sessions')?.get?.(sessionId) } catch { /* noop */ } }
    }
    if (!session && activity.mostRecentSessionId !== '') {
      session = liveSessions.find(s => String(s.id) === activity.mostRecentSessionId)
      if (!session) { try { session = ctx.get('sessions')?.get?.(activity.mostRecentSessionId) } catch { /* noop */ } }
    }
    if (!session) session = liveSessions.at(-1) ?? ctx.sessions?.list?.().at(-1)
    return session
  }

  /**
   * 读取真实的宿主 contextPressure / contextBreakdown 投影与生效阈值（provider 上报前对应字段 absent）。
   * @returns {Record<string, any>} 用量回显。
   */
  function readContextUsage(sessionId) {
    const session = resolveContextSession(sessionId)
    let pressure
    let breakdown
    try {
      const snapshot = session && ctx.get('sessionProjections')?.getProjections?.(session, ['contextPressure', 'contextBreakdown'])
      if (snapshot && !('error' in snapshot)) {
        pressure = snapshot.values?.contextPressure
        breakdown = snapshot.values?.contextBreakdown
      }
    } catch { /* provider 未上报前投影不可用 */ }
    const meter = measureContextTokens(ctx.get('tokenMeter'), session)
    const merged = { ...(meter && typeof meter === 'object' ? meter : {}), ...(pressure && typeof pressure === 'object' ? pressure : {}) }
    const contextWindow = Number.isFinite(merged.contextWindow) && merged.contextWindow > 0 ? merged.contextWindow : 0
    const route = readSessionRoute(session ?? {})
    const state = resolveCompactionPolicy({
      thresholdTokens: getLive().compactThresholdTokens,
      thresholdPercent: getLive().compactThresholdPercent,
      contextWindow,
      reservedCompletionTokens: route.maxTokens ?? 0,
      baseConfig: (() => { try { return compactionOverride.hostBaseConfig?.() } catch { return undefined } })(),
      provider: route.provider,
      model: route.model,
    })
    const out = {
      sessionId: session?.id ?? null,
      thresholdMode: state.mode,
      thresholdTokens: state.thresholdTokens,
      thresholdPercent: state.thresholdPercent,
      headroomTokens: state.headroomTokens,
      thresholdTruncated: state.thresholdTruncated,
      offloadedImages: (() => {
        if (!session || typeof session.snapshotEvents !== 'function') return 0
        try {
          return session.snapshotEvents().reduce((total, event) => {
            if (event?.type !== 'image/offload' || !Array.isArray(event.data?.targets)) return total
            return total + event.data.targets.reduce((sum, target) => sum + (Array.isArray(target?.imageIndexes) ? target.imageIndexes.length : 1), 0)
          }, 0)
        } catch { return 0 }
      })(),
    }
    if (Number.isFinite(merged.pressureTokens)) out.pressureTokens = merged.pressureTokens
    if (Number.isFinite(merged.projectedTokens)) out.projectedTokens = merged.projectedTokens
    if (contextWindow > 0) out.contextWindow = contextWindow
    if (contextWindow > 0 && Number.isFinite(state.effectiveThresholdTokens)) out.effectiveThresholdTokens = state.effectiveThresholdTokens
    if (breakdown && typeof breakdown === 'object') {
      out.contextBreakdown = {
        systemTokens: Number.isFinite(breakdown.systemTokens) ? breakdown.systemTokens : 0,
        toolsTokens: Number.isFinite(breakdown.toolsTokens) ? breakdown.toolsTokens : 0,
        messageTokens: Number.isFinite(breakdown.messageTokens) ? breakdown.messageTokens : 0,
      }
    }
    return out
  }

  /** 读取 Context 面板数据（同源用量/阈值 + 压缩账本与当前摘要占用）。 */
  async function contextPanelInfo(sessionId) {
    const usage = readContextUsage(sessionId)
    const session = resolveContextSession(sessionId)
    let projectionHidden
    try {
      const snapshot = session && ctx.get('sessionProjections')?.getProjections?.(session, ['kt-rewind'])
      if (snapshot && !('error' in snapshot)) projectionHidden = snapshot.values?.['kt-rewind']?.hidden
    } catch { /* projection 不可用时仅按原始日志折叠 */ }
    const surfaceNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : undefined
    const panel = buildContextPanel({
      usage,
      events: sessionEvents(session),
      surfaceNodes,
      projectionHidden,
      tokenMeter: ctx.get('tokenMeter'),
    })
    return { ok: true, json: JSON.stringify(panel) }
  }
  return { precompact, buildCompactDocument, readSessionRoute, precompactTick, compactionOverride, activity, readContextUsage, contextPanelInfo }
}
