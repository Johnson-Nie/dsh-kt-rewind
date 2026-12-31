// lib/preserve-blocks.mjs — 用户硬规则原话区块 + 代码机械实时清单（纯函数，零宿主副作用、零文件写入、零 LLM 调用）。
import { hasExplicitKeepLine, isGeneratedContextText } from './generated-docs.mjs'
export { hasExplicitKeepLine, isGeneratedContextText }

function isRealUserEvent(event) {
  return event?.type === 'user/message' && event?.data?.source?.kind === 'user'
}

function userTextOf(event) {
  const content = event?.data?.content ?? event?.data?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

function isCompactSummaryEvent(event) {
  if (event?.type !== 'user/message') return false
  const kind = String(event?.data?.source?.kind ?? '')
  return kind === 'compact-checkpoint' || kind.includes('compact')
}

function textFromBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block && block.type === 'tool-call') parts.push(JSON.stringify(block.arguments ?? block.args ?? {}))
    else if (block && block.type === 'tool-result') parts.push(textFromBlocks(block.content ?? block.text ?? ''))
  }
  return parts.join('\n')
}

export const KT_META_COMMENT_PREFIX = '<!-- kt-rewind-meta:'
const META_COMMENT_RE = /<!-- kt-rewind-meta:(\{[\s\S]*?\})\s*-->/g
const META_COMMENT_TAIL_RE = /\s*<!-- kt-rewind-meta:\{[\s\S]*?\}\s*-->\s*$/u

/** 在交接摘要末尾渲染统一元数据 HTML 注释。 */
export function renderMetaComment(meta) {
  return '\n\n' + KT_META_COMMENT_PREFIX + JSON.stringify(meta) + ' -->'
}

/** 解析文本中最后一个元数据注释；不存在或 JSON 损坏返回 null。 */
export function parseMetaFromText(text) {
  if (typeof text !== 'string' || text === '') return null
  let last = null
  for (const match of text.matchAll(META_COMMENT_RE)) last = match
  if (last === null) return null
  try {
    const parsed = JSON.parse(last[1])
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 去掉文本末尾的元数据注释（保留正文用于展示/合并）。 */
export function stripMetaComment(text) {
  return typeof text === 'string' ? text.replace(META_COMMENT_TAIL_RE, '') : ''
}

export const HARD_RULES_OPEN = '<user-hard-rules>'
export const HARD_RULES_CLOSE = '</user-hard-rules>'
export const HARD_RULES_HEADER = '以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：'
export const HARD_RULES_FOCUS_PREFIX = '【本次压缩指定保留重点】'
export const HARD_RULES_ENTRY_END = '<!-- /kt-hard-rule -->'
const HARD_RULES_BLOCK_RE = /<user-hard-rules>([\s\S]*?)<\/user-hard-rules>/gu
const LIST_MARKER_RE = /^\s*(?:[-*+•]|\d+[.)])\s+/u
const HARD_RULES_TRAILING_RE = /<user-hard-rules>[\s\S]*?(?:<\/user-hard-rules>|$)/gu

/** 去掉行首一层列表符（用于规范化展示与解析）。 */
function stripOneListMarker(line) {
  return String(line ?? '').replace(LIST_MARKER_RE, '').trimStart()
}

/** 去掉行首全部列表符（用于结构化去重键；不改变条目内容行完整性）。 */
function stripAllListMarkers(line) {
  let current = String(line ?? '').trimStart()
  while (LIST_MARKER_RE.test(current)) current = current.replace(LIST_MARKER_RE, '').trimStart()
  return current.trim()
}

/**
 * 规范化规则展示文本：统一换行、去外层空行、首行剥掉列表符（渲染出口统一补一个 "- "），
 * 续行原样保留（不把多行规则拆成多条，也不改写续行里的列表内容）。
 */
export function normalizeHardRuleText(text) {
  let lines = String(text ?? '').replace(/\r\n?/gu, '\n').split('\n').map(line => line.replace(/[ \t]+$/u, ''))
  while (lines.length > 0 && lines[0].trim() === '') lines.shift()
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  if (lines.length === 0) return ''
  lines[0] = stripAllListMarkers(lines[0])
  return lines.join('\n').trim()
}

/** 结构化去重键：逐行去列表符、折叠空白；保留多行条目整体（不按单行拆条）。 */
export function hardRuleIdentityKey(text) {
  const canonical = normalizeHardRuleText(text)
  if (canonical === '') return ''
  const lines = canonical.split('\n').map(line => stripAllListMarkers(line).replace(/\s+/gu, ' ').trim()).filter(line => line !== '')
  if (lines.length > 0 && lines[0].startsWith(HARD_RULES_FOCUS_PREFIX)) {
    lines[0] = lines[0].slice(HARD_RULES_FOCUS_PREFIX.length).trim()
  }
  return lines.join('\n')
}

function isHardRulesHeaderLine(line) {
  return String(line ?? '').trim().startsWith('以下为用户亲口提出')
}

function canonicalEntryFromChunk(lines, { focusPrefix = true } = {}) {
  if (!Array.isArray(lines) || lines.length === 0) return null
  const cleaned = [...lines]
  while (cleaned.length > 0 && cleaned[0].trim() === '') cleaned.shift()
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].trim() === '') cleaned.pop()
  if (cleaned.length === 0) return null
  let first = stripOneListMarker(cleaned[0])
  let isFocus = false
  if (focusPrefix && first.startsWith(HARD_RULES_FOCUS_PREFIX)) {
    isFocus = true
    first = first.slice(HARD_RULES_FOCUS_PREFIX.length).trimStart()
  }
  const text = normalizeHardRuleText([first, ...cleaned.slice(1)].join('\n'))
  if (text === '') return null
  return { text, isFocus }
}

