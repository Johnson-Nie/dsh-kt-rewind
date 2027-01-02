// lib/precompact.mjs — 自动压缩后台预写草稿管理（纯内存，不写会话事件/日志/归档）。
//
// 安全不变量：
// 1. 任何修改历史/可见上下文的动作调用 invalidate() 后，旧 epoch 的在跑结果和草稿一律作废；
// 2. 回退/删除/撤销类修改将 cooldown 置 true，直到下一次现场压缩成功 noteCompactionSucceeded() 才恢复；
// 3. takeMatching() 只在草稿的 shadowedSeqs 与调用方待压缩区间逐元素完全一致时交出；
// 4. 管理器内所有 Promise 链都被接住，绝不向外抛未处理拒绝。
//
// C′ 归属：本模块的三路机械计量预警（步数 / 图片 attachment.bytes / token 占比）
// 与 A′ 轨迹统计（含 stats.droppedShellTurns）同属可观测性层 C′；只在日志与设置页可见、
// 可独立开关，不参与压缩决策、不往对话里插常显提示、不额外消耗模型调用。

/**
 * C′ 可观测性层机械溢出预警阈值：仅用于预警，不参与压缩决策（压缩决策仍由宿主引擎负责）。
 */
export const PRESSURE_WARN_STEP_THRESHOLD = 80
export const PRESSURE_WARN_MEDIA_BYTES = 20 * 1024 * 1024
export const PRESSURE_WARN_TOKEN_RATIO = 0.8
export const PRESSURE_CRITICAL_TOKEN_RATIO = 0.9

/** @type {WeakMap<object, { key: string, value: any }>} */
const tokenMeasurementCache = new WeakMap()

function surfaceKeyOf(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return '0'
  const last = nodes[nodes.length - 1]
  let eventCount = 0
  try { eventCount = typeof session.snapshotEvents === 'function' ? session.snapshotEvents().length : (Array.isArray(session.events) ? session.events.length : 0) } catch { eventCount = 0 }
  return `${nodes.length}:${String(last)}:${eventCount}`
}

/**
 * 读取并复用 tokenMeter 的单次会话计量：同一 surface 推进点只测一次，
 * 供 agent/pre-step 的预警与压缩阈值推导共享（零额外模型调用）。
 * @param {any} tokenMeter - 宿主 tokenMeter 服务。
 * @param {any} session - 会话。
 * @returns {any | undefined} TokenMeasurement / contextPressure 结果。
 */
function modelIdentityOf(session) {
  try {
    const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
    const cfg = header?.config ?? header
    const p = cfg?.provider ?? ''
    const m = cfg?.model ?? ''
    if (p !== '' || m !== '') return `${p}/${m}`
  } catch { /* 无 header */ }
  return ''
}

export function measureContextTokens(tokenMeter, session, modelKey) {
  if (!tokenMeter || !session || typeof session !== 'object') return undefined
  const key = `${surfaceKeyOf(session)}|${modelKey ?? modelIdentityOf(session)}`
  const cached = tokenMeasurementCache.get(session)
  if (cached && cached.key === key && cached.meter === tokenMeter) return cached.value
  let value
  try {
    if (typeof tokenMeter.measure === 'function') value = tokenMeter.measure(session)
  } catch { /* provider 未上报时降级 */ }
  if (!value) {
    try {
      if (typeof tokenMeter.contextPressure === 'function') value = tokenMeter.contextPressure(session)
    } catch { /* 降级为空 */ }
  }
  if (value && typeof value === 'object') tokenMeasurementCache.set(session, { key, value, meter: tokenMeter })
  else tokenMeasurementCache.delete(session)
  return value
}

/**
 * C′ 三路机械计量（步数 / 图片媒体字节 / token 占比），只产出预警文本，不做压缩决策。
 * @param {{session?: any, events?: readonly any[], tokenMeter?: any, contextWindow?: number}} options - 参数。
 * @returns {{stepsSinceCheckpoint: number, mediaBytes: number, projectedTokens: number, pressureTokens: number, contextWindow: number, tokenRatio: number, warnings: string[]}} 计量结果。
 */
