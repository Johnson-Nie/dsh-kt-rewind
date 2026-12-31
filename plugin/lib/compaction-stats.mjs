// lib/compaction-stats.mjs — 压缩账目（#11）：Host 统一记账内核 + 客户端账目行纯格式化 view-model。
// 账目只记录客观数字：被摘要步数、压缩前后上下文 token（与 contextUsageGet 同源）、摘要 token、耗时与触发方式。

/** 允许的压缩触发方式。 */
export const COMPACTION_MODES = Object.freeze(['manual', 'auto', 'precompact-hit'])

/**
 * 取有限非负数，否则 undefined。
 * @param {unknown} value - 原始值。
 * @returns {number|undefined} 规整后的数值。
 */
function finiteNonNegative(value) {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.round(n)
}

/**
 * 从 contextUsageGet/readContextUsage 同源读数中取压缩前 token（优先实测 pressureTokens，回退 projectedTokens）。
 * @param {{pressureTokens?: number, projectedTokens?: number}|undefined|null} usage - 同源读数。
 * @returns {number|undefined} token 数。
 */
export function pickTokensBefore(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  return finiteNonNegative(usage.pressureTokens) ?? finiteNonNegative(usage.projectedTokens)
}

/**
 * 从同源读数中取压缩后 token（优先估算 projectedTokens，回退 pressureTokens）。
 * @param {{pressureTokens?: number, projectedTokens?: number}|undefined|null} usage - 同源读数。
 * @returns {number|undefined} token 数。
 */
export function pickTokensAfter(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  return finiteNonNegative(usage.projectedTokens) ?? finiteNonNegative(usage.pressureTokens)
}

/**
 * 统计压缩区间内被摘要的步数：assistant/message 与 tool/result（与既有压力计量口径一致）。
 * @param {readonly any[]} events - 会话事件。
 * @param {Iterable<number>|undefined} shadowedSeqs - 被摘要/隐藏的 seq 集合。
 * @returns {number} 步数。
 */
export function countSummarizedSteps(events, shadowedSeqs) {
  if (!Array.isArray(events) || !shadowedSeqs) return 0
  const hidden = shadowedSeqs instanceof Set ? shadowedSeqs : new Set(shadowedSeqs)
  let count = 0
  for (const event of events) {
    if (!event || !hidden.has(event.seq)) continue
    if (event.type === 'assistant/message' || event.type === 'tool/result') count += 1
  }
  return count
}

/**
 * 用宿主 tokenMeter 测摘要文档 token；不可用时按字符数估算（约 3 字符/token）。
 * @param {any} tokenMeter - 宿主 tokenMeter（ctx.get('tokenMeter')）。
 * @param {string} text - 摘要文档正文。
 * @returns {number|undefined} token 数。
 */
export function measureSummaryTokens(tokenMeter, text) {
  const source = String(text ?? '')
  if (source === '') return 0
  try {
    if (tokenMeter && typeof tokenMeter.estimateMessage === 'function') {
      const est = tokenMeter.estimateMessage({ role: 'user', content: [{ type: 'text', text: source }] })
      const n = finiteNonNegative(est)
      if (n !== undefined) return n
    }
  } catch { /* 降级估算 */ }
  return Math.ceil(Array.from(source).length / 3)
}

/**
 * 规整账目对象：缺失/非法的字段直接省略（旧日志/不完整输入不渲染）。
 * @param {any} stats - 原始账目。
 * @returns {object|undefined} 规整后的账目。
 */
export function normalizeCompactionStats(stats) {
  if (!stats || typeof stats !== 'object') return undefined
  const mode = COMPACTION_MODES.includes(stats.mode) ? stats.mode : undefined
  const stepsSummarized = finiteNonNegative(stats.stepsSummarized)
  const tokensBefore = finiteNonNegative(stats.tokensBefore)
  const tokensAfter = finiteNonNegative(stats.tokensAfter)
  const summaryTokens = finiteNonNegative(stats.summaryTokens)
  const durationMs = finiteNonNegative(stats.durationMs)
  if (mode === undefined || stepsSummarized === undefined || tokensBefore === undefined || durationMs === undefined) return undefined
  const out = { mode, stepsSummarized, tokensBefore, durationMs }
  if (tokensAfter !== undefined) out.tokensAfter = tokensAfter
  if (summaryTokens !== undefined) out.summaryTokens = summaryTokens
  return out
}

/**
 * Host 统一记账入口：手动/自动/预写命中共用。
 * @param {{mode?: string, stepsSummarized?: number, tokensBefore?: number, tokensAfter?: number, summaryTokens?: number, durationMs?: number}} input - 原始读数。
 * @returns {object|undefined} 规整账目。
 */
export function buildCompactionStats(input) {
  return normalizeCompactionStats(input)
}

/**
 * token 短标签：k/M 保留一位小数。
 * @param {number} value - token 数。
 * @returns {string} 短标签。
 */
export function formatTokenCount(value) {
  const n = finiteNonNegative(value)
  if (n === undefined) return '—'
  if (n < 1000) return String(n)
  if (n < 1000000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1000000).toFixed(1)}M`
}

/**
 * 耗时短标签：秒保留一位小数（整秒去掉 .0），超过一分钟给 m/s。
 * @param {number} ms - 毫秒。
 * @returns {string} 短标签。
 */
export function formatDuration(ms) {
  const n = finiteNonNegative(ms)
  if (n === undefined) return '—'
  const seconds = n / 1000
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}s`
  }
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, '0')}s`
}

/**
 * 客户端账目行纯格式化：`N 步已摘要 · 上下文 X → ~Y（摘要 Z）· 耗时 Ts`；预写命中追加标记。
 * @param {any} stats - 账目。
 * @returns {string} 账目行；旧日志/缺失必填数字返回空串（调用方不渲染）。
 */
export function formatCompactionStatsLine(stats) {
  const normalized = normalizeCompactionStats(stats)
  if (!normalized) return ''
  const { mode, stepsSummarized, tokensBefore, tokensAfter, summaryTokens, durationMs } = normalized
  let context = `上下文 ${formatTokenCount(tokensBefore)}`
  if (tokensAfter !== undefined) context += ` → ~${formatTokenCount(tokensAfter)}`
  if (summaryTokens !== undefined) context += `（摘要 ${formatTokenCount(summaryTokens)}）`
  let line = `${stepsSummarized} 步已摘要 · ${context}· 耗时 ${formatDuration(durationMs)}`
  if (mode === 'precompact-hit') line += ' · 预写命中'
  return line
}

/**
 * 客户端渲染用 view-model（纯函数）：旧日志无账目时 visible=false，不渲染。
 * @param {any} stats - hidden 区间附带的 stats。
 * @returns {{visible: boolean, line: string, mode?: string, prewrite: boolean}} view-model。
 */
export function buildCompactionStatsViewModel(stats) {
  const normalized = normalizeCompactionStats(stats)
  if (!normalized) return { visible: false, line: '', prewrite: false }
  return {
    visible: true,
    line: formatCompactionStatsLine(normalized),
    mode: normalized.mode,
    prewrite: normalized.mode === 'precompact-hit',
  }
}
