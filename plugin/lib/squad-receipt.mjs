// lib/squad-receipt.mjs — 小队成员回执组装与长报告落盘（#45）。
// 最终回执（内联答案 + 落盘路径 note + 预留后缀如 team_hint）总字节 ≤4KiB：
// 内联预算 = 4096 − note 字节 − 预留字节；超限时全文（上限 1MiB）落盘到插件数据目录 `<task>[-<unique>]-<nonce>-report.md`。
// 目录/文件权限 0700/0600。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const RECEIPT_INLINE_LIMIT = 4096
export const RECEIPT_REPORT_MAX_BYTES = 1024 * 1024

/** 把 task id 安全化为文件名片段（不允许路径分隔、..、首尾点号）。 */
export function sanitizeReceiptTaskId(taskId) {
  const safe = String(taskId ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, '_')
    .replace(/\.{2,}/gu, '_')
    .replace(/^[._-]+|[._-]+$/gu, '')
    .slice(0, 80)
  return safe || 'member'
}

/** 按 UTF-8 字节上限截断，不切坏多字节字符。 */
export function sliceUtf8(text, maxBytes) {
  const raw = String(text ?? '')
  const buf = Buffer.from(raw, 'utf8')
  if (buf.length <= maxBytes) return raw
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

/**
 * 组装成员回执。
 * @returns {{text: string, inline: string, reportPath: string|null, truncated: boolean, reportTruncated: boolean, totalBytes: number}}
 */
export function receiptNonce() {
  return `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`
}

export function buildMemberReceipt({ taskId, answer, dataDir, reserveBytes = 0, unique } = {}) {
  const raw = typeof answer === 'string' ? answer : String(answer ?? '')
  const totalBytes = Buffer.byteLength(raw, 'utf8')
  const reserve = Number.isFinite(reserveBytes) && reserveBytes > 0 ? Math.ceil(reserveBytes) : 0
  const inlineBudget = Math.max(0, RECEIPT_INLINE_LIMIT - reserve)
  if (totalBytes <= inlineBudget) {
    return { text: raw, inline: raw, reportPath: null, truncated: false, reportTruncated: false, totalBytes }
  }
  const reportTruncated = totalBytes > RECEIPT_REPORT_MAX_BYTES
  let reportPath = null
  if (typeof dataDir === 'string' && dataDir) {
    const tag = unique === undefined || unique === null || unique === '' ? '' : `-${sanitizeReceiptTaskId(unique)}`
    reportPath = path.join(path.resolve(dataDir), `${sanitizeReceiptTaskId(taskId)}${tag}-${receiptNonce()}-report.md`)
    fs.mkdirSync(path.dirname(reportPath), { recursive: true, mode: 0o700 })
    try { fs.chmodSync(path.dirname(reportPath), 0o700) } catch { /* Windows 忽略 */ }
    const body = sliceUtf8(raw, RECEIPT_REPORT_MAX_BYTES)
    fs.writeFileSync(reportPath, body, { encoding: 'utf8', mode: 0o600 })
    try { fs.chmodSync(reportPath, 0o600) } catch { /* Windows 忽略 */ }
  }
  const note = `\n\n[squad-receipt] 回执超过 4KiB 总长上限（成员回答共 ${totalBytes} 字节），正文仅内联前段；全文已落盘：${reportPath ?? '（未提供数据目录）'}${reportTruncated ? '（报告超过 1MiB 上限，已截断为前 1MiB）' : ''}`
  // 内联预算 = 4096 − note 字节 − 预留字节（如 team_hint 及其分隔符）；note 保持完整，不切坏 UTF-8。
  const noteBytes = Buffer.byteLength(note, 'utf8')
  const inline = sliceUtf8(raw, Math.max(0, RECEIPT_INLINE_LIMIT - noteBytes - reserve))
  return { text: inline + note, inline, reportPath, truncated: true, reportTruncated, totalBytes }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

/** 读成员会话末条 assistant 文本。 */
export function lastAssistantText(agent) {
  let events = []
  try {
    const session = agent?.session
    if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents()
    else if (Array.isArray(session?.events)) events = session.events
  } catch { events = [] }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'assistant/message') {
      // 真实会话事件文本在 data.message.content；保留旧 data.content 夹具兼容。
      const data = event?.data
      const text = textOfContent(data?.message?.content ?? data?.content)
      if (text.trim()) return text
    }
  }
  return ''
}

