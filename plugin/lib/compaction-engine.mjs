// lib/compaction-engine.mjs — 接管宿主原生压缩（BasicCompactionEngine）的 summarize 钩子。
import { AsyncLocalStorage } from 'node:async_hooks'
//
// 宿主 dsh-compaction-basic 公开说明：`summarize()` 是唯一的子类定制钩子，压力/保留/锁/
// 区域事务/token 计量仍由原生引擎负责。插件不替换引擎、不改宿主文件：启动后在已加载的
// 压缩引擎实例上包装 summarize；开关（compactReplaceNative）打开时用压缩指南文档生成摘要，
// 关闭时原样调用原生 summarize。原生自动压缩、溢出恢复与 /compact 都走这个钩子。

import { pruneOldToolResults, pruneOldToolResultsWithDigest } from './tool-prune.mjs'
import { measureContextTokens } from './precompact.mjs'
import { readShrinkRoute, shrinkBeforeSummary } from './shrink-before-summary.mjs'
import { classifySummaryFailure } from './summary-language.mjs'

const PATCH_MARK = Symbol.for('dsh-kt-rewind.compaction-engine-patch')

/**
 * 枚举当前 Cordis 注册表里所有压缩引擎实例（覆盖各 agent preset / 隔离作用域）。
 * @param {any} ctx - 插件上下文。
 * @returns {any[]} 去重后的引擎实例。
 */
export function discoverCompactionEngines(ctx, _warn) {
  const found = []
  const seen = new Set()
  const add = (candidate) => {
    if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) return
    if (seen.has(candidate)) return
    if (typeof candidate.summarize !== 'function') return
    seen.add(candidate)
    found.push(candidate)
  }

  // 1) Cordis ReflectService.store：覆盖各 isolate symbol 下的原始引擎实例（不包 Proxy）
  try {
    const store = ctx?.reflect?.store
    if (store !== null && typeof store === 'object') {
      for (const key of Reflect.ownKeys(store)) {
        let impl
        try { impl = store[key] } catch { continue }
        add(impl?.value)
      }
    }
  } catch { /* reflect.store 不可读时继续走其它来源 */ }

  // 2) 注册表各 fiber 视角下的 compaction 服务（覆盖子作用域）
  try {
    const registry = ctx?.registry
    if (registry && typeof registry.values === 'function') {
      for (const runtime of registry.values()) {
        const fibers = runtime?.fibers
        if (!fibers || typeof fibers[Symbol.iterator] !== 'function') continue
        for (const fiber of fibers) {
          let engine
          try { engine = fiber?.ctx?.get?.('compaction') } catch { engine = undefined }
          add(engine)
        }
      }
    }
  } catch { /* 注册表遍历异常时保留已发现的实例 */ }

  // 3) 当前上下文可解析到的 compaction 服务兜底
  try { add(ctx?.get?.('compaction')) } catch { /* 根上下文隔离时无服务，忽略 */ }

  return found
}

/**
 * 读取合法的压缩触发阈值百分比（1–99 的整数；0/其他视为不使用本插件控制，走宿主原生阈值）。
 * @param {unknown} value - 配置值。
 * @returns {number} 0 或 1–99。
 */
export function effectiveThresholdPercent(value) {
  let n
  if (typeof value === 'number') n = value
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) n = Number(value.trim())
  else return 0
  return Number.isInteger(n) && n >= 1 && n <= 99 ? n : 0
}

/**
 * 读取合法的绝对 token 压缩触发阈值（0 = 不使用；非负整数）。
 * @param {unknown} value - 配置值。
 * @returns {number} 0 或正整数。
 */
export function effectiveThresholdTokens(value) {
  let n
  if (typeof value === 'number') n = value
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) n = Number(value.trim())
  else return 0
  return Number.isInteger(n) && n >= 0 && n <= 2_000_000 ? n : 0
}

/** 宿主 BasicCompactionEngine 默认阈值比例与默认余量（与宿主 ResolvedConfig 默认值一致）。 */
export const HOST_DEFAULT_THRESHOLD_RATIO = 0.8
export const HOST_DEFAULT_HEADROOM_TOKENS = 65536
export const HOST_DEFAULT_RETAIN_RATIO = 0.16

