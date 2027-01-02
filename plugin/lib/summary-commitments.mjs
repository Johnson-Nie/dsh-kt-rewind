// lib/summary-commitments.mjs — #35 Commitments 段机械过滤：只保留能被对应说话人原文逐字支撑的引文承诺。

import { isSummaryEvent } from './compaction.mjs'
import { MARKER_SOURCE_KIND } from './constants.mjs'
import { messageContentOf, visibleTextFromContent } from './trajectory.mjs'

const HEADING_LINE = /^(#{1,6})\s+(.*)$/u
const COMMITMENTS_TITLE = /commitment|承诺|约定/iu
// #50 引文允许内含英文双引号：外层 ASCII 双引号或中文引号，贪婪匹配到行尾最后一个闭合 `")`/`”)`，不跨行。
// 捕获组 2 = ASCII 外层引号内容（含转义 `\"` 或未转义内嵌 `"`）；捕获组 3 = 中文外层引号内容。
const CLAIM = /\((user|assistant promised)\s*:\s*(?:"([^\n]*)"|“([^\n]*)”)\)\s*$/iu
// #35 整行匹配：只把「- none / - 无 / - 暂无 / - n/a」（允许空白、大小写与句末标点）当作空段占位，避免误删「- 无法…」等真实承诺。
const NONE_LINE = /^\s*[-*]?\s*(?:none|无|暂无|n\/a)\s*[。.]?\s*$/iu

function isCommitmentsHeading(line) {
  const match = HEADING_LINE.exec(String(line ?? '').trim())
  return match !== null && match[1].length <= 3 && COMMITMENTS_TITLE.test(match[2])
}

/** 解析 Commitments 段：标题兼容中英变体（commitment / 承诺 / 约定）；认不出返回 { found:false }。 */
export function parseCommitments(markdown) {
  const lines = String(markdown ?? '').split('\n')
  const headingIndex = lines.findIndex(isCommitmentsHeading)
  if (headingIndex === -1) return { found: false }
  const level = HEADING_LINE.exec(lines[headingIndex].trim())[1].length
  let endIndex = lines.length
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const next = HEADING_LINE.exec(lines[index].trim())
    if (next !== null && next[1].length <= level) { endIndex = index; break }
  }
  const items = []
  for (let index = headingIndex + 1; index < endIndex; index += 1) {
    if (lines[index].trim() !== '') items.push({ index, text: lines[index] })
  }
  return { found: true, headingIndex, endIndex, items }
}

function normalize(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/gu, ' ').trim()
}

/** 来源池：真实用户/助手消息原文；排除旧摘要事件（isSummaryEvent）、压缩标记与插件注入消息。 */
function collectSources(events) {
  const user = []
  const assistant = []
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || isSummaryEvent(event)) continue
    const kind = event.data?.source?.kind
    if (kind === MARKER_SOURCE_KIND) continue
    if (event.type === 'user/message') {
      if (kind !== undefined && kind !== 'user') continue
      const text = visibleTextFromContent(messageContentOf(event)).trim()
      if (text !== '') user.push(text)
    } else if (event.type === 'assistant/message') {
      const text = visibleTextFromContent(messageContentOf(event)).trim()
      if (text !== '') assistant.push(text)
    }
  }
  // #50 逐条消息单独归一化保存，校验时逐条 includes，不跨消息边界拼接。
  return { user: user.map(normalize), assistant: assistant.map(normalize) }
}

function verifiedItem(line, sources) {
  const match = CLAIM.exec(String(line).trim())
  if (match === null) return false
  const quote = normalize(match[2] !== undefined ? match[2].replace(/\\"/gu, '"') : match[3])
  if (Array.from(quote).length < 2) return false
  const speaker = match[1].toLowerCase() === 'user' ? 'user' : 'assistant'
  return sources[speaker].some(text => text.includes(quote))
}

/** 只过滤 Commitments 段：小写+空白归一化后引文须为对应说话人原文子串（≥2 rune），否则整条删除；删空写 `- none`。 */
export function filterCommitments(markdown, events) {
  const raw = String(markdown ?? '')
  const parsed = parseCommitments(raw)
  if (!parsed.found) return raw
  const sources = collectSources(events)
  const lines = raw.split('\n')
  const kept = []
  let noneLine = null
  for (const item of parsed.items) {
    const trimmed = item.text.trim()
    if (NONE_LINE.test(trimmed)) { if (noneLine === null) noneLine = trimmed; continue }
    if (verifiedItem(trimmed, sources)) kept.push(trimmed)
  }
  const body = kept.length > 0 ? kept : [noneLine ?? '- none']
  const rebuilt = [...lines.slice(0, parsed.headingIndex + 1), ...body]
  if (parsed.endIndex < lines.length) rebuilt.push('')
  return [...rebuilt, ...lines.slice(parsed.endIndex)].join('\n')
}
