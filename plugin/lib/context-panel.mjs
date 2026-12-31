// lib/context-panel.mjs — 上下文面板（#14）：分类占用、生效阈值与压缩账本的纯视图数据。
//
// 设计约束：
// - 用量/阈值部分只转发 readContextUsage 的同源读数，不另算一套，保证与 contextUsageGet / 设置页回显一致。
// - 压缩账本从会话原始日志折叠：累计压缩标记事件数、最近一次账目、当前摘要与硬规则块占用。
// - 账目 stats 按 #11 约定容错读取：优先伴生记录 plugin:kt-rewind/compact-stats，其次 projection hidden 区间上的
//   stats、标记事件自身携带的 stats；逐字段规整，缺字段或旧日志（完全没有 stats）不报错、不虚构数字。

import { isSummaryEvent } from './compaction.mjs'
import { HARD_RULES_CLOSE, HARD_RULES_OPEN } from './preserve-blocks.mjs'

/** 压缩账目伴生记录类型（#11）：{markerSeq,startSeq,endSeq,stats}，ignorable 仅日志。 */
export const COMPACT_STATS_LOG_TYPE = 'plugin:kt-rewind/compact-stats'

const STAT_NUMBER_KEYS = ['stepsSummarized', 'tokensBefore', 'tokensAfter', 'summaryTokens', 'durationMs']

/**
 * 有限非负数（取整），否则 undefined。
 * @param {unknown} value - 原始值。
 * @returns {number|undefined} 规整后的数。
 */