function positiveNumberOr(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function nonNegativeNumberOr(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function matchModelPolicy(baseConfig, provider, model) {
  const policies = Array.isArray(baseConfig?.modelPolicies) ? baseConfig.modelPolicies : []
  if (provider === '' || model === '') return undefined
  for (const policy of policies) {
    if (policy && typeof policy === 'object' && policy.provider === provider && policy.model === model) return policy
  }
  return undefined
}

/**
 * 宿主真实压缩触发线：与 BasicCompactionEngine 的 resolveCompactSpec 同口径
 * `floor(min(W × ratio, W − O − headroom))`，W=contextWindow，O=输出预留，headroom=余量。
 * 所有需要知道“宿主何时真的会压缩”的地方（预写 tick、阈值回显、保留预算）都只能调用这里。
 * @param {{contextWindow?: number, thresholdRatio?: number, headroomTokens?: number, reservedCompletionTokens?: number}} [input]
 * @returns {number} 真实触发线（token），窗口未知或已被余量压没时为 0。
 */
export function resolveHostTriggerTokens({ contextWindow, thresholdRatio, headroomTokens, reservedCompletionTokens = 0 } = {}) {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0
  if (window <= 0) return 0
  const ratio = positiveNumberOr(thresholdRatio, HOST_DEFAULT_THRESHOLD_RATIO)
  const headroom = nonNegativeNumberOr(headroomTokens, HOST_DEFAULT_HEADROOM_TOKENS)
  const reserve = nonNegativeNumberOr(reservedCompletionTokens, 0)
  return Math.max(0, Math.floor(Math.min(window * ratio, window - reserve - headroom)))
}

/**
 * 单一阈值策略入口：native / percent / tokens 三模式的真实触发线、余量、尾部保留预算全部由这里推导。
 * - native：沿用宿主原始配置（含 modelPolicies 按 provider/model 命中）的 thresholdRatio / headroomTokens；
 * - percent：ratio = percent/100，headroom = SAFE_COMPACTION_HEADROOM_TOKENS；
 * - tokens：ratio = min(tokens, W − headroom) / W，之后仍由宿主公式按输出预留 O 再封顶一次；
 * - retain：floor((W − O) × retainRatio)，override 模式取 min(原 retainRatio, ratio/2)。
 * @param {{thresholdTokens?: unknown, thresholdPercent?: unknown, contextWindow?: number, reservedCompletionTokens?: number, baseConfig?: Record<string, any>, provider?: string, model?: string}} [input]
 * @returns {{mode: 'tokens'|'percent'|'native', thresholdTokens: number, thresholdPercent: number, contextWindow: number, reservedCompletionTokens: number, thresholdRatio: number, headroomTokens: number, retainRatio: number, retainTokens: number, effectiveThresholdTokens: number, thresholdTruncated: boolean}} 策略快照。
 */
export function resolveCompactionPolicy({
  thresholdTokens,
  thresholdPercent,
  contextWindow,
  reservedCompletionTokens = 0,
  baseConfig,
  provider = '',
  model = '',
} = {}) {
  const tokens = effectiveThresholdTokens(thresholdTokens)
  const percent = effectiveThresholdPercent(thresholdPercent)
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0
  const reserve = nonNegativeNumberOr(reservedCompletionTokens, 0)
  const base = baseConfig && typeof baseConfig === 'object' ? baseConfig : {}
  const matched = matchModelPolicy(base, typeof provider === 'string' ? provider : '', typeof model === 'string' ? model : '')
  const baseRetainRatio = positiveNumberOr(matched?.retainRatio, positiveNumberOr(base.retainRatio, HOST_DEFAULT_RETAIN_RATIO))
  const mode = tokens > 0 ? 'tokens' : (percent > 0 ? 'percent' : 'native')
  let thresholdRatio
  let headroomTokens
  let retainRatio
  let retainTokens
  if (mode === 'native') {
    thresholdRatio = positiveNumberOr(matched?.thresholdRatio, positiveNumberOr(base.thresholdRatio, HOST_DEFAULT_THRESHOLD_RATIO))
    headroomTokens = nonNegativeNumberOr(matched?.headroomTokens, nonNegativeNumberOr(base.headroomTokens, HOST_DEFAULT_HEADROOM_TOKENS))
    retainRatio = baseRetainRatio
    const absoluteRetain = matched?.retainTokens ?? base.retainTokens
    retainTokens = Number.isFinite(absoluteRetain) && absoluteRetain >= 0
      ? Math.floor(absoluteRetain)
      : (window > 0 ? Math.max(2000, Math.floor(Math.max(0, window - reserve) * retainRatio)) : 2000)
  } else {
    headroomTokens = SAFE_COMPACTION_HEADROOM_TOKENS
    thresholdRatio = mode === 'percent'
      ? percent / 100
      : (window > 0 ? Math.min(tokens, Math.max(0, window - headroomTokens)) / window : 0)
    retainRatio = Math.min(baseRetainRatio, thresholdRatio / 2)
    retainTokens = window > 0 ? Math.max(2000, Math.floor(Math.max(0, window - reserve) * retainRatio)) : 2000
  }
  let effectiveTokens = 0
  let thresholdTruncated = false
  if (mode === 'native') {
    effectiveTokens = window > 0
      ? resolveHostTriggerTokens({ contextWindow: window, thresholdRatio, headroomTokens, reservedCompletionTokens: reserve })
      : 0
  } else if (mode === 'tokens') {
    if (window > 0) {
      const cap = Math.max(0, window - headroomTokens)
      effectiveTokens = Math.min(tokens, cap)
      thresholdTruncated = tokens > cap
      // 输出预留 O 由宿主公式再扣一次；显示与预写必须按扣完后的真实值。
      if (reserve > 0) {
        effectiveTokens = Math.max(0, Math.floor(Math.min(effectiveTokens, window - reserve - headroomTokens)))
        thresholdTruncated = tokens > effectiveTokens
      }
    } else {
      effectiveTokens = tokens
    }
  } else {
    const raw = window > 0 ? Math.floor(window * percent / 100) : 0
    const cap = window > 0 ? Math.max(0, window - headroomTokens) : raw
    effectiveTokens = window > 0
      ? Math.max(0, Math.floor(Math.min(window * thresholdRatio, window - reserve - headroomTokens)))
      : 0
    thresholdTruncated = window > 0 && (raw > cap || effectiveTokens < raw)
  }
  return {
    mode, thresholdTokens: tokens, thresholdPercent: percent, contextWindow: window,
    reservedCompletionTokens: reserve, thresholdRatio, headroomTokens, retainRatio, retainTokens,
    effectiveThresholdTokens: effectiveTokens, thresholdTruncated,
  }
}

/**
 * 推导生效阈值状态与静默 headroom 截断回显（resolveCompactionPolicy 的兼容视图）。
 * @param {{thresholdTokens?: unknown, thresholdPercent?: unknown, contextWindow?: number, reservedCompletionTokens?: number, baseConfig?: Record<string, any>, provider?: string, model?: string}} [input] - 输入。
 * @returns {{mode: 'tokens'|'percent'|'native', thresholdTokens: number, thresholdPercent: number, effectiveThresholdTokens: number, thresholdTruncated: boolean, headroomTokens: number, contextWindow: number}} 状态。
 */
export function resolveThresholdState(input = {}) {
  const p = resolveCompactionPolicy(input)
  return {
    mode: p.mode, thresholdTokens: p.thresholdTokens, thresholdPercent: p.thresholdPercent,
    effectiveThresholdTokens: p.effectiveThresholdTokens, thresholdTruncated: p.thresholdTruncated,
    headroomTokens: p.headroomTokens, contextWindow: p.contextWindow,
  }
}

/**
 * 摘要输出安全上限：与宿主 BasicCompactionEngine 默认输出上限同量级，给推理模型的 reasoning + 摘要正文留足空间。
 * 旧值 8192 会把推理 token 计入输出的模型（如 kimi-k3.2-flash / deepseek-v4.1-flash）摘要截断，导致压缩每次失败关闭。
 */
export const SAFE_SUMMARY_MAX_TOKENS = 32768
/** 压缩余量：给摘要调用预留输出空间 + 指南/指令文本的空间，同时保证宿主 fittedOutputCap >= minSummaryTokens。 */
export const SAFE_COMPACTION_HEADROOM_TOKENS = 16384
/** 宿主 resolveCompactSpec 校验用的最小摘要下限：高百分比 / 小窗口时 fittedOutputCap 最低 12288，不再被宿主默认 16384 拒绝。 */
export const SAFE_MIN_SUMMARY_TOKENS = 12288

function stableMessageKey(message) {
  if (!message || typeof message !== 'object') return ''
  return JSON.stringify(message)
}

/**
 * 把宿主 buildSummarizationInput 生成的 input.messages 反推回当前 surface 上连续的被压缩 seq 切片。
 * 宿主用 shadowedSeqs.map(seq => deriveEventMessage(eventAt(seq))) 组装，可能头部多带一条 system 消息。
 * @param {any} session - 会话。
 * @param {any} input - 宿主传入 summarize 的输入。
 * @returns {number[] | null} 与 input.messages 对应的连续 surface seq 切片，匹配不到返回 null。
 */
export function resolveShadowedSeqsFromInput(session, input) {
  if (!session || !Array.isArray(session.surface?.nodes) || !Array.isArray(input?.messages)) return null
  const nodes = [...session.surface.nodes]
  let msgs = input.messages
  if (msgs.length > 0 && msgs[0]?.role === 'system') {
    const firstEvent = session.eventAt(nodes[0])
    if (firstEvent?.type === 'system/message') msgs = msgs.slice(1)
  }
  if (msgs.length === 0) return null
  const targetKeys = msgs.map(stableMessageKey)
  const keyToSeqs = nodes.map(seq => stableMessageKey(session.deriveEventMessage(session.eventAt(seq))))
  for (let i = 0; i + targetKeys.length <= keyToSeqs.length; i += 1) {
    let match = true
    for (let j = 0; j < targetKeys.length; j += 1) {
      if (keyToSeqs[i + j] !== targetKeys[j]) { match = false; break }
    }
    if (match) return nodes.slice(i, i + targetKeys.length)
  }
  return null
}

/**
 * 取某处配置的摘要 maxTokens 上限：不超过原值，也不超过安全上限。
 * @param {unknown} value - 原 maxTokens。
 * @returns {number} 1..SAFE_SUMMARY_MAX_TOKENS。
 */
function cappedSummaryMaxTokens(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), SAFE_SUMMARY_MAX_TOKENS) : SAFE_SUMMARY_MAX_TOKENS
}