/**
 * 解析 `<user-hard-rules>` 块正文为结构化条目（sentinel 规范块精确分组；旧块走历史原话目录对齐 + 列表符兜底）。
 * @param {string} inner - 开闭标签之间的正文。
 * @param {{ catalog?: Array<{seq:number,text:string,keyLines:string[]}> }} [options]
 * @returns {Array<{text:string,isFocus:boolean,seq:number|null}>}
 */
export function parseHardRulesInner(inner, { catalog = [] } = {}) {
  const rawLines = String(inner ?? '').replace(/\r\n?/gu, '\n').split('\n')
  const hasSentinel = rawLines.some(line => line.trim() === HARD_RULES_ENTRY_END)
  const entries = []
  if (hasSentinel) {
    let bucket = []
    const flush = () => {
      if (bucket.length === 0) return
      const parsed = canonicalEntryFromChunk(bucket)
      if (parsed) entries.push({ ...parsed, seq: null })
      bucket = []
    }
    for (const line of rawLines) {
      if (line.trim() === HARD_RULES_ENTRY_END) { flush(); continue }
      if (bucket.length === 0 && (line.trim() === '' || isHardRulesHeaderLine(line))) continue
      bucket.push(line)
    }
    flush()
    return entries
  }

  // 旧格式没有条目分隔标记：把历史里真实用户原话作为“完整多行”目录，优先整段对齐，避免续行被升级成独立条目。
  const lines = rawLines.map(line => line.trim()).filter(Boolean).filter(line => !isHardRulesHeaderLine(line))
  const lineKeys = lines.map(line => hardRuleIdentityKey(line).replace(/\n/gu, ' '))
  const candidates = (Array.isArray(catalog) ? catalog : [])
    .filter(item => item && typeof item.text === 'string' && Array.isArray(item.keyLines) && item.keyLines.length > 0)
  const matchCatalogAt = (index) => {
    let best = null
    for (const item of candidates) {
      const length = item.keyLines.length
      if (index + length > lines.length) continue
      let matched = true
      for (let offset = 0; offset < length; offset += 1) {
        if (lineKeys[index + offset] !== item.keyLines[offset]) { matched = false; break }
      }
      if (!matched) continue
      if (best === null || length > best.keyLines.length) best = item
    }
    return best
  }
  let pending = []
  const flushPending = () => {
    if (pending.length === 0) return
    const parsed = canonicalEntryFromChunk(pending, { focusPrefix: true })
    if (parsed) entries.push({ ...parsed, seq: null })
    pending = []
  }
  for (let index = 0; index < lines.length; index += 1) {
    const matched = matchCatalogAt(index)
    if (matched !== null) {
      flushPending()
      const text = normalizeHardRuleText(matched.text)
      if (text !== '') entries.push({ text, isFocus: false, seq: typeof matched.seq === 'number' ? matched.seq : null })
      index += matched.keyLines.length - 1
      continue
    }
    const line = lines[index]
    if (LIST_MARKER_RE.test(line)) {
      flushPending()
      pending = [line]
    } else if (pending.length > 0) {
      pending.push(line)
    } else {
      pending = [line]
    }
  }
  flushPending()
  return entries
}