export function measurePressureSignals({ session, events, tokenMeter, contextWindow, warnSteps = true, warnImages = true, warnTokens = true } = {}) {
  const list = Array.isArray(events) ? events : []
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : null
  const eventAt = typeof session?.eventAt === 'function' ? seq => session.eventAt(seq) : seq => list.find(e => e?.seq === seq)
  const ordered = nodes ? nodes.map(eventAt).filter(Boolean) : list

  let lastCompactIndex = -1
  for (let i = 0; i < ordered.length; i += 1) {
    const e = ordered[i]
    if (e.type === 'user/message' && String(e.data?.source?.kind ?? '').includes('compact')) lastCompactIndex = i
  }
  const recent = lastCompactIndex >= 0 ? ordered.slice(lastCompactIndex + 1) : ordered
  let stepsSinceCheckpoint = 0
  let mediaBytes = 0
  for (const e of recent) {
    if (e.type === 'assistant/message' || e.type === 'tool/result') stepsSinceCheckpoint += 1
    const content = e.data?.message?.content ?? e.data?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'image' && block.offloaded !== true && Number.isFinite(block.attachment?.bytes) && block.attachment.bytes > 0) {
        mediaBytes += block.attachment.bytes
      }
    }
  }

  const measurement = measureContextTokens(tokenMeter, session)
  const projectedTokens = Number.isFinite(measurement?.projectedTokens)
    ? measurement.projectedTokens
    : (Number.isFinite(measurement?.tokens) ? measurement.tokens : undefined)
  const pressureTokens = Number.isFinite(measurement?.pressureTokens) ? measurement.pressureTokens : projectedTokens
  const window = Number.isFinite(contextWindow) && contextWindow > 0
    ? contextWindow
    : (Number.isFinite(measurement?.contextWindow) && measurement.contextWindow > 0 ? measurement.contextWindow : undefined)
  const tokenRatio = window && Number.isFinite(projectedTokens) ? projectedTokens / window : 0

  const warnings = []
  if (warnSteps !== false && stepsSinceCheckpoint >= PRESSURE_WARN_STEP_THRESHOLD) {
    warnings.push(`kt-rewind: pressure warning — 步数 ${stepsSinceCheckpoint} steps since last checkpoint (≥${PRESSURE_WARN_STEP_THRESHOLD})`)
  }
  if (warnImages !== false && mediaBytes >= PRESSURE_WARN_MEDIA_BYTES) {
    warnings.push(`kt-rewind: pressure warning — 图片媒体 ${mediaBytes} attachment bytes in context (≥${PRESSURE_WARN_MEDIA_BYTES})`)
  }
  if (warnTokens !== false && tokenRatio >= PRESSURE_WARN_TOKEN_RATIO) {
    const level = tokenRatio >= PRESSURE_CRITICAL_TOKEN_RATIO ? 'high' : 'elevated'
    warnings.push(`kt-rewind: pressure warning (${level}) — projected ${projectedTokens}/${window} tokens (${(tokenRatio * 100).toFixed(1)}%)`)
  }
  return {
    stepsSinceCheckpoint,
    mediaBytes,
    projectedTokens: projectedTokens ?? 0,
    pressureTokens: pressureTokens ?? 0,
    contextWindow: window ?? 0,
    tokenRatio,
    warnings,
  }
}

/**
 * 判断两个 seq 数组是否逐元素完全一致。
 */
