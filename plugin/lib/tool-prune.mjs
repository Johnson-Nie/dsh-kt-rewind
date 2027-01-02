// lib/tool-prune.mjs — 日常旧工具输出预算裁剪（最新一步 + token 保护窗 + 批量阈值）。
import { cleanPromptText, utf8Bytes } from './trajectory.mjs'
//
//   - 不依赖真实用户轮次边界：根会话、子代理会话（只有 agent-message）与超长单回合同样清理；
//   - 最近一个 assistant/message 之后的工具结果（最新一步）一律保留，其余按 token 保护窗与条数上限保护；
//   - 只在最近一次压缩交接摘要（source.kind 含 'compact'）之后扫描；
//   - 协作/派单/技能加载工具（team_task_*、subagent、skill 等）豁免：不清也不占保护窗额度；
//   - 非豁免候选从新到旧按 token 累加，保护窗预算（默认 15000，受模型窗口比例封顶）与条数硬上限
//     （keepRecent 默认 100）内的保留，超出的更老候选累计 token 达到 minPruneTokens（默认 8000）才整批清理；
//   - 不删除原始事件：先写 compaction/prune 影子价格事件，再写 surface replace（带 sourceEventSeqs）。

import { freezeMessage } from '@deepseek-ai/dsh-llm'

export const TOOL_OUTPUT_PRUNE_KEEP_RECENT = 100
/** 默认豁免自动清理的协作/派单/技能工具名（精确匹配）。 */
export const PRUNE_EXEMPT_TOOL_NAMES = Object.freeze([
  'send_message',
  'team_task_create',
  'team_task_update',
  'team_task_list',
  'team_task_get',
  'subagent',
  'subagent_fork',
  'list_agents',
  'wait_agent',
  'skill',
])
/** 默认豁免自动清理的工具名前缀（前缀匹配，覆盖 team_task_* 与 skill* 工具）。 */
export const PRUNE_EXEMPT_TOOL_PREFIXES = Object.freeze(['team_task', 'skill'])
const CHARS_PER_TOKEN = 3
export const CLEARED_PLACEHOLDER_PREFIX = '[tool output cleared to save context:'

/**
 * 计算消息里所有 text 块的 Unicode 码点总长度（images 等非文本块不计）。
 * @param {unknown} content - 消息 content。
 * @returns {number} 字符数。
 */
export function textCharsOfContent(content) {
  if (typeof content === 'string') return Array.from(content).length
  if (!Array.isArray(content)) return 0
  let total = 0
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') total += Array.from(block.text).length
  }
  return total
}

/**
 * 用占位符替换消息里的所有文本块（保留第一处位置与非文本块）；没有文本块返回 null。
 * @param {any} message - ToolResultMessage。
 * @param {string} placeholder - 占位文本。
 * @returns {{content: any[]} | null} 新内容。
 */
export function clearedToolContent(message, placeholder) {
  if (typeof message?.content === 'string') {
    if (message.content === '') return null
    return { content: [{ type: 'text', text: placeholder }] }
  }
  if (!Array.isArray(message?.content)) return null
  let inserted = false
  const content = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      if (!inserted) {
        content.push({ ...block, text: placeholder })
        inserted = true
      }
      continue
    }
    content.push(block)
  }
  return inserted ? { content } : null
}

/**
 * 是否已经是清理占位符（避免重复替换时占位符长度继续缩短）。
 * @param {unknown} content - 消息 content。
 * @returns {boolean} 是否占位符。
 */
export function isClearedToolContent(content) {
  if (typeof content === 'string') return content.startsWith(CLEARED_PLACEHOLDER_PREFIX)
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') return block.text.startsWith(CLEARED_PLACEHOLDER_PREFIX)
  }
  return false
}

/**
 * 估算消息 token 数：优先 tokenMeter，缺失或异常时按字符数粗估。
 * @param {{estimateMessage?: (message: any) => number} | undefined} tokenMeter - token 计量器（可选）。
 * @param {any} message - 原消息。
 * @param {number} chars - 原消息文本字符数。
 * @returns {number} 估算 token 数。
 */