/** 从文本中解析全部硬规则块（开闭块；容忍旧摘要里被截断的未闭块）。 */
export function parseHardRulesBlocks(text, options = {}) {
  if (typeof text !== 'string' || !text.includes(HARD_RULES_OPEN)) return []
  const blocks = []
  HARD_RULES_BLOCK_RE.lastIndex = 0
  let match
  while ((match = HARD_RULES_BLOCK_RE.exec(text)) !== null) {
    const inner = match[1]
    blocks.push({ inner, entries: parseHardRulesInner(inner, options) })
  }
  if (blocks.length === 0) {
    const open = text.indexOf(HARD_RULES_OPEN)
    if (open >= 0) {
      const inner = text.slice(open + HARD_RULES_OPEN.length)
      blocks.push({ inner, entries: parseHardRulesInner(inner, options) })
    }
  }
  return blocks
}

/** 去掉文本中的硬规则原话块（更新压缩时防止旧保留区渗进上一轮摘要）。 */
export function stripHardRulesBlocks(text) {
  if (typeof text !== 'string' || text === '') return ''
  return text.replace(HARD_RULES_TRAILING_RE, '').replace(/\n{3,}/gu, '\n\n').trim()
}

function putRuleCandidate(entriesByKey, text, seq, origin, { isFocus = false } = {}) {
  const canonical = normalizeHardRuleText(text)
  if (canonical === '') return null
  const key = hardRuleIdentityKey(canonical)
  if (key === '') return null
  const existing = entriesByKey.get(key)
  const numericSeq = typeof seq === 'number' && Number.isFinite(seq) ? seq : null
  if (existing) {
    if (isFocus) existing.isFocus = true
    if (numericSeq !== null && (existing.seq === null || numericSeq < existing.seq)) {
      existing.seq = numericSeq
      existing.origin = origin
    }
    return existing
  }
  const entry = { key, text: canonical, seq: numericSeq, origin, isFocus: isFocus === true }
  entriesByKey.set(key, entry)
  return entry
}

function buildRuleCatalog(allEvents, surfaceEvents) {
  const catalog = []
  const seen = new Set()
  const addEvent = (event) => {
    if (!isRealUserEvent(event)) return
    const text = userTextOf(event).trim()
    if (text === '' || isGeneratedContextText(text)) return
    const canonical = normalizeHardRuleText(text)
    const keyLines = hardRuleIdentityKey(canonical).split('\n').filter(Boolean)
    if (canonical === '' || keyLines.length === 0) return
    const identity = keyLines.join('\n')
    if (seen.has(identity)) return
    seen.add(identity)
    catalog.push({ seq: event.seq, text: canonical, keyLines })
  }
  for (const event of Array.isArray(allEvents) ? allEvents : []) addEvent(event)
  for (const event of Array.isArray(surfaceEvents) ? surfaceEvents : []) addEvent(event)
  return catalog
}

/**
 * 结构化提取硬规则条目（唯一提取-去重出口）。
 * 口径不变：focus → 首条真实用户消息 → 带显式「必须保留：/MUST KEEP:」行首标记的用户消息 → 旧摘要 ruleSeqs 回源 → 旧文档块承接；
 * 系统注入、工具输出、模型文本不纳入。
 * @returns {{ entries: Array<{key:string,text:string,seq:number|null,origin:string,isFocus:boolean}>, ruleSeqs: number[] }}
 */