export function sameSeqList(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

/**
 * 预写启动提前量：按真实触发线的 25% 收敛，上限 leadTokens（默认 60k）。
 * 预写 tick 与不变量测试共用本函数，保证“何时开始预写”只有一个定义。
 * @param {number} triggerTokens - 宿主真实触发线。
 * @param {number} [leadTokens] - 提前量上限。
 * @returns {number}
 */
export function prewriteLeadTokens(triggerTokens, leadTokens = 60_000) {
  if (!Number.isFinite(triggerTokens) || triggerTokens <= 0) return 0
  return Math.min(leadTokens, Math.max(0, Math.floor(triggerTokens * 0.25)))
}

/**
 * 预写最早启动线：上下文 token 达到该值即进入预写窗口。
 * @param {number} triggerTokens - 宿主真实触发线。
 * @param {number} [leadTokens] - 提前量上限。
 * @returns {number}
 */
export function prewriteStartTokens(triggerTokens, leadTokens = 60_000) {
  return triggerTokens - prewriteLeadTokens(triggerTokens, leadTokens)
}

/**
 * 草稿配置键：除区间（shadowedSeqs）与 epoch 外，模型、窗口、摘要批次任一变化都必须另起草稿。
 * @param {{modelKey?: unknown, modelContextWindow?: unknown, batchTokens?: unknown}} input
 * @returns {string}
 */
function draftConfigKey({ modelKey, modelContextWindow, batchTokens } = {}) {
  return JSON.stringify([
    typeof modelKey === 'string' ? modelKey : '',
    Number.isFinite(modelContextWindow) && modelContextWindow > 0 ? modelContextWindow : null,
    Number.isFinite(batchTokens) && batchTokens > 0 ? batchTokens : null,
  ])
}

function withTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve({ ok: false, timeout: true }), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * 创建后台预写草稿管理器。
 * @param {{
 *   getLive: () => Record<string, any>,
 *   generate: (args: { sessionId: string, signal: AbortSignal, shadowedSeqs: number[], batchTokens: number, modelContextWindow?: number }) => Promise<{ ok: true, markdown: string, provider?: string, model?: string } | { ok: false, error?: string }>,
 *   warn?: (message: string) => void,
 *   leadTokens?: number,
 *   maxConsecutiveFailures?: number,
 *   isAutoCompactionSuspended?: (sessionId: string) => boolean,
 * }} deps - 依赖。
 */
export function createPrecompactManager({ getLive, generate, leadTokens = 60_000, maxConsecutiveFailures = 2, isAutoCompactionSuspended }) {
  /** @type {Map<string, { epoch: number, cooldown: boolean, failCount: number, runSeq: number, draft: any, inflight: any }>} */
  const states = new Map()

  function stateOf(sessionId) {
    const key = String(sessionId)
    let s = states.get(key)
    if (!s) {
      s = { epoch: 1, cooldown: false, failCount: 0, runSeq: 0, draft: null, inflight: null }
      states.set(key, s)
    }
    return s
  }

  function liveConfig() {
    try { return getLive?.() ?? {} } catch { return {} }
  }

  /**
   * 作废当前会话所有预写草稿与在跑任务。rewind=true（回退/删除/撤销）时进入冷静期直到下次现场压缩成功。
   */
  function invalidate(sessionId, { rewind = false, reason = 'history changed' } = {}) {
    const s = stateOf(sessionId)
    s.epoch += 1
    s.failCount = 0
    if (rewind) s.cooldown = true
    if (s.inflight) {
      try { s.inflight.controller.abort(new Error(`precompact invalidated: ${reason}`)) } catch { /* noop */ }
      s.inflight = null
    }
    s.draft = null
  }

  /** 压缩开始前的同步清理（递增 epoch、取消旧预写，不置回退冷静期）。 */
  function noteCompactionStarted(sessionId) {
    invalidate(sessionId, { rewind: false, reason: 'compaction started' })
  }

  /** 现场压缩（非预写草稿）成功完成后恢复后台预写资格。 */
  function noteCompactionSucceeded(sessionId) {
    const s = stateOf(sessionId)
    if (s.inflight) {
      try { s.inflight.controller.abort(new Error('compaction succeeded')) } catch { /* noop */ }
      s.inflight = null
    }
    s.epoch += 1
    s.cooldown = false
    s.failCount = 0
    s.draft = null
  }

  function status(sessionId) {
    const s = stateOf(sessionId)
    return { epoch: s.epoch, cooldown: s.cooldown, failCount: s.failCount, hasDraft: Boolean(s.draft), inflight: Boolean(s.inflight) }
  }

  /** 非消费式读取同 epoch、非冷静期的草稿（供交接底稿预写参考，不删除草稿、不改状态）。 */
  function peek(sessionId) {
    const s = states.get(String(sessionId))
    if (!s || s.cooldown || !s.draft || s.draft.epoch !== s.epoch) return null
    return {
      markdown: s.draft.markdown,
      shadowedSeqs: [...s.draft.shadowedSeqs],
      createdAt: s.draft.createdAt,
      provider: s.draft.provider,
      model: s.draft.model,
    }
  }

  /**
   * 满足条件时在后台启动一次预写（立即返回，不阻塞主对话）。
   */
  function maybeStart({ sessionId, contextTokens, triggerTokens, modelContextWindow, batchTokens = 80_000, shadowedSeqs, modelKey }) {
    const live = liveConfig()
    if (live.precompactBackground === false || live.compactReplaceNative !== true) return { started: false, reason: 'disabled' }
    // #42：自动压缩熔断挂起期间不再预写/触发摘要；手动压缩复位后由状态机自动放行。
    if (typeof isAutoCompactionSuspended === 'function' && isAutoCompactionSuspended(String(sessionId)) === true) return { started: false, reason: 'breaker-suspended' }
    const s = stateOf(sessionId)
    if (s.cooldown) return { started: false, reason: 'cooldown' }
    if (s.failCount >= maxConsecutiveFailures) return { started: false, reason: 'max-failures' }
    if (!Array.isArray(shadowedSeqs) || shadowedSeqs.length < 2) return { started: false, reason: 'empty-range' }
    if (!Number.isFinite(triggerTokens) || triggerTokens <= 0 || !Number.isFinite(contextTokens)) return { started: false, reason: 'no-pressure' }
    // 提前量按阈值比例收敛（小窗口/低阈值时不能固定 60k，否则 triggerTokens - lead 为负会立即触发预写）。
    const lead = prewriteLeadTokens(triggerTokens, leadTokens)
    if (contextTokens < triggerTokens - lead) return { started: false, reason: 'below-lead' }

    const configKey = draftConfigKey({ modelKey, modelContextWindow, batchTokens })
    if (s.inflight) {
      if (s.inflight.epoch === s.epoch && sameSeqList(s.inflight.shadowedSeqs, shadowedSeqs) && s.inflight.configKey === configKey) return { started: false, reason: 'already-running' }
      try { s.inflight.controller.abort(new Error('superseded by newer precompact')) } catch { /* noop */ }
      s.inflight = null
    }
    if (s.draft && s.draft.epoch === s.epoch && sameSeqList(s.draft.shadowedSeqs, shadowedSeqs) && s.draft.configKey === configKey) {
      return { started: false, reason: 'already-ready' }
    }

    const controller = new AbortController()
    const epochAtStart = s.epoch
    const runId = ++s.runSeq
    const seqsCopy = [...shadowedSeqs]

    const promise = Promise.resolve()
      .then(() => generate({ sessionId: String(sessionId), signal: controller.signal, shadowedSeqs: [...seqsCopy], batchTokens, modelContextWindow }))
      .then(
        (res) => {
          if (controller.signal.aborted || s.epoch !== epochAtStart || s.inflight?.runId !== runId) {
            return { ok: false, discarded: true }
          }
          s.inflight = null
          if (res && res.ok === true && typeof res.markdown === 'string' && res.markdown.trim() !== '') {
            s.failCount = 0
            s.draft = { markdown: res.markdown, shadowedSeqs: [...seqsCopy], epoch: epochAtStart, modelKey, configKey, provider: res.provider, model: res.model, createdAt: Date.now() }
            return { ok: true, markdown: res.markdown }
          }
          s.failCount += 1
          return { ok: false, error: String(res?.error || 'empty precompact draft') }
        },
        (error) => {
          if (!controller.signal.aborted && s.epoch === epochAtStart && s.inflight?.runId === runId) {
            s.inflight = null
            s.failCount += 1
          }
          return { ok: false, error: String(error && error.message ? error.message : error) }
        },
      )

    s.inflight = { runId, epoch: epochAtStart, shadowedSeqs: [...seqsCopy], modelKey, configKey, controller, promise }
    return { started: true }
  }

  /**
   * 在真正压缩路径取草稿：只接受同 epoch、非冷静期、shadowedSeqs 逐元素一致的草稿（在跑的同区间任务可限时等待）。
   */
  async function takeMatching({ sessionId, shadowedSeqs, modelKey, modelContextWindow, batchTokens = 80_000, timeoutMs = 120_000 }) {
    const s = stateOf(sessionId)
    if (s.cooldown) return null
    const configKey = draftConfigKey({ modelKey, modelContextWindow, batchTokens })

    if (s.draft && s.draft.epoch === s.epoch && sameSeqList(s.draft.shadowedSeqs, shadowedSeqs) && s.draft.configKey === configKey) {
      const d = s.draft
      s.draft = null
      return { markdown: d.markdown, provider: d.provider, model: d.model, fromDraft: true }
    }

    if (s.inflight && s.inflight.epoch === s.epoch && sameSeqList(s.inflight.shadowedSeqs, shadowedSeqs) && s.inflight.configKey === configKey) {
      const inflight = s.inflight
      const res = await withTimeout(inflight.promise, timeoutMs)
      if (s.cooldown || s.epoch !== inflight.epoch || controllerAborted(inflight)) return null
      if (s.draft && s.draft.epoch === s.epoch && sameSeqList(s.draft.shadowedSeqs, shadowedSeqs) && s.draft.configKey === configKey) {
        const d = s.draft
        s.draft = null
        return { markdown: d.markdown, provider: d.provider, model: d.model, fromDraft: true }
      }
      if (res && res.ok === true && typeof res.markdown === 'string' && res.markdown.trim() !== '') {
        return { markdown: res.markdown, fromDraft: true }
      }
    }
    return null
  }

  function controllerAborted(inflight) {
    return inflight.controller?.signal?.aborted === true
  }

  function dispose() {
    for (const [, s] of states) {
      if (s.inflight) {
        try { s.inflight.controller.abort(new Error('precompact disposed')) } catch { /* noop */ }
      }
    }
    states.clear()
  }

  return { maybeStart, takeMatching, peek, invalidate, noteCompactionStarted, noteCompactionSucceeded, status, dispose }
}