/**
 * 取某处配置的摘要输出下限：跟随宿主 resolveMinSummaryTokens 口径，收敛到调整后的 maxTokens 以内。
 * @param {unknown} value - 原 minSummaryTokens。
 * @param {number} maxTokens - 调整后的 maxTokens。
 * @returns {number} 1..min(maxTokens, SAFE_MIN_SUMMARY_TOKENS)。
 */
function fittedMinSummaryTokens(value, maxTokens) {
  const n = Number(value)
  const base = Number.isFinite(n) && n > 0 ? Math.trunc(n) : maxTokens
  return Math.min(base, maxTokens, SAFE_MIN_SUMMARY_TOKENS)
}

/**
 * 按用户填写的百分比构造调整后的压缩引擎配置（仅内存副本，不改宿主冻结的原配置）。
 * - thresholdRatio = percent/100；
 * - headroomTokens = 16384（安全余量）：比宿主默认 65536 小，避免过早把阈值压低，同时保证调高百分比后
 *   宿主 fittedOutputCap 仍 >= minSummaryTokens（12288）；
 * - maxTokens 上限压到 ≤32768（保留用户更小的显式值），minSummaryTokens 随宿主口径同步收敛到 ≤12288，
 *   ≤ 调整后的 maxTokens，避免 resolveCompactSpec 要求 summaryTokens >= minSummaryTokens 时抛错；
 *   modelPolicies 同样处理；
 * - 保留尾部比例降到 min(原 retainRatio, ratio/2)，并去掉绝对 retainTokens，保证 retain < threshold（例如 10% → 保留最近 5%）；
 * - modelPolicies 中的阈值/余量/保留/摘要上限逐项同步覆盖，其余字段（summarization 等）原样保留。
 * 实际触发阈值仍由宿主公式 floor(min(W×ratio, W−headroomTokens)) 计算，
 * 因此填得过高时会先顶到 (W−输出预留−16384)/W 的安全上限。
 * @param {Record<string, any>} config - 原 ResolvedConfig。
 * @param {number | {percent?: unknown, tokens?: unknown, contextWindow?: number}} percentOrOptions - 百分比（兼容旧调用）或绝对 token 选项。
 * @returns {Record<string, any>} 调整后的配置副本。
 */