export function collectHardRulesModel({ allEvents = [], surfaceEvents = [], focus = '' } = {}) {
  const eventBySeq = new Map()
  for (const event of Array.isArray(allEvents) ? allEvents : []) {
    if (event && typeof event.seq === 'number') eventBySeq.set(event.seq, event)
  }
  const surface = Array.isArray(surfaceEvents) ? surfaceEvents : []
  const realUserMessages = []
  for (const event of surface) {
    if (!isRealUserEvent(event)) continue
    const text = userTextOf(event).trim()
    if (text === '' || isGeneratedContextText(text)) continue
    realUserMessages.push({ seq: event.seq, text })
  }

  const entriesByKey = new Map()
  const focusText = typeof focus === 'string' ? focus.trim() : ''
  const focusEntry = focusText !== '' ? putRuleCandidate(entriesByKey, focusText, null, 'focus', { isFocus: true }) : null

  const first = realUserMessages[0]
  if (first) putRuleCandidate(entriesByKey, first.text, first.seq, 'first')

  for (const item of realUserMessages.slice(1)) {
    if (hasExplicitKeepLine(item.text)) putRuleCandidate(entriesByKey, item.text, item.seq, 'rule')
  }

  // 仍挂在 surface 上的压缩/交接文档 meta.ruleSeqs → 回源 allEvents 完整原话（多行整条恢复，不按行猜）。
  const prevRuleSeqs = new Set()
  for (const event of surface) {
    if (!isCompactSummaryEvent(event)) continue
    const meta = parseMetaFromText(userTextOf(event))
    if (Array.isArray(meta?.ruleSeqs)) {
      for (const seq of meta.ruleSeqs) if (typeof seq === 'number') prevRuleSeqs.add(seq)
    }
  }
  for (const seq of [...prevRuleSeqs].sort((a, b) => a - b)) {
    const sourceEvent = eventBySeq.get(seq)
    if (!isRealUserEvent(sourceEvent)) continue
    const text = userTextOf(sourceEvent).trim()
    if (text !== '') putRuleCandidate(entriesByKey, text, sourceEvent.seq, 'rule')
  }

  // 仍挂在 surface 上的旧压缩/交接文档：结构化承接其中全部 <user-hard-rules> 块。
  const catalog = buildRuleCatalog(allEvents, surface)
  for (const event of surface) {
    if (event?.type !== 'user/message') continue
    const docText = userTextOf(event)
    if (!docText.includes(HARD_RULES_OPEN) || !isGeneratedContextText(docText)) continue
    for (const block of parseHardRulesBlocks(docText, { catalog })) {
      for (const parsed of block.entries) {
        const seq = typeof parsed.seq === 'number' ? parsed.seq : null
        putRuleCandidate(entriesByKey, parsed.text, seq, seq === null ? 'carried' : 'rule', { isFocus: parsed.isFocus })
      }
    }
  }

  const entries = [...entriesByKey.values()]
  const ruleSeqs = [...new Set(entries.map(entry => entry.seq).filter(seq => typeof seq === 'number'))].sort((a, b) => a - b)
  return { entries, ruleSeqs, focusEntry }
}

/**
 * 唯一渲染出口：按结构化条目渲染 `<user-hard-rules>` 块（每条一个 sentinel 结束标记，允许条目内含多行原话）。
 * @param {Array<{text:string,isFocus?:boolean,seq?:number|null}>} entries
 */
export function renderHardRulesBlock(entries) {
  const list = Array.isArray(entries) ? entries.filter(entry => entry && normalizeHardRuleText(entry.text) !== '') : []
  if (list.length === 0) return ''
  // 输出顺序 focus 最前，其余按原始 seq 升序；完全保留不做预算裁切。
  const focusEntry = list.find(entry => entry.isFocus === true) ?? null
  const outputOrder = [...list].sort((a, b) => {
    if (a === b) return 0
    if (a === focusEntry) return -1
    if (b === focusEntry) return 1
    return (a.seq ?? 0) - (b.seq ?? 0)
  })
  const lines = [HARD_RULES_OPEN, HARD_RULES_HEADER]
  for (const entry of outputOrder) {
    const text = normalizeHardRuleText(entry.text)
    lines.push(entry === focusEntry ? `- ${HARD_RULES_FOCUS_PREFIX}${text}` : `- ${text}`)
    lines.push(HARD_RULES_ENTRY_END)
  }
  lines.push(HARD_RULES_CLOSE)
  return lines.join('\n')
}