function finiteNonNegativeInt(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  if (value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.round(n)
}

/**
 * 容错规整压缩账目：只保留存在且合法的字段；一个可识别字段都没有时返回 null（视为无账目）。
 * @param {any} raw - 原始 stats（可能来自旧日志、不完整记录或损坏数据）。
 * @returns {{mode?: string, stepsSummarized?: number, tokensBefore?: number, tokensAfter?: number, summaryTokens?: number, durationMs?: number}|null} 规整后的账目或 null。
 */
export function normalizePanelCompactionStats(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  /** @type {Record<string, any>} */
  const out = {}
  let recognized = false
  for (const key of STAT_NUMBER_KEYS) {
    const n = finiteNonNegativeInt(raw[key])
    if (n !== undefined) {
      out[key] = n
      recognized = true
    }
  }
  if (typeof raw.mode === 'string' && raw.mode.trim() !== '') {
    out.mode = raw.mode.trim()
    recognized = true
  }
  return recognized ? out : null
}

/**
 * 用宿主 tokenMeter 估算文本 token；不可用时按字符数估算（约 3 字符/token）。
 * @param {any} tokenMeter - 宿主 tokenMeter。
 * @param {string} text - 文本。
 * @returns {number} token 数。
 */
export function measurePanelTextTokens(tokenMeter, text) {
  const source = String(text ?? '')
  if (source === '') return 0
  try {
    if (tokenMeter && typeof tokenMeter.estimateMessage === 'function') {
      const est = tokenMeter.estimateMessage({ role: 'user', content: [{ type: 'text', text: source }] })
      const n = finiteNonNegativeInt(est)
      if (n !== undefined) return n
    }
  } catch { /* 降级估算 */ }
  return Math.ceil(Array.from(source).length / 3)
}

/**
 * 从消息 content 取可见文本（容错字符串/分块数组）。
 * @param {any} content - 消息内容。
 * @returns {string} 文本。
 */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * 摘要标记事件的完整文档文本。
 * @param {any} event - user/message 事件。
 * @returns {string} 文档文本。
 */
function summaryEventText(event) {
  const data = event?.data
  if (!data || typeof data !== 'object') return ''
  return contentText(data.content ?? data.message?.content ?? data.text)
}

/**
 * 抽出一个摘要文档里的全部 <user-hard-rules> 块（含标签，按原样计占用）。
 * @param {string} text - 摘要文档文本。
 * @returns {string[]} 硬规则块列表。
 */
export function extractHardRulesBlockTexts(text) {
  const source = String(text ?? '')
  const blocks = []
  let cursor = 0
  while (source !== '') {
    const start = source.indexOf(HARD_RULES_OPEN, cursor)
    if (start < 0) break
    const end = source.indexOf(HARD_RULES_CLOSE, start + HARD_RULES_OPEN.length)
    if (end < 0) break
    const stop = end + HARD_RULES_CLOSE.length
    blocks.push(source.slice(start, stop))
    cursor = stop
  }
  return blocks
}

/**
 * 收集各标记 seq 的压缩账目：标记自带 stats < projection hidden.stats < 伴生记录（按事件 seq 后者覆盖）。
 * @param {readonly any[]} events - 会话原始事件（升序不必保证）。
 * @param {any} projectionHidden - 可选 projection hidden 区间列表。
 * @returns {Map<number, object>} markerSeq → 规整账目。
 */
function collectStatsByMarker(events, projectionHidden) {
  /** @type {Map<number, object>} */
  const byMarker = new Map()
  for (const event of events) {
    if (!event || typeof event !== 'object' || event.type !== 'user/message' || !isSummaryEvent(event)) continue
    if (!Number.isInteger(event.seq)) continue
    const direct = normalizePanelCompactionStats(event.data?.stats ?? event.stats)
    if (direct) byMarker.set(event.seq, direct)
  }
  if (Array.isArray(projectionHidden)) {
    for (const range of projectionHidden) {
      if (!range || typeof range !== 'object' || !Number.isInteger(range.markerSeq)) continue
      const stats = normalizePanelCompactionStats(range.stats)
      if (stats) byMarker.set(range.markerSeq, stats)
    }
  }
  const records = events
    .filter(event => event && typeof event === 'object' && event.type === COMPACT_STATS_LOG_TYPE && Number.isInteger(event.data?.markerSeq))
    .sort((a, b) => (Number.isInteger(a.seq) ? a.seq : 0) - (Number.isInteger(b.seq) ? b.seq : 0))
  for (const record of records) {
    const stats = normalizePanelCompactionStats(record.data.stats)
    if (stats) byMarker.set(record.data.markerSeq, stats)
  }
  return byMarker
}

/**
 * @typedef {{mode?: string, stepsSummarized?: number, tokensBefore?: number, tokensAfter?: number, summaryTokens?: number, durationMs?: number}} PanelCompactionStats
 * @typedef {{seq: number|null, stats: PanelCompactionStats|null}} PanelCompactionLatest
 * @typedef {{available: boolean, seq: number|null, tokens: number, hardRulesTokens: number}} PanelCurrentSummary
 */

/**
 * 从同源 usage 与会话日志构建 Context 面板数据。
 * @param {{usage?: any, events?: readonly any[], surfaceNodes?: readonly number[]|undefined, projectionHidden?: any, tokenMeter?: any}} [input] - 输入。
 * @returns {any} 面板数据（可 JSON 序列化）。
 */
export function buildContextPanel(input = {}) {
  const usage = input.usage && typeof input.usage === 'object' ? input.usage : {}
  const events = Array.isArray(input.events) ? input.events : []

  // 分类占用：与 contextUsageGet.contextBreakdown 同源；provider 未上报时清零并标记不可用。
  const rawBreakdown = usage.contextBreakdown && typeof usage.contextBreakdown === 'object' ? usage.contextBreakdown : null
  const breakdown = {
    systemTokens: finiteNonNegativeInt(rawBreakdown?.systemTokens) ?? 0,
    toolsTokens: finiteNonNegativeInt(rawBreakdown?.toolsTokens) ?? 0,
    messageTokens: finiteNonNegativeInt(rawBreakdown?.messageTokens) ?? 0,
  }

  // 生效阈值：转发 readContextUsage 的字段，只补一个供占用条定位的 effectivePercent。
  const contextWindow = finiteNonNegativeInt(usage.contextWindow) ?? 0
  const effectiveThresholdTokens = finiteNonNegativeInt(usage.effectiveThresholdTokens) ?? 0
  const threshold = {
    mode: typeof usage.thresholdMode === 'string' && usage.thresholdMode !== '' ? usage.thresholdMode : 'native',
    percent: finiteNonNegativeInt(usage.thresholdPercent) ?? 0,
    tokens: finiteNonNegativeInt(usage.thresholdTokens) ?? 0,
    effectiveThresholdTokens,
    effectivePercent: contextWindow > 0 && effectiveThresholdTokens > 0
      ? Math.round(Math.min(100, (effectiveThresholdTokens / contextWindow) * 100) * 100) / 100
      : null,
    headroomTokens: finiteNonNegativeInt(usage.headroomTokens) ?? 0,
    thresholdTruncated: usage.thresholdTruncated === true,
    contextWindow,
  }

  // 压缩账本：累计标记事件数、最近一次账目、当前摘要与硬规则块占用。
  const markers = events
    .filter(event => event && typeof event === 'object' && Number.isInteger(event.seq) && isSummaryEvent(event))
    .sort((a, b) => a.seq - b.seq)
  const count = markers.length
  const statsByMarker = collectStatsByMarker(events, input.projectionHidden)
  const latestMarker = count > 0 ? markers[count - 1] : null
  /** @type {PanelCompactionLatest|null} */
  const latest = latestMarker ? { seq: latestMarker.seq, stats: statsByMarker.get(latestMarker.seq) ?? null } : null

  let activeMarker = null
  if (Array.isArray(input.surfaceNodes)) {
    const surface = new Set(input.surfaceNodes.filter(Number.isInteger))
    for (let index = markers.length - 1; index >= 0; index -= 1) {
      if (surface.has(markers[index].seq)) {
        activeMarker = markers[index]
        break
      }
    }
  } else if (latestMarker) {
    activeMarker = latestMarker
  }
  let tokens = 0
  let hardRulesTokens = 0
  if (activeMarker) {
    const text = summaryEventText(activeMarker)
    tokens = measurePanelTextTokens(input.tokenMeter, text)
    for (const block of extractHardRulesBlockTexts(text)) {
      hardRulesTokens += measurePanelTextTokens(input.tokenMeter, block)
    }
  }
  /** @type {PanelCurrentSummary} */
  const currentSummary = {
    available: activeMarker !== null,
    seq: activeMarker ? activeMarker.seq : null,
    tokens,
    hardRulesTokens,
  }

  return {
    sessionId: usage.sessionId ?? null,
    usage,
    breakdownAvailable: rawBreakdown !== null,
    breakdown,
    threshold,
    compaction: {
      count,
      hasHistory: count > 0,
      latest,
      currentSummary,
    },
  }
}