function estimateTokens(tokenMeter, message, chars) {
  if (tokenMeter && typeof tokenMeter.estimateMessage === 'function') {
    try {
      const estimate = tokenMeter.estimateMessage(message)
      if (typeof estimate === 'number' && Number.isFinite(estimate)) return estimate
    } catch { /* 回退到字符粗估 */ }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

/**
 * 工具名是否属于豁免自动清理名单（精确名或前缀）。
 * @param {unknown} toolName - 工具名。
 * @returns {boolean} 是否豁免。
 */
export function isPruneExemptTool(toolName) {
  if (typeof toolName !== 'string' || toolName === '') return false
  if (PRUNE_EXEMPT_TOOL_NAMES.includes(toolName)) return true
  return PRUNE_EXEMPT_TOOL_PREFIXES.some(prefix => toolName.startsWith(prefix))
}

/**
 * 建立 callId → 工具名索引：surface 上的 assistant/message 带有 tool-call 块（id + name），
 * tool/result 用 message.toolCallId（或 source.callId）关联；查不到名字按非豁免处理。
 */
function surfaceToolNames(session, nodes) {
  const names = new Map()
  for (const seq of nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'assistant/message') continue
    const content = event?.data?.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') names.set(block.id, block.name)
    }
  }
  return names
}

/**
 * 清理旧工具输出（surface replace；不改原事件/日志）。
 * 最新一步（最近一个 assistant/message 之后）的工具结果无条件保留；更早的从新到旧按保护窗保留。
 * keepRecent 为保护窗内最大保留条数硬上限（默认 100），主预算为 keepTokens（默认 15000，受模型窗口 maxTokensCapWindowRatio 封顶）。
 * 豁免工具（协作/派单/skill 等）既不清理也不计入保护窗；超出保护窗的候选累计 token < minPruneTokens（默认 8000）时本轮不清。
 * 手动传入的历史参数（autoPruneToolResults / minChars 等）不拦截本函数。
 * @param {{session: any, tokenMeter?: {estimateMessage: (message: any) => number}, keepTokens?: number, minPruneTokens?: number, maxTokensCapWindowRatio?: number, modelContextWindow?: number, keepRecent?: number, events?: Iterable<any>, warn?: (message: string) => void}} options - 参数。
 * @returns {{pruned: number, charsRemoved: number, totalBefore: number, totalAfter: number, skipped?: string}} 结果。
 */