export function collectHardRulesBlock({ allEvents = [], surfaceEvents = [], focus = '' } = {}) {
  const { entries, ruleSeqs } = collectHardRulesModel({ allEvents, surfaceEvents, focus })
  return { text: renderHardRulesBlock(entries), ruleSeqs }
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function extractTaskIdFromResult(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      const candidate = parsed.task_id ?? parsed.taskId ?? parsed.task?.task_id ?? parsed.task?.taskId ?? parsed.id
      if (typeof candidate === 'string' && candidate !== '') return candidate
      if (typeof candidate === 'number') return String(candidate)
    }
  } catch { /* 非 JSON 文本走正则提取 */ }
  for (const pattern of [
    /"(?:task_id|taskId)"\s*:\s*"([^"]+)"/u,
    /\b(?:task_id|taskId)\s*[:=]\s*["']?([^\s,"'}]+)/u,
    /"id"\s*:\s*"([^"]+)"/u,
  ]) {
    const match = pattern.exec(text)
    if (match && match[1]) return match[1]
  }
  return null
}

function collectSurfaceCallsAndResults(surface) {
  const calls = []
  const seenCallIds = new Set()
  const resultsByCallId = new Map()
  for (const event of surface) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block?.type !== 'tool-call') continue
        const callId = block.id
        if (callId !== undefined && callId !== null) {
          if (seenCallIds.has(callId)) continue
          seenCallIds.add(callId)
        }
        calls.push({ callId, name: block.name, args: parseToolArgs(block.arguments), seq: event.seq })
      }
    } else if (event.type === 'tool/call') {
      const callId = event.data?.callId ?? event.data?.id
      if (callId !== undefined && callId !== null) {
        if (seenCallIds.has(callId)) continue
        seenCallIds.add(callId)
      }
      calls.push({ callId, name: event.data?.name, args: parseToolArgs(event.data?.arguments), seq: event.seq })
    } else if (event.type === 'tool/result') {
      const message = event.data?.message
      const callId = message?.toolCallId ?? message?.source?.callId
      if (callId !== undefined && callId !== null) {
        resultsByCallId.set(callId, {
          isError: message?.isError === true,
          text: typeof message?.content === 'string' ? message.content : textFromBlocks(message?.content),
        })
      }
    }
  }
  return { calls, resultsByCallId }
}

function renderFileTag(tag, files, max) {
  if (files.length === 0) return ''
  const lines = [`<${tag}>`, ...files.slice(0, max)]
  if (files.length > max) lines.push(`共 ${files.length} 个，仅列前 ${max}`)
  lines.push(`</${tag}>`)
  return lines.join('\n')
}

/**
 * 代码机械汇总读改文件清单与进行中团队任务/子代理列表（不依赖 LLM 摘要表述）。
 */