export function buildThresholdAdjustedConfig(config, percentOrOptions) {
  const options = typeof percentOrOptions === 'object' && percentOrOptions !== null
    ? percentOrOptions
    : { percent: percentOrOptions }
  const state = resolveThresholdState({ thresholdTokens: options.tokens, thresholdPercent: options.percent, contextWindow: options.contextWindow })
  const ratio = state.mode === 'tokens'
    ? (state.contextWindow > 0 ? state.effectiveThresholdTokens / state.contextWindow : 0)
    : state.thresholdPercent / 100
  if (ratio <= 0) return config ?? {}
  const baseRetain = typeof config?.retainRatio === 'number' ? config.retainRatio : 0.16
  const safeRetain = Math.min(baseRetain, ratio / 2)
  const { retainTokens: _ignoredRetainTokens, ...rest } = config ?? {}
  const topMaxTokens = cappedSummaryMaxTokens(config?.maxTokens)
  const topMinSummaryTokens = fittedMinSummaryTokens(config?.minSummaryTokens, topMaxTokens)
  const adjustPolicy = (policy) => {
    if (policy === null || typeof policy !== 'object') return policy
    const policyRetainBase = typeof policy.retainRatio === 'number' ? policy.retainRatio : baseRetain
    const policyMaxTokens = cappedSummaryMaxTokens(policy.maxTokens ?? config?.maxTokens)
    const { retainTokens: _policyRetainTokens, ...policyRest } = policy
    return {
      ...policyRest,
      thresholdRatio: ratio,
      headroomTokens: SAFE_COMPACTION_HEADROOM_TOKENS,
      retainRatio: Math.min(policyRetainBase, ratio / 2),
      maxTokens: policyMaxTokens,
      minSummaryTokens: fittedMinSummaryTokens(policy.minSummaryTokens ?? config?.minSummaryTokens, policyMaxTokens),
    }
  }
  return {
    ...rest,
    thresholdRatio: ratio,
    headroomTokens: SAFE_COMPACTION_HEADROOM_TOKENS,
    retainRatio: safeRetain,
    maxTokens: topMaxTokens,
    minSummaryTokens: topMinSummaryTokens,
    ...(Array.isArray(config?.modelPolicies) ? { modelPolicies: config.modelPolicies.map(adjustPolicy) } : {}),
  }
}

/**
 * 预写计划与实际压缩共用的尾部保留预算（token）：直接取 resolveCompactionPolicy 的 retainTokens，
 * 与宿主保留口径（含输出预留 O 与 native 原始 retainRatio）同源，不再单独复算。
 * @param {number} contextWindow
 * @param {{thresholdTokens?: unknown, thresholdPercent?: unknown, reservedCompletionTokens?: number, baseConfig?: Record<string, any>, provider?: string, model?: string}} [thresholds]
 * @returns {number}
 */
export function resolveRetainBudgetTokens(contextWindow, { thresholdTokens, thresholdPercent, reservedCompletionTokens = 0, baseConfig, provider, model } = {}) {
  return resolveCompactionPolicy({ thresholdTokens, thresholdPercent, contextWindow, reservedCompletionTokens, baseConfig, provider, model }).retainTokens
}

/**
 * 安装压缩接管：给所有当前及之后发现的压缩引擎包装 summarize；动态读取开关。
 * @param {{ctx: any, getLive: () => any, dataDirOf: () => string, warn: (message: string) => void, runProgressSummaryImpl?: Function, buildDocument?: Function, precompact?: any, precompactTick?: Function}} deps - 依赖。
 * @returns {{sync: () => number, restore: () => void, count: () => number, dispose: () => void}} 控制句柄。
 */