export function pruneOldToolResults({
  session,
  tokenMeter,
  keepTokens = 15000,
  minPruneTokens = 8000,
  maxTokensCapWindowRatio = 0.1,
  modelContextWindow,
  keepRecent = TOOL_OUTPUT_PRUNE_KEEP_RECENT,
  events,
  warn,
  digestForSeq,
  planOnly = false,
  candidateItemsOverride,
}) {
  const empty = { pruned: 0, charsRemoved: 0, totalBefore: 0, totalAfter: 0 }
  if (!session || !Array.isArray(session.surface?.nodes) || typeof session.eventAt !== 'function' || typeof session.append !== 'function' || typeof session.deriveEventMessage !== 'function') {
    return { ...empty, skipped: 'session API 不可用' }
  }
  const nodes = session.surface.nodes
  let lastAssistantIndex = -1
  for (let index = 0; index < nodes.length; index += 1) {
    const event = session.eventAt(nodes[index])
    if (event?.type === 'assistant/message') lastAssistantIndex = index
  }

  const baseKeepTokens = Number.isFinite(keepTokens) && keepTokens >= 0 ? keepTokens : 15000
  const capRatio = Number.isFinite(maxTokensCapWindowRatio) && maxTokensCapWindowRatio > 0 ? maxTokensCapWindowRatio : 0.1
  const effectiveKeepTokens = modelContextWindow && modelContextWindow > 0
    ? Math.min(baseKeepTokens, Math.floor(modelContextWindow * capRatio))
    : baseKeepTokens
  const batchMinTokens = Number.isFinite(minPruneTokens) && minPruneTokens >= 0 ? minPruneTokens : 8000
  const keep = Number.isInteger(keepRecent) && keepRecent > 0 ? keepRecent : TOOL_OUTPUT_PRUNE_KEEP_RECENT

  // 错开宿主/压缩自己的裁剪区间：排除已被 compaction/prune|summary 记账过的历史 shadow 事件。
  // 历史 shadow 事件不删不改，且双方各自保留紧邻 shadowedSeqs 一致的 compaction/prune + replace 写入。
  const skipSeqs = new Set()
  const shadowLog = events !== undefined && typeof events[Symbol.iterator] === 'function'
    ? events
    : (Array.isArray(session.events) ? session.events : [])
  for (const event of shadowLog) {
    if (event?.type !== 'compaction/prune' && event?.type !== 'compaction/summary') continue
    const shadowed = event.data?.shadowedSeqs
    if (Array.isArray(shadowed)) for (const seq of shadowed) skipSeqs.add(seq)
  }

  const nameByCallId = surfaceToolNames(session, nodes)
  const candidatesNewestFirst = []
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const seq = nodes[index]
    const event = session.eventAt(seq)
    if (event?.type === 'user/message' && String(event?.data?.source?.kind ?? '').includes('compact')) break
    if (event?.type !== 'tool/result') continue
    if (skipSeqs.has(seq)) continue
    if (event.surfaceOp?.op === 'replace') continue
    const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId
    if (isPruneExemptTool(nameByCallId.get(callId))) continue
    let message
    try { message = session.deriveEventMessage(event) } catch { continue }
    if (!message || message.role !== 'tool') continue
    if (isClearedToolContent(message.content)) continue
    const chars = textCharsOfContent(message.content)
    candidatesNewestFirst.push({ seq, index, event, message, chars, tokens: estimateTokens(tokenMeter, message, chars) })
  }

  // 最新一步的工具结果无条件保留；其余从新到旧落在保护窗与条数硬上限内的保留，越界后全部进入待清理集合。
  let pruneCandidates = []
  let protectedTokens = 0
  let protectedCount = 0
  let windowOpen = true
  for (const item of candidatesNewestFirst) {
    if (item.index > lastAssistantIndex) {
      // 最新一步额外无条件保留，不占用更早输出的 keepTokens / keepRecent 保护额。
      continue
    } else if (windowOpen && protectedCount < keep && protectedTokens + item.tokens <= effectiveKeepTokens) {
      protectedTokens += item.tokens
      protectedCount += 1
    } else {
      windowOpen = false
      pruneCandidates.push(item)
    }
  }

  if (Array.isArray(candidateItemsOverride)) pruneCandidates = candidateItemsOverride
  const totalBefore = candidatesNewestFirst.reduce((sum, item) => sum + item.chars, 0)
  let totalAfter = totalBefore
  const pruneBatchTokens = pruneCandidates.reduce((sum, item) => sum + item.tokens, 0)
  if (pruneCandidates.length === 0 || pruneBatchTokens < batchMinTokens) {
    return { pruned: 0, charsRemoved: 0, totalBefore, totalAfter }
  }

  if (planOnly === true) {
    return {
      ...empty, totalBefore, totalAfter,
      pruneCandidates: pruneCandidates.map(item => ({ seq: item.seq, chars: item.chars, text: toolMessageText(item.message) })),
      _items: pruneCandidates,
    }
  }
  let pruned = 0
  let charsRemoved = 0
  // 按 surface 先后顺序执行替换。
  for (const item of [...pruneCandidates].reverse()) {
    const digest = digestForSeq instanceof Map ? digestForSeq.get(item.seq) : undefined
    const bytes = utf8Bytes(toolMessageText(item.message))
    const omission = `省略 ${bytes} 字节（原文 ${item.chars} 字符），仅在此摘要请求中省略，原输出完整保存在 〔seq:${item.seq}〕，可用 kt_recall 查看；禁止对被省略内容计数/汇总/推断`
    const placeholder = typeof digest === 'string' && digest.trim() !== ''
      ? `${CLEARED_PLACEHOLDER_PREFIX} ${omission}；AI 压缩为一句结论：${digest.trim()}]`
      : `${CLEARED_PLACEHOLDER_PREFIX} ${omission}]`
    if (item.chars <= Array.from(placeholder).length) continue
    const cleared = clearedToolContent(item.message, placeholder)
    if (cleared === null) continue
    const message = freezeMessage({ ...item.message, content: cleared.content })
    // 宿主影子价格协议要求 compaction/prune 的 shadowedSeqs 指向当前 surface 区间：
    // 必须先写 prune，再替换 tool/result（替换后原 seq 已不在当前 surface）。
    try {
      session.append('compaction/prune', {
        shadowedRange: { start: item.seq, end: item.seq },
        shadowedSeqs: [item.seq],
        shadowedTokenCount: item.tokens,
      })
    } catch (error) {
      warn?.(`kt-rewind: record prune shadow price for 〔seq:${item.seq}〕 failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      continue
    }
    try {
      session.append('tool/result', { ...item.event.data, message }, {
        surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq },
        sourceEventSeqs: [item.seq],
      })
    } catch (error) {
      warn?.(`kt-rewind: clear old tool output 〔seq:${item.seq}〕 failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      continue
    }
    const afterChars = Array.from(placeholder).length
    pruned += 1
    charsRemoved += item.chars - afterChars
    totalAfter -= item.chars - afterChars
  }
  return { pruned, charsRemoved, totalBefore, totalAfter }
}