export function collectMechanicalBlocks({ surfaceEvents = [], prevMechanical, maxItems = 200 } = {}) {
  const max = Number.isInteger(maxItems) && maxItems >= 0 ? maxItems : 200
  const surface = Array.isArray(surfaceEvents) ? surfaceEvents : []
  const { calls, resultsByCallId } = collectSurfaceCallsAndResults(surface)

  const readSet = new Set()
  const modifiedSet = new Set()
  const addPaths = (targetSet, value) => {
    if (!Array.isArray(value)) return
    for (const item of value) if (typeof item === 'string' && item.trim() !== '') targetSet.add(item)
  }
  addPaths(readSet, prevMechanical?.readFiles)
  addPaths(modifiedSet, prevMechanical?.modifiedFiles)
  for (const event of surface) {
    if (!isCompactSummaryEvent(event)) continue
    const meta = parseMetaFromText(userTextOf(event))
    if (meta) {
      addPaths(readSet, meta.readFiles)
      addPaths(modifiedSet, meta.modifiedFiles)
    }
  }

  for (const call of calls) {
    const name = typeof call.name === 'string' ? call.name : ''
    const args = call.args
    const path = [args.path, args.file_path, args.filePath].find(p => typeof p === 'string' && p.trim() !== '')
    if (name === 'str_replace_editor') {
      if (!path) continue
      if (args.command === 'view') readSet.add(path)
      else if (args.command === 'create' || args.command === 'str_replace' || args.command === 'insert') modifiedSet.add(path)
      continue
    }
    if (!path) continue
    if (name === 'read') readSet.add(path)
    else if (name === 'write' || name === 'edit' || name === 'apply_patch') modifiedSet.add(path)
  }
  const modifiedFiles = [...modifiedSet].sort()
  const readFiles = [...readSet].filter(file => !modifiedSet.has(file)).sort()

  const filesText = [
    renderFileTag('read-files', readFiles, max),
    renderFileTag('modified-files', modifiedFiles, max),
  ].filter(Boolean).join('\n\n')

  // 团队任务状态流转 + 子代理启动记录。
  const tasks = new Map()
  const taskKeyByCallId = new Map()
  const activeSubs = []
  for (const call of calls) {
    const { name, args } = call
    const callKey = call.callId !== undefined && call.callId !== null ? String(call.callId) : `seq:${call.seq}`
    const result = call.callId !== undefined && call.callId !== null ? resultsByCallId.get(call.callId) : undefined
    if (name === 'team_task_create') {
      if (result?.isError) continue
      const id = String(extractTaskIdFromResult(result?.text) ?? callKey)
      taskKeyByCallId.set(callKey, id)
      const existing = tasks.get(id)
      const subject = typeof args.subject === 'string' && args.subject !== '' ? args.subject : (existing?.subject ?? '')
      tasks.set(id, { id, subject, owner: existing?.owner, status: 'pending' })
      continue
    }
    if (name === 'team_task_update') {
      const rawTaskId = args.task_id ?? args.taskId
      if (rawTaskId === undefined || rawTaskId === null) continue
      const rawKey = String(rawTaskId)
      const key = taskKeyByCallId.get(rawKey) ?? rawKey
      let entry = tasks.get(key)
      if (!entry) {
        entry = { id: key, subject: '', owner: undefined, status: 'pending' }
        tasks.set(key, entry)
      }
      if (args.action === 'complete' || args.action === 'delete') entry.status = 'completed'
      else if (args.action === 'reopen') entry.status = 'pending'
      else if (args.action === 'claim' || args.action === 'reassign') {
        if (typeof args.owner === 'string') entry.owner = args.owner === '' ? undefined : args.owner
      }
      if (typeof args.subject === 'string' && args.subject !== '') entry.subject = args.subject
      continue
    }
    if (name === 'subagent' || name === 'subagent_fork') {
      if (result?.isError || /失败|取消|cancelled|canceled/iu.test(result?.text ?? '')) continue
      const label = (typeof args.name === 'string' && args.name.trim() !== '' && args.name.trim())
        || (typeof args.description === 'string' && args.description.trim() !== '' && args.description.trim())
        || callKey
      activeSubs.push(label)
    }
  }

  const taskLines = []
  for (const task of tasks.values()) {
    if (task.status === 'completed') continue
    const ownerPart = task.owner ? `（负责人：${task.owner}）` : ''
    taskLines.push(`- 任务 ${task.id}：${task.subject !== '' ? task.subject : task.id}${ownerPart}`)
  }
  if (activeSubs.length > 0) {
    for (const label of activeSubs.slice(-20)) taskLines.push(`- 子代理：${label}（最近启动的子代理，详见协作记录）`)
    taskLines.push(`子代理共 ${activeSubs.length} 个${activeSubs.length > 20 ? '，以上仅列最近 20 个' : ''}。`)
  }

  const activeTasksText = taskLines.length === 0 ? '' : [
    '<active-tasks>',
    '以下实时任务与协作列表由插件根据最新工具记录生成，与摘要正文不一致时以此列表为准：',
    ...taskLines,
    '</active-tasks>',
  ].join('\n')

  const text = [filesText, activeTasksText].filter(Boolean).join('\n\n')
  return { readFiles, modifiedFiles, activeTasksText, filesText, text }
}