/** 成员答案来源：派单工具结果文本，或 activation 后按成员名读会话末条 assistant 文本。 */
export function extractMemberAnswer(result, { ctx } = {}) {
  if (!result || result.isError) return ''
  const value = result.value
  if (value && typeof value === 'object' && value.kind === 'activation') {
    const name = value.name
    if (typeof name === 'string' && name) {
      try {
        const agents = ctx?.get?.('agents')
        const list = typeof agents?.list === 'function' ? agents.list() : []
        const member = list.find((a) => a?.name === name || a?.session?.header?.name === name || a?.id === name)
        return lastAssistantText(member)
      } catch { return '' }
    }
    return ''
  }
  if (typeof value === 'string' && value.trim()) return value
  if (value && typeof value === 'object') {
    for (const key of ['text', 'output', 'summary', 'finalMessage', 'message']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key]
    }
  }
  return textOfContent(result.content)
}

/** 推断回执报告文件名用的 task id：显式参数 → 结果字段 → prompt 里的 task-xxx → member。 */
export function inferReceiptTaskId(exec, result) {
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  for (const cand of [args.task_id, args.taskId, result?.value?.taskId, result?.value?.task_id]) {
    if (typeof cand === 'string' && cand.trim()) return cand.trim()
  }
  const hay = [args.prompt, args.description, args.name, result?.value?.name].filter((x) => typeof x === 'string').join(' ')
  const match = hay.match(/\btask-[A-Za-z0-9_-]+/u)
  return match ? match[0] : 'member'
}

const PRIMARY_TEXT_KEYS = new Set(['content', 'text', 'result', 'value', 'output', 'summary', 'finalMessage', 'answer'])

/** 收集 value 结构里的文本槽位（字符串字段/text 块/content 数组项），带主次优先级。 */
function collectTextSlots(root) {
  const primary = []
  const meta = []
  const visit = (node, path) => {
    const key = path[path.length - 1]
    if (typeof node === 'string') {
      if (PRIMARY_TEXT_KEYS.has(key)) primary.push({ path, len: Buffer.byteLength(node, 'utf8') })
      else if (key === 'message') meta.push({ path, len: Buffer.byteLength(node, 'utf8') })
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item, i) => {
        if (typeof item === 'string' && PRIMARY_TEXT_KEYS.has(key)) primary.push({ path: [...path, i], len: Buffer.byteLength(item, 'utf8') })
        else visit(item, [...path, i])
      })
      return
    }
    if (!node || typeof node !== 'object') return
    if (node.type === 'text' && typeof node.text === 'string') {
      primary.push({ path: [...path, 'text'], len: Buffer.byteLength(node.text, 'utf8') })
      return
    }
    for (const k of Object.keys(node)) visit(node[k], [...path, k])
  }
  visit(root, [])
  return primary.length > 0 ? primary : meta
}

/** 改写 value-only 决策的 value（字符串或对象文本字段），其它字段原样保留。 */
function rewriteValueText(value, text) {
  if (typeof value === 'string') return text
  const slots = collectTextSlots(value)
  if (slots.length === 0) return value
  const maxLen = Math.max(...slots.map((s) => s.len))
  const targets = slots.filter((s) => s.len === maxLen || s.len > RECEIPT_INLINE_LIMIT)
  const clone = structuredClone(value)
  for (const { path } of targets) {
    let node = clone
    for (let i = 0; i < path.length - 1; i += 1) node = node[path[i]]
    node[path[path.length - 1]] = text
  }
  return clone
}

/** 用回执文本替换派单结果里的文本块（保留非文本块）。 */
export function rewriteResultText(decision, result, text) {
  if (decision.kind !== 'accept') return decision
  if (decision.value !== undefined && decision.content === undefined) {
    return { ...decision, value: rewriteValueText(decision.value, text) }
  }
  const base = Array.isArray(decision.content) ? decision.content : (Array.isArray(result?.content) ? result.content : [])
  const content = []
  let placed = false
  for (const block of base) {
    if (block && typeof block === 'object' && block.type === 'text') {
      if (!placed) { content.push({ ...block, text }); placed = true }
    } else {
      content.push(block && typeof block === 'object' ? { ...block } : block)
    }
  }
  if (!placed) content.push({ type: 'text', text })
  return {
    kind: 'accept',
    content,
    ...(decision.additionalContexts ? { additionalContexts: decision.additionalContexts } : {}),
  }
}