function toolMessageText(message) {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  return message.content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

/**
 * 带一句话 AI 结论的旧工具输出清理：先按同一保护窗规则选出待清理候选，交给 condenseToolText 逐条压成一句简短结论（不截断原文），
 * 再把整条旧输出替换为“一句话结论 + 原文 seq 回查指针”的占位；单条压缩失败回退为原有清理占位（绝不编造）。
 * @param {{condenseToolText?: (input: {seq: number, text: string}) => Promise<{ok: true, text: string} | {ok: false, error: string}>}} options
 * @returns {Promise<{pruned: number, charsRemoved: number, totalBefore: number, totalAfter: number}>}
 */
export async function pruneOldToolResultsWithDigest(options = {}) {
  const { condenseToolText } = options
  if (typeof condenseToolText !== 'function') return pruneOldToolResults(options)
  const signal = options.signal
  const emptyResult = { pruned: 0, charsRemoved: 0, totalBefore: 0, totalAfter: 0 }
  if (signal?.aborted) return emptyResult
  const plan = pruneOldToolResults({ ...options, planOnly: true })
  const candidates = Array.isArray(plan.pruneCandidates) ? plan.pruneCandidates : []
  const digestForSeq = new Map()
  const maxCandidates = Number.isFinite(options.maxCandidates) && options.maxCandidates > 0 ? Math.min(24, Math.floor(options.maxCandidates)) : 8
  const totalTimeoutMs = Number.isFinite(options.totalTimeoutMs) && options.totalTimeoutMs > 0 ? Math.min(30_000, Math.floor(options.totalTimeoutMs)) : 30_000
  const deadline = Date.now() + totalTimeoutMs
  let digestCalls = 0
  let digestFailed = 0
  let usageIn = 0
  let usageOut = 0
  for (const candidate of candidates.slice(0, maxCandidates)) {
    if (signal?.aborted) break
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    if (typeof candidate.text !== 'string' || candidate.text === '') continue
    const cleanedText = cleanPromptText(candidate.text, { untrusted: true })
    let res
    try {
      digestCalls += 1
      res = await condenseToolText({ seq: candidate.seq, text: cleanedText, signal, timeoutMs: remaining })
      if (res && res.usage && typeof res.usage === 'object') {
        usageIn += Number(res.usage.inputTokens) || 0
        usageOut += Number(res.usage.outputTokens) || 0
      }
      if (signal?.aborted) break
      if (res && res.ok === true && typeof res.text === 'string' && res.text.trim() !== '') {
        const cleaned = cleanPromptText(res.text.trim(), { untrusted: true }).split('\n').map(part => part.trim()).filter(Boolean).join(' ')
        if (cleaned !== '') digestForSeq.set(candidate.seq, cleaned)
      }
    } catch { /* 单条失败回退原有占位，统一在下方统计 */ }
    if (!(res && res.ok === true)) digestFailed += 1
  }
  try {
    if (typeof options.warn === 'function' && digestCalls > 0) {
      options.warn(`kt-rewind: 工具清理一句话压缩统计 calls=${digestCalls} failed=${digestFailed} usage_in=${usageIn} usage_out=${usageOut}`)
    }
  } catch { /* 日志失败不影响清理 */ }
  if (signal?.aborted) return emptyResult
  // 应用前重新校验：候选必须仍在当前 surface、原文未变、未被清理占位替换；不一致的整条跳过，避免对已回退/已清理 seq 二次落盘。
  const session = options.session
  const currentSurface = new Set(Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [])
  let currentEvents = []
  if (typeof session?.snapshotEvents === 'function') currentEvents = session.snapshotEvents()
  else if (Array.isArray(session?.events)) currentEvents = session.events
  else if (typeof session?.eventAt === 'function' && Array.isArray(session?.surface?.nodes)) currentEvents = session.surface.nodes.map(seq => session.eventAt(seq)).filter(Boolean)
  const eventBySeq = new Map()
  for (const event of currentEvents) if (event && Number.isInteger(event.seq)) eventBySeq.set(event.seq, event)
  const candidateBySeq = new Map(candidates.map(c => [c.seq, c]))
  const validItems = (Array.isArray(plan._items) ? plan._items : []).filter((item) => {
    if (!currentSurface.has(item.seq)) return false
    const candidate = candidateBySeq.get(item.seq)
    const event = eventBySeq.get(item.seq)
    if (!candidate || !event) return false
    const currentText = toolMessageText(event.data?.message)
    if (currentText !== candidate.text) return false
    if (currentText.startsWith('[tool output cleared to save context:')) return false
    return true
  })
  if (validItems.length === 0) return emptyResult
  // 重新跑一次候选规划（同步、无 await），只保留当前仍在保护窗外/未豁免/未遮蔽的候选，防止等待期间新事件落入保护窗。
  const freshPlan = pruneOldToolResults({ ...options, planOnly: true })
  const freshSeqSet = new Set((Array.isArray(freshPlan.pruneCandidates) ? freshPlan.pruneCandidates : []).map(c => c.seq))
  const safeItems = validItems.filter(item => freshSeqSet.has(item.seq))
  if (safeItems.length === 0) return emptyResult
  return pruneOldToolResults({ ...options, digestForSeq, candidateItemsOverride: safeItems })
}