export function installCompactionOverride({ ctx, getLive, dataDirOf, warn, runProgressSummaryImpl, buildDocument, precompact, precompactTick, onAutoCompactionSummary, isAutoCompactionSuspended, onManualCompaction }) {
  /** @type {Map<any, any>} */
  const patched = new Map()
  let tokenMeterRef
  let warnedNoEngine = false
  // 各会话 contextWindow：由 agent/pre-step 的 precompactTick 按 sessionId 就地写入，
  // 避免在 config getter 里全量扫描会话、或在主/子会话交替时串用另一个会话的窗口。
  const activeContextWindows = new Map()
  const modelWindowOverrides = new Map()
  // 按会话隔离压缩阈值窗口：用 AsyncLocalStorage 把当前宿主方法调用的会话 ID 绑定到整条异步调用链，
  // config getter 只读本调用链的会话窗口，不再依赖“最近一次 pre-step”的全局值。
  const sessionALS = new AsyncLocalStorage()
  const manualCompactionALS = new AsyncLocalStorage()
  const pruneALS = new AsyncLocalStorage()
  const setActiveContextWindow = (sessionId, window) => {
    const id = sessionId === undefined || sessionId === null ? undefined : String(sessionId)
    if (Number.isFinite(window) && window > 0 && id !== undefined) {
      activeContextWindows.set(id, window)
      if (modelWindowOverrides.has(id) && modelWindowOverrides.get(id) !== window) modelWindowOverrides.delete(id)
    } else {
      if (id !== undefined) { activeContextWindows.delete(id); modelWindowOverrides.delete(id) }
    }
  }
  const warnNoEngineOnce = (message) => {
    if (warnedNoEngine) return
    warnedNoEngine = true
    warn(message)
  }

  function getTokenMeter() {
    if (tokenMeterRef !== undefined && typeof tokenMeterRef.estimateMessage === 'function') return tokenMeterRef
    try {
      const candidate = ctx.get?.('tokenMeter')
      if (candidate !== undefined && typeof candidate.estimateMessage === 'function') tokenMeterRef = candidate
    } catch { /* 不可用 */ }
    return typeof tokenMeterRef?.estimateMessage === 'function' ? tokenMeterRef : undefined
  }

  function readLiveConfig() {
    try { return getLive?.() ?? {} } catch { return {} }
  }

  function readContextWindow(session) {
    try {
      const id = session?.id !== undefined ? String(session.id) : undefined
      if (id !== undefined && modelWindowOverrides.has(id)) return modelWindowOverrides.get(id)
      const tm = getTokenMeter()
      const pressure = measureContextTokens(tm, session)
      if (pressure && Number.isFinite(pressure.contextWindow) && pressure.contextWindow > 0) return pressure.contextWindow
    } catch { /* 不可用则走未封顶默认 */ }
    return undefined
  }

  async function runKernel(args) {
    if (typeof runProgressSummaryImpl === 'function') return runProgressSummaryImpl(args)
    const hostMod = await import('./compaction-host.mjs')
    return hostMod.runProgressSummary(args)
  }

  // 自动工具裁剪由 autoPruneToolResults 独立控制（默认 true，仅显式 false 关闭），与 compactReplaceNative 解耦；
  // keepRecent 取活配置 toolPruneKeepRecent（默认 25，由 pruneOldToolResults 统一校验回退）。
  async function pruneAfterCompaction(engine, session, signal) {
    const live = readLiveConfig()
    if (live.autoPruneToolResults === false) return
    if (session === undefined || session === null) return
    let meter
    try { meter = engine?.ctx?.get?.('tokenMeter') ?? getTokenMeter() } catch { meter = getTokenMeter() }
    try {
      const result = await pruneOldToolResultsWithDigest({
        session, tokenMeter: meter,
        keepRecent: live.toolPruneKeepRecent,
        keepTokens: live.toolPruneKeepTokens,
        minPruneTokens: live.toolPruneMinPruneTokens,
        modelContextWindow: readContextWindow(session),
        warn,
        condenseToolText: async ({ seq, text, signal: innerSignal, timeoutMs }) => (await import('./compaction-host.mjs')).condenseToolOutputForCtx(ctx, { seq, text, sessionId: String(session.id ?? ''), session, signal: innerSignal ?? signal, timeoutMs: timeoutMs ?? 30_000, modelContextWindow: readContextWindow(session) }),
        signal,
        totalTimeoutMs: 30_000,
        maxCandidates: 8,
      })
      if (result.pruned > 0) warn(`kt-rewind: cleared ${result.pruned} old tool outputs (${result.charsRemoved} chars) after compaction`)
    } catch (error) {
      warn(`kt-rewind: post-compaction tool prune failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
    }
  }

  function wrapCompactionMethod(engine, methodName, methodPatches) {
    const original = engine[methodName]
    if (typeof original !== 'function') return
    const hadOwn = Object.prototype.hasOwnProperty.call(engine, methodName)
    const wrapped = async function (...args) {
      let session
      for (const arg of args) {
        if (arg === null || typeof arg !== 'object') continue
        if (arg.session !== undefined && arg.session !== null) { session = arg.session; break }
        if (typeof arg.id === 'string' && (typeof arg.snapshotEvents === 'function' || arg.surface !== undefined)) { session = arg; break }
      }
      const sessionId = session?.id !== undefined ? String(session.id) : undefined
      if (sessionId !== undefined && !activeContextWindows.has(sessionId)) {
        const win = readContextWindow(session)
        if (Number.isFinite(win) && win > 0) activeContextWindows.set(sessionId, win)
      }
      const invoke = async () => {
        // #42：挂起会话的自动压缩入口直接返回 null（不落宿主原生自动压缩）；手动路径（compactNow/compactRegion）不受影响。
        const isManual = manualCompactionALS.getStore() === true
        const autoSuspended = sessionId !== undefined && !isManual && typeof isAutoCompactionSuspended === 'function' && isAutoCompactionSuspended(sessionId) === true
        if (autoSuspended && (methodName === 'compactIfNeeded' || methodName === 'compactPressure' || methodName === 'compactStepPressure')) return null
        // 切模型时按新 header 的 provider/model 解析新窗口，避免 tokens 阈值继续用旧模型窗口换算。
        if (sessionId !== undefined && (methodName === 'compactPressure' || methodName === 'compactStepPressure')) {
          const headerArg = args[1]
          const provider = headerArg?.provider ?? headerArg?.config?.provider
          const model = headerArg?.model ?? headerArg?.config?.model
          if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') {
            try {
              const llm = ctx.get('llm')
              if (llm && typeof llm.resolveModelInfo === 'function') {
                const signal = args.find(arg => arg && typeof arg === 'object' && typeof arg.aborted === 'boolean' && typeof arg.addEventListener === 'function')
                const info = await llm.resolveModelInfo(provider, model, signal)
                const newWindow = info?.context?.contextWindow
                if (Number.isFinite(newWindow) && newWindow > 0) { modelWindowOverrides.set(sessionId, newWindow); activeContextWindows.set(sessionId, newWindow) }
              }
            } catch { /* 解析失败保留原窗口/降级原生 */ }
          }
        }
        const nestedState = pruneALS.getStore()
        const state = nestedState ?? { compacted: false }
        const surfaceBefore = Array.isArray(session?.surface?.nodes) ? session.surface.nodes.join(',') : undefined
        const runOriginal = async () => {
          const result = await original.apply(this, args)
          const surfaceAfter = Array.isArray(session?.surface?.nodes) ? session.surface.nodes.join(',') : undefined
          if (surfaceBefore !== undefined && surfaceAfter !== undefined && surfaceAfter !== surfaceBefore) state.compacted = true
          if (result !== null && typeof result === 'object') {
            if ((Array.isArray(result.shadowedSeqs) && result.shadowedSeqs.length > 0) || result.shadowedRange || result.summary || result.compacted === true) state.compacted = true
          }
          return result
        }
        let result
        if (nestedState) {
          result = await runOriginal()
        } else {
          result = await pruneALS.run(state, runOriginal)
        }
        if (!nestedState && state.compacted && session !== undefined && session !== null) {
          const signal = args.find(arg => arg && typeof arg === 'object' && typeof arg.aborted === 'boolean' && typeof arg.addEventListener === 'function')
          await pruneAfterCompaction(this, session, signal)
        }
        return result
      }
      const run = () => (sessionId === undefined ? invoke() : sessionALS.run(sessionId, invoke))
      if (methodName !== 'compactNow' && methodName !== 'compactRegion') return run()
      return manualCompactionALS.run(true, async () => {
        const result = await run()
        if (sessionId !== undefined && typeof onManualCompaction === 'function') {
          try { onManualCompaction(sessionId) } catch { /* 手动压缩复位失败不阻塞压缩 */ }
        }
        return result
      })
    }
    engine[methodName] = wrapped
    methodPatches.push({ methodName, original, wrapped, hadOwn })
  }

  function sync() {
    for (const engine of discoverCompactionEngines(ctx, warnNoEngineOnce)) {
      if (patched.has(engine) || engine[PATCH_MARK] !== undefined) continue
      if (tokenMeterRef === undefined) {
        try {
          const meter = engine?.ctx?.get?.('tokenMeter')
          if (meter !== undefined && typeof meter.estimateMessage === 'function') tokenMeterRef = meter
        } catch { /* tokenMeter 需由引擎上下文注入；不可读时留待后续 */ }
      }
      const hadOwn = Object.prototype.hasOwnProperty.call(engine, 'summarize')
      const original = engine.summarize
      if (typeof original !== 'function') continue
      const wrapper = async function (input, agent, signal) {
        // 触发压缩的会话窗口优先：config getter 无会话参数，用本次 summarize 的 agent.session 作为当前窗口提示，
        // 结束后恢复，避免主/子会话交替 pre-step 时串用另一个会话的 contextWindow。
        const triggerId = agent?.session?.id !== undefined ? String(agent.session.id) : undefined
        if (triggerId !== undefined && agent?.session !== undefined && !activeContextWindows.has(triggerId)) {
          const win = readContextWindow(agent.session)
          if (Number.isFinite(win) && win > 0) activeContextWindows.set(triggerId, win)
        }
        // 整个摘要调用（含接管分支与回退原生）都绑定到会话 ALS 上下文，config getter 只读本调用链会话窗口。
        const boundSessionId = triggerId ?? ''
        const isManual = manualCompactionALS.getStore() === true
        const suspendedAuto = typeof isAutoCompactionSuspended === 'function' && boundSessionId !== '' && isAutoCompactionSuspended(boundSessionId) === true && !isManual
        return await sessionALS.run(boundSessionId, async () => {
        if (readLiveConfig().compactReplaceNative === true && !suspendedAuto) {
          const session = agent?.session
          const shadowedSeqs = resolveShadowedSeqsFromInput(session, input)
          if (shadowedSeqs && shadowedSeqs.length > 0) {
            const live = readLiveConfig()
            const sessionId = String(session.id)
            let accountStartedAt = Date.now()
            let accountMode = 'auto'
            try {
              const shadowedSet = new Set(shadowedSeqs)
              const lastRealUserSeq = [...(session.surface?.nodes ?? [])].reverse().find(seq => {
                const event = session.eventAt(seq)
                return event?.type === 'user/message' && event?.data?.source?.kind === 'user'
              })
              if (lastRealUserSeq !== undefined && shadowedSet.has(lastRealUserSeq)) {
                warn('kt-rewind: 当前单轮超过压缩保留预算，用户请求开头将纳入 7 段摘要（可用 /kt-rewind recall 取回原文）')
              }
              let progressMarkdown = ''
              let meta = {}
              if (live.precompactBackground !== false && precompact) {
                let draftModelKey = ''
                try {
                  const hdr = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined
                  const cfg = hdr?.config ?? hdr
                  draftModelKey = `${cfg?.provider ?? ''}/${cfg?.model ?? ''}`
                } catch { draftModelKey = '' }
                const draft = await precompact.takeMatching({
                  sessionId, shadowedSeqs, modelKey: draftModelKey || undefined,
                  modelContextWindow: readContextWindow(session),
                  batchTokens: live.compactSummaryBatchTokens,
                  timeoutMs: 90_000,
                })
                if (draft && typeof draft.markdown === 'string' && draft.markdown.trim() !== '') {
                  progressMarkdown = draft.markdown
                  meta = draft
                  accountMode = 'precompact-hit'
                  // 预写命中：耗时才从实际提交开始计（不含后台预写耗时）。
                  accountStartedAt = Date.now()
                }
              }
              if (!progressMarkdown) {
                let summaryRes
                try {
                  summaryRes = await runKernel({
                    ctx,
                    dataDir: dataDirOf(),
                    sessionId,
                    session: agent?.session,
                    agent,
                    events: session.snapshotEvents(),
                    plan: { shadowedSeqs },
                    focus: '',
                    timeoutMs: 180_000,
                    batchTokens: live.compactSummaryBatchTokens,
                    modelContextWindow: readContextWindow(session),
                    signal,
                    warn,
                  })
                } catch (kernelError) {
                  if (signal?.aborted === true || kernelError?.name === 'AbortError') throw kernelError
                  const reason = kernelError && typeof kernelError.message === 'string' ? kernelError.message : String(kernelError)
                  const category = classifySummaryFailure(reason, signal)
                  const err = new Error(`guide 压缩摘要失败（${category}）：${reason}`)
                  err.category = category
                  err.noFallback = true
                  throw err
                }
                if (summaryRes?.ok !== true || typeof summaryRes.markdown !== 'string' || summaryRes.markdown.trim() === '') {
                  const errText = String(summaryRes?.error ?? '进度摘要为空')
                  const category = summaryRes?.category ?? classifySummaryFailure(errText, signal)
                  const err = new Error(`guide 压缩摘要未完整生成（${category}）：${errText}`)
                  err.category = category
                  err.noFallback = true
                  throw err
                }
                progressMarkdown = summaryRes.markdown
                meta = summaryRes
              }
              const finalText = typeof buildDocument === 'function'
                ? await buildDocument({ session, progressMarkdown, focus: '', enginePath: true, agent, manual: isManual })
                : progressMarkdown
              try {
                if (typeof onAutoCompactionSummary === 'function') {
                  onAutoCompactionSummary({ agent, session, shadowedSeqs, mode: accountMode, finalText, progressMarkdown, startedAt: accountStartedAt, manual: isManual })
                }
              } catch (accountError) {
                warn(`kt-rewind: 自动压缩账目登记降级: ${accountError && typeof accountError.message === 'string' ? accountError.message : String(accountError)}`)
              }
              // 注意宿主 frameSummary 会自行包裹 <compacted-summary>，这里只返回正文不重复套标签。
              precompact?.noteCompactionSucceeded?.(sessionId)
              return {
                summary: [{ type: 'text', text: finalText }],
                rawOutput: [{ type: 'text', text: progressMarkdown }],
                llmStreamCall: true,
                ...(meta.provider ? { provider: meta.provider } : {}),
                ...(meta.model ? { model: meta.model } : {}),
                maxTokens: meta.maxTokens ?? SAFE_SUMMARY_MAX_TOKENS,
                ...(meta.usage ? { usage: meta.usage } : {}),
              }
            } catch (error) {
              if (signal?.aborted === true || error?.name === 'AbortError') throw error
              if (error?.noFallback === true) throw error
              warn(`kt-rewind: 共享摘要内核未产出结果，交回原生压缩: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
            }
          } else {
            warn('kt-rewind: 未能将宿主压缩输入映射到当前 surface 区间，交回原生压缩')
          }
        } else if (suspendedAuto) {
          warn('kt-rewind: 自动压缩已熔断挂起，跳过自动压缩（手动压缩仍可用）')
          return { summary: [], rawOutput: [], llmStreamCall: false, skipped: 'auto-compaction-suspended' }
        }
        const result = await original.call(this, input, agent, signal)
        return result
        })
      }
      // 触发阈值控制：把实例的 config 属性换成动态 getter（原配置对象冻结不动），
      // 绝对 token 阈值 > 0 优先，否则百分比 > 0 时返回调整后的副本；两者都为 0 时返回原配置。
      let baseConfig = engine.config
      let configCache = { key: '0:0:0', config: baseConfig }
      let configCacheBase = baseConfig
      const readAdjustedConfig = () => {
        if (baseConfig !== configCacheBase) {
          configCacheBase = baseConfig
          configCache = { key: '', config: baseConfig }
        }
        const percent = effectiveThresholdPercent(getLive().compactThresholdPercent)
        const tokens = effectiveThresholdTokens(getLive().compactThresholdTokens)
        const storeSessionId = sessionALS.getStore()
        const configSessionId = typeof storeSessionId === 'string' && storeSessionId !== '' ? storeSessionId : undefined
        // #42：挂起会话返回禁用自动触发的配置（宿主 config.auto=false 语义）；手动压缩调用链保持原配置。
        const isManual = manualCompactionALS.getStore() === true
        const suspendedConfig = configSessionId !== undefined && !isManual && typeof isAutoCompactionSuspended === 'function' && isAutoCompactionSuspended(configSessionId) === true
        const withAuto = (cfg) => (suspendedConfig ? { ...cfg, auto: false } : cfg)
        if (percent <= 0 && tokens <= 0) return withAuto(baseConfig)
        // 绝对阈值按当前触发会话窗口换算；窗口未知时降级原生，不猜测。
        const window = tokens > 0 && configSessionId !== undefined ? ((modelWindowOverrides.get(configSessionId) ?? activeContextWindows.get(configSessionId)) ?? 0) : 0
        const key = `${configSessionId ?? ''}:${percent}:${tokens}:${window}:${String(baseConfig?.thresholdRatio)}`
        if (configCache.key !== key) {
          configCache = { key, config: buildThresholdAdjustedConfig(baseConfig, { percent, tokens, contextWindow: window }) }
        }
        return withAuto(configCache.config)
      }
      const configDescriptor = Object.getOwnPropertyDescriptor(engine, 'config')
      let configOverridden = false
      try {
        Object.defineProperty(engine, 'config', {
          configurable: true,
          enumerable: true,
          get: readAdjustedConfig,
          set(value) { baseConfig = value },
        })
        configOverridden = true
      } catch (error) {
        warn(`kt-rewind: wrap compaction config failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
      const methodPatches = []
      try {
        engine.summarize = wrapper
        engine[PATCH_MARK] = wrapper
        wrapCompactionMethod(engine, 'compactRegion', methodPatches)
        wrapCompactionMethod(engine, 'compactNow', methodPatches)
        wrapCompactionMethod(engine, 'compactRange', methodPatches)
        wrapCompactionMethod(engine, 'compactIfNeeded', methodPatches)
        wrapCompactionMethod(engine, 'compactPressure', methodPatches)
        wrapCompactionMethod(engine, 'compactStepPressure', methodPatches)
        patched.set(engine, { original, wrapper, hadOwn, configDescriptor, configOverridden, methodPatches, latestConfig: () => baseConfig })
      } catch (error) {
        try {
          if (engine.summarize === wrapper) {
            if (hadOwn) engine.summarize = original
            else delete engine.summarize
          }
          if (engine[PATCH_MARK] === wrapper) delete engine[PATCH_MARK]
        } catch { /* noop */ }
        for (const patch of methodPatches) {
          try {
            if (engine[patch.methodName] === patch.wrapped) {
              if (patch.hadOwn) engine[patch.methodName] = patch.original
              else delete engine[patch.methodName]
            }
          } catch { /* noop */ }
        }
        if (configOverridden) {
          try {
            if (configDescriptor !== undefined) Object.defineProperty(engine, 'config', configDescriptor)
            else delete engine.config
          } catch { /* noop */ }
        }
        warn(`kt-rewind: wrap compaction engine failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
    }
    return patched.size
  }

  function restore() {
    for (const [engine, entry] of patched) {
      try {
        if (engine[PATCH_MARK] === entry.wrapper) {
          if (engine.summarize === entry.wrapper) {
            if (entry.hadOwn) engine.summarize = entry.original
            else delete engine.summarize
          }
          if (entry.configOverridden) {
            if (entry.configDescriptor !== undefined) {
              if (entry.configDescriptor.get === undefined && 'value' in entry.configDescriptor && typeof entry.latestConfig === 'function') {
                Object.defineProperty(engine, 'config', { ...entry.configDescriptor, value: entry.latestConfig() })
              } else {
                Object.defineProperty(engine, 'config', entry.configDescriptor)
              }
            } else delete engine.config
          }
          for (const patch of entry.methodPatches ?? []) {
            try {
              if (engine[patch.methodName] === patch.wrapped) {
                if (patch.hadOwn) engine[patch.methodName] = patch.original
                else delete engine[patch.methodName]
              }
            } catch { /* noop */ }
          }
          delete engine[PATCH_MARK]
        }
      } catch {
        // 引擎可能已销毁；忽略恢复失败
      }
    }
    patched.clear()
  }

  sync()
  let scheduledSyncs = 0
  const scheduledSync = () => {
    sync()
    scheduledSyncs += 1
    if (scheduledSyncs >= 3 && patched.size === 0) warnNoEngineOnce('kt-rewind: 未发现压缩引擎，接管未生效')
  }
  const timers = [
    setTimeout(scheduledSync, 0),
    setTimeout(scheduledSync, 500),
    setTimeout(scheduledSync, 2500),
  ]
  for (const timer of timers) timer.unref?.()
  // preset 引擎可能懒挂载（新开会话/预设重建在 2.5s 之后），15s 周期兜底补挂未接管实例；dispose 时一并清理。
  const interval = setInterval(() => {
    try { sync() } catch { /* noop */ }
  }, 15000)
  interval.unref?.()
  let disposeService
  try {
    disposeService = ctx.on('internal/service', (name) => {
      if (name === 'compaction') sync()
    }, { global: true })
  } catch {
    disposeService = undefined
  }
  let disposePreStep
  try {
    disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
      try {
        const session = payload?.agent?.session
        const meter = getTokenMeter()
        // 与替代原生压缩开关解耦：只要未显式设 autoPruneToolResults: false 就在步前裁剪（协作工具豁免）。
        const live = readLiveConfig()
        if (live.autoPruneToolResults !== false && session !== undefined && session !== null) {
          // pre-step 关键路径只做同步清理（原清理占位），绝不串行调用模型阻塞下一步；AI 一句话压缩只在压缩完成后的后台路径执行。
          const result = pruneOldToolResults({
            session, tokenMeter: meter,
            keepRecent: live.toolPruneKeepRecent,
            keepTokens: live.toolPruneKeepTokens,
            minPruneTokens: live.toolPruneMinPruneTokens,
            modelContextWindow: readContextWindow(session),
            // 错开宿主与压缩自己的裁剪区间：按历史 shadow 事件排除已记账 seq，避免重复替换与影子价格邻接冲突。
            events: typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : session.events,
            warn,
          })
          if (result.pruned > 0) warn(`kt-rewind: cleared ${result.pruned} old tool outputs (${result.charsRemoved} chars) before step`)
        }
      } catch (error) {
        warn(`kt-rewind: pre-step tool prune failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
      // #44/#7：自动压缩触发前用统一策略收缩旧工具结果（与 host precompactTick 同一 helper/输入）；
      // 估算回到触发线下时只跳过摘要启动，仍调用 precompactTick 刷新 breaker usage/窗口。
      let skipSummaryTick = false
      try {
        const session = payload?.agent?.session
        if (session !== undefined && session !== null) {
          const live = readLiveConfig()
          const contextWindow = readContextWindow(session)
          if (Number.isFinite(contextWindow) && contextWindow > 0) {
            const meter = getTokenMeter()
            const measured = measureContextTokens(meter, session)
            let contextTokens
            if (measured && Number.isFinite(measured.tokens)) contextTokens = measured.tokens
            else if (measured && Number.isFinite(measured.projectedTokens)) contextTokens = measured.projectedTokens
            const shrink = shrinkBeforeSummary({
              session, tokenMeter: meter, live, contextWindow, contextTokens,
              route: readShrinkRoute(session), baseConfig: hostBaseConfig(), warn,
            })
            if (shrink.changed > 0) {
              warn(`kt-rewind: shrunk ${shrink.changed} old tool outputs before auto compaction (${shrink.saved} tokens saved)`)
              if (shrink.belowTriggerAfter) skipSummaryTick = true
            }
          }
        }
      } catch (error) {
        warn(`kt-rewind: pre-step tool shrink failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
      try {
        const pending = precompactTick?.(payload?.agent, { skipStart: skipSummaryTick })
        if (pending && typeof pending.then === 'function') pending.catch(() => { /* 预写后台草稿绝不阻塞主对话 */ })
      } catch { /* 预写后台草稿绝不阻塞主对话 */ }
      return typeof next === 'function' ? next() : undefined
    }, { prepend: true })
  } catch {
    disposePreStep = undefined
  }
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    clearInterval(interval)
    try { disposeService?.() } catch { /* noop */ }
    try { disposePreStep?.() } catch { /* noop */ }
    restore()
  }
  try {
    ctx.effect?.(() => dispose, 'kt-rewind.compaction.override')
  } catch {
    // 测试/精简上下文没有 effect：调用方仍可手动 dispose
  }
  /** 当前被接管引擎的宿主原始配置（native 模式的阈值/余量/保留口径都从它读，不另复制常量）。 */
  function hostBaseConfig() {
    for (const entry of patched.values()) {
      try {
        const cfg = typeof entry.latestConfig === 'function' ? entry.latestConfig() : undefined
        if (cfg && typeof cfg === 'object') return cfg
      } catch { /* 该引擎不可读则看下一个 */ }
    }
    return undefined
  }
  return { sync, restore, count: () => patched.size, dispose, getTokenMeter, setActiveContextWindow, hostBaseConfig }
}
