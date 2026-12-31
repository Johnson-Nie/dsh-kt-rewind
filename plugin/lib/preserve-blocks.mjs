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

function putCandidate(entriesByText, text, seq, origin) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return null
  const key = trimmed.replace(/\s+/gu, ' ')
  const existing = entriesByText.get(key)
  if (existing) {
    if (typeof seq === 'number' && (existing.seq === null || typeof existing.seq !== 'number' || seq < existing.seq)) {
      existing.seq = seq
      existing.origin = origin
    }
    return existing
  }
  const entry = { text: trimmed, seq: typeof seq === 'number' ? seq : null, origin }
  entriesByText.set(key, entry)
  return entry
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

export function collectHardRulesBlock({ allEvents = [], surfaceEvents = [], focus = '' } = {}) {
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

  // 去重 Map 按优先顺序插入：focus → 首条真实用户消息 → 带显式「必须保留：/MUST KEEP:」行首标记的用户消息。
  const entriesByText = new Map()
  const focusText = typeof focus === 'string' ? focus.trim() : ''
  const focusEntry = focusText !== '' ? putCandidate(entriesByText, focusText, null, 'focus') : null

  const first = realUserMessages[0]
  if (first) putCandidate(entriesByText, first.text, first.seq, 'first')

  for (const item of realUserMessages.slice(1)) {
    if (hasExplicitKeepLine(item.text)) putCandidate(entriesByText, item.text, item.seq, 'rule')
  }

  // 仍挂在 surface 上的压缩交接文档里记录的上一轮 ruleSeqs → 回源 allEvents 完整原话。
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
    if (text !== '') putCandidate(entriesByText, text, sourceEvent.seq, 'rule')
  }


  // 仍挂在 surface 上的旧压缩/交接文档：先按结构承接其中的 <user-hard-rules> 原块（去重靠 entriesByText）。
  for (const event of surface) {
    if (!isRealUserEvent(event) && !isCompactSummaryEvent(event)) continue
    const docText = userTextOf(event)
    if (!isGeneratedContextText(docText)) continue
    const open = docText.indexOf('<user-hard-rules>')
    if (open < 0) continue
    const close = docText.indexOf('</user-hard-rules>', open)
    const inner = close > open ? docText.slice(open + '<user-hard-rules>'.length, close) : docText.slice(open + '<user-hard-rules>'.length)
    const lines = inner.split('\n').map(line => line.trim()).filter(Boolean).filter(line => !line.startsWith('以下为用户亲口'))
    const normalizeLine = (line) => {
      let t = String(line ?? '').trim()
      if (t !== '' && '-*+•'.includes(t[0]) && (t[1] === ' ' || t[1] === '\t')) t = t.slice(1).trimStart()
      return t.replace(/\s+/gu, ' ')
    }
    const existingLineKeys = new Set()
    for (const entry of entriesByText.values()) {
      for (const part of String(entry.text ?? '').split('\n')) {
        const keyLine = normalizeLine(part)
        if (keyLine !== '') existingLineKeys.add(keyLine)
      }
    }
    for (const line of lines) {
      let t = line
      if (t !== '' && '-*+•'.includes(t[0]) && (t[1] === ' ' || t[1] === '\t')) t = t.slice(1).trimStart()
      if (t.startsWith('【本次压缩指定保留重点】')) t = t.slice('【本次压缩指定保留重点】'.length).trim()
      if (t !== '' && !existingLineKeys.has(normalizeLine(t))) putCandidate(entriesByText, t, null, 'carried')
    }
  }
  const ruleSeqs = [...new Set([...entriesByText.values()].map(entry => entry.seq).filter(seq => typeof seq === 'number'))].sort((a, b) => a - b)
  if (entriesByText.size === 0) return { text: '', ruleSeqs }

  // 全部完整保留：不做预算省略、不裁切任何一条用户原话；输出顺序 focus 最前，其余按原始 seq 升序。
  const outputOrder = [...entriesByText.values()].sort((a, b) => {
    if (a === b) return 0
    if (a === focusEntry) return -1
    if (b === focusEntry) return 1
    return (a.seq ?? 0) - (b.seq ?? 0)
  })
  const lines = [
    '<user-hard-rules>',
    '以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：',
  ]
  for (const entry of outputOrder) {
    lines.push(entry === focusEntry ? `- 【本次压缩指定保留重点】${entry.text}` : `- ${entry.text}`)
  }
  lines.push('</user-hard-rules>')
  return { text: lines.join('\n'), ruleSeqs }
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
