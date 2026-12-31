// lib/handoff.mjs — 对话交接纯函数（零 DSH 依赖、零 Node 依赖）。
//
// 职责：
// - 从会话事件里提取「真实对话记录」（只取 source.kind==='user' 的用户消息与
//   助手文本；跳过宿主注入、插件标记、忽略记录与工具流水）。
// - 生成 /handoff 规范的摘要提示词；模型不可用时生成最近对话节选（降级）。
// - 脱敏、按 UTF-8 字节上限截断、拼装新会话首条消息与默认标题。
import { cleanPromptText, projectTrajectory, redactSecrets, renderDialogueView, renderFallbackExcerpt, sanitizeUntrustedText, SUMMARY_SPEC_TEXT } from './trajectory.mjs'

export { redactSecrets, sanitizeUntrustedText }

/** 交接摘要输入上限（字符，按码点）。 */
export const HANDOFF_MAX_INPUT_CHARS = 60_000
/** 单条消息进入摘要输入的字符上限。 */
export const HANDOFF_MAX_MESSAGE_CHARS = 2_000
/** 首条交接消息内的默认摘要上限（字节）。 */
export const HANDOFF_DEFAULT_MAX_BYTES = 16 * 1024
/** 交接标题上限（字符）。 */
export const HANDOFF_MAX_TITLE_CHARS = 120

/**
 * 取文本尾部（最近的部分）至多 maxChars 个码点。
 * @param {unknown} text - 文本。
 * @param {number} maxChars - 最大码点数。
 * @returns {string} 尾部。
 */

/**
 * 截断提示后缀：写明上限字节数，给出可追溯的来源会话 ID（调用方有则写，没有就退化为不含 ID 的版本）。
 * @param {number} maxBytes - 实际生效的字节上限。
 * @param {unknown} sourceSessionId - 来源会话 ID（可空）。
 * @returns {string} 提示后缀（以两个换行开头）。
 */
function truncationMarker(maxBytes, sourceSessionId) {
  const id = typeof sourceSessionId === 'string' ? sourceSessionId.trim() : ''
  if (id !== '') return `\n\n（交接正文超过 ${maxBytes} 字节上限，已截断；原文见来源会话 ${id}）`
  return `\n\n（交接正文超过 ${maxBytes} 字节上限，已截断）`
}

/**
 * 按 UTF-8 字节上限截断文本；超出时追加提示后缀。超长时尽量保留完整码点。
 * @param {unknown} text - 文本。
 * @param {number} maxBytes - 字节上限（正整数）。
 * @param {{ sourceSessionId?: string }} [options] - 来源会话 ID（写进截断提示，便于回到原文）。
 * @returns {{ text: string, truncated: boolean }} 截断结果。
 */
export function clampUtf8Bytes(text, maxBytes, options = {}) {
  const source = String(text ?? '')
  const encoder = new TextEncoder()
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : HANDOFF_DEFAULT_MAX_BYTES
  if (encoder.encode(source).length <= limit) return { text: source, truncated: false }
  const marker = truncationMarker(limit, options?.sourceSessionId)
  const markerBytes = encoder.encode(marker).length
  const canMark = limit > markerBytes
  const budget = canMark ? limit - markerBytes : limit
  let out = ''
  let used = 0
  for (const ch of source) {
    const size = encoder.encode(ch).length
    if (used + size > budget) break
    out += ch
    used += size
  }
  return { text: canMark ? `${out}${marker}` : out, truncated: true }
}

/**
 * 从事件日志的 surfaceOp 折叠出当前 surface 节点 seq 列表（回退/删除/压缩遮蔽的节点不在其中）。
 * @param {readonly any[]} events - 会话事件。
 * @returns {number[]} 当前 surface 的 seq 列表（按 surface 顺序）。
 */
export function currentSurfaceSeqs(events) {
  const nodes = []
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object' || !Number.isInteger(event.seq) || event.surfaceOp === undefined) continue
    if (event.surfaceOp === 'append') { nodes.push(event.seq); continue }
    if (event.surfaceOp !== null && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
      const start = event.surfaceOp.startSeq
      const end = event.surfaceOp.endSeq
      if (!Number.isInteger(start) || !Number.isInteger(end)) continue
      const startIndex = nodes.findIndex(seq => seq === start || (seq >= start && seq <= end))
      if (startIndex < 0) continue
      let endIndex = startIndex
      for (let index = startIndex; index < nodes.length; index += 1) {
        if (nodes[index] > end) break
        endIndex = index
      }
      nodes.splice(startIndex, endIndex - startIndex + 1, event.seq)
    }
  }
  return nodes
}

/**
 * 从会话事件提取对话记录（供摘要模型输入或降级节选）。
 * @param {readonly any[]} events - 会话事件（按 seq 升序）。
 * @param {{ maxChars?: number, maxMessageChars?: number }} [options] - 限制。
 * @returns {string} 对话记录文本；空会话返回 ''。
 */
export function transcriptFromEvents(events, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? options.maxChars : HANDOFF_MAX_INPUT_CHARS
  const trajectory = projectTrajectory(events, { surfaceSeqs: options.surfaceSeqs })
  return renderDialogueView(trajectory, { maxTotalChars: maxChars, recallHint: false })
}

/**
 * 生成交接摘要提示词：唯一 7 段骨架 + 业务包装（原标题 / 下一段重点 / 确定性保留项）。
 * @param {{ title?: string, transcript: string, focus?: string }} input - 输入。
 * @returns {{ system: string, user: string }} 提示词。
 */
export function buildHandoffSummaryPrompt(input) {
  const preserved = typeof input?.preservationAppendix === 'string' ? input.preservationAppendix.trim() : ''
  const system = [
    'You are writing a progress summary for a successor agent taking over a coding session. Use the exact 7-section skeleton below; do not call tools or add preamble/postscript.',
    '',
    SUMMARY_SPEC_TEXT,
    '',
    'RULES: Only facts, decisions, and open items from the transcript; preserve deterministically preserved items verbatim; cite useful 〔seq:N〕 source markers where helpful (note: kt_recall only indexes the current session, not the old handoff source); compress tool activity into purpose + decisive result; never include secrets, thinking traces, or raw tool output.',
  ].join('\n')
  const focus = typeof input?.focus === 'string' ? input.focus.trim() : ''
  const title = typeof input?.title === 'string' ? input.title.trim() : ''
  const user = [
    title !== '' ? `原标题：${title}` : '原标题：（无）',
    focus !== '' ? `下一段对话的重点：${focus}` : '',
    '',
    preserved !== '' ? `## Deterministically preserved items（必须逐字保留）\n${preserved}\n` : '',
    '对话记录（每条带 〔seq:N〕 来源会话原始事件序号，仅作追溯标识）：',
    String(input?.transcript ?? ''),
  ].filter(line => line !== undefined).join('\n')
  return { system, user }
}

/** 取 user/message 的纯文本正文。 */
function userTextOf(event) {
  const content = Array.isArray(event?.data?.content) ? event.data.content : []
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * 构建交接底稿的输入素材：尾部对话 + 当前 surface 最近压缩摘要 + 最初用户目标。
 * @param {readonly any[]} events - 会话事件。
 * @param {{ surfaceSeqs?: number[], maxTranscriptChars?: number, maxSummaryChars?: number, firstMessageChars?: number }} [options] - 限制。
 * @returns {{ transcript: string, priorSummaries: string, firstUserText: string }} 素材。
 */
export function buildHandoffSourceMaterial(events, {
  surfaceSeqs,
  maxTranscriptChars = 36_000,
} = {}) {
  const list = Array.isArray(events) ? events : []
  const surfaceSet = Array.isArray(surfaceSeqs) ? new Set(surfaceSeqs) : undefined
  const summaries = []
  let firstUserText = ''
  for (const event of list) {
    if (!event || typeof event !== 'object' || event.ignorable === true) continue
    if (surfaceSet !== undefined && !surfaceSet.has(event.seq)) continue
    if (event.type !== 'user/message') continue
    const kind = String(event.data?.source?.kind || '')
    if (kind.includes('compact')) {
      const text = cleanPromptText(userTextOf(event))
      if (text !== '') summaries.push(text)
      continue
    }
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
    if (firstUserText === '' && kind === 'user' && event.data?.role !== 'system') {
      const text = userTextOf(event)
      if (text !== '') firstUserText = cleanPromptText(text)
    }
  }
  const priorSummaries = summaries.slice(-2).join('\n\n')
  const transcript = transcriptFromEvents(list, {
    maxChars: maxTranscriptChars,
    ...(surfaceSet !== undefined ? { surfaceSeqs } : {}),
  })
  return { transcript, priorSummaries, firstUserText }
}

/**
 * 构建焦点无关的交接底稿提示词（具体下一段任务由外层单独附加）。
 * @param {{ title?: string, transcript: string, priorSummaries?: string, firstUserText?: string, precompactSummary?: string }} input - 输入。
 * @returns {{ system: string, user: string }} 提示词。
 */
export function buildHandoffBasePrompt({ title, transcript, priorSummaries, firstUserText, precompactSummary } = {}) {
  const system = [
    'You are writing a focus-independent progress summary for a successor agent taking over a coding session. Use the exact 7-section skeleton below; do not call tools or add preamble/postscript.',
    '',
    SUMMARY_SPEC_TEXT,
    '',
    'RULES: Only facts, decisions, and open items from the material; keep every decision-relevant fact, constraint, error/fix and open item complete (prefer concise wording over dropping facts; no fixed character cap); if material carries an omission/not-included notice, state that item as not read/included honestly; never write or copy agent persona/persona rules; Next Steps lists objective pending work only (the next user task is appended separately by the outer layer); merge still-valid information from prior summaries instead of copying verbatim; cite useful 〔seq:N〕 source markers where helpful (note: kt_recall only indexes the current session, not the old handoff source); never include secrets, thinking traces, or raw tool output.',
  ].join('\n')
  const cleanTitle = typeof title === 'string' && title.trim() !== '' ? cleanPromptText(title.trim()) : '（无）'
  const parts = [`原标题：${cleanTitle}`]
  if (typeof firstUserText === 'string' && firstUserText.trim() !== '') {
    parts.push(`## 最初用户目标（参考）\n${cleanPromptText(firstUserText.trim())}`)
  }
  if (typeof priorSummaries === 'string' && priorSummaries.trim() !== '') {
    parts.push(`## 此前压缩摘要（参考，融合仍有效信息）\n${cleanPromptText(priorSummaries.trim())}`)
  }
  if (typeof precompactSummary === 'string' && precompactSummary.trim() !== '') {
    parts.push(`## 近期进度摘要参考（后台预写，融合仍有效信息）\n${cleanPromptText(precompactSummary.trim())}`)
  }
  parts.push(`## 对话记录（每条带 〔seq:N〕 来源会话原始事件序号，仅作追溯标识）\n${String(transcript ?? '')}`)
  return { system, user: parts.join('\n\n') }
}

const HANDOFF_IMAGE_TYPES = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
})
const MAX_HANDOFF_IMAGE_COUNT = 6
const MAX_HANDOFF_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_HANDOFF_IMAGE_TOTAL_BYTES = 30 * 1024 * 1024

/**
 * 校验并规范化交接附带图片（纯函数，不依赖 Node Buffer）。
 * @param {unknown} raw - 原始 images 字段。
 * @returns {{ ok: true, images: Array<{ name: string, mediaType: string, data: string }> } | { ok: false, error: string }} 校验结果。
 */
export function normalizeHandoffImages(raw) {
  if (!Array.isArray(raw)) return { ok: true, images: [] }
  if (raw.length > MAX_HANDOFF_IMAGE_COUNT) return { ok: false, error: `附带图片最多 ${MAX_HANDOFF_IMAGE_COUNT} 张` }
  const images = []
  let totalBytes = 0
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    if (!item || typeof item !== 'object') return { ok: false, error: `第 ${index + 1} 张图片格式不正确` }
    let mediaType = typeof item.mediaType === 'string' ? item.mediaType.trim().toLowerCase() : ''
    if (mediaType === 'image/jpg') mediaType = 'image/jpeg'
    if (!HANDOFF_IMAGE_TYPES[mediaType]) {
      return { ok: false, error: `第 ${index + 1} 张图片类型不支持（${String(item.mediaType ?? '')}）：仅支持 PNG、JPEG、WebP、GIF` }
    }
    const data = String(item.data ?? '').replace(/\s+/gu, '')
    if (data === '' || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) {
      return { ok: false, error: `第 ${index + 1} 张图片的 base64 数据格式不正确` }
    }
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
    const bytes = (data.length / 4) * 3 - padding
    if (bytes > MAX_HANDOFF_IMAGE_BYTES) return { ok: false, error: `第 ${index + 1} 张图片超过 12MB 上限` }
    totalBytes += bytes
    if (totalBytes > MAX_HANDOFF_IMAGE_TOTAL_BYTES) return { ok: false, error: '附带图片总大小超过 30MB 上限' }

    let name = typeof item.name === 'string' ? item.name.split(/[\\/]/u).pop() ?? '' : ''
    // eslint-disable-next-line no-control-regex
    name = name.replace(/[\x00-\x1f\x7f]/gu, '').trim()
    if (name === '.' || name === '..' || name === '') name = `image-${index + 1}.${HANDOFF_IMAGE_TYPES[mediaType]}`
    name = Array.from(name).slice(0, 80).join('')
    images.push({ name, mediaType, data })
  }
  return { ok: true, images }
}

/**
 * 自动摘要不可用时的降级交接（最近对话节选）。
 * @param {{ title?: string, trajectory: object, focus?: string, maxChars?: number, preservationAppendix?: string }} input - 输入；节选只接受 A′ 结构化轨迹。
 * @returns {string} 降级交接正文。
 */
export function buildFallbackHandoff(input) {
  if (!input?.trajectory || !Array.isArray(input.trajectory.entries)) {
    throw new Error('buildFallbackHandoff requires an A′ trajectory (no legacy transcript tail-cut path)')
  }
  const maxChars = Number.isFinite(input?.maxChars) ? input.maxChars : 8_000
  const title = typeof input?.title === 'string' && input.title.trim() !== '' ? input.title.trim() : '（无）'
  const focus = typeof input?.focus === 'string' ? input.focus.trim() : ''
  const preserved = typeof input?.preservationAppendix === 'string' ? input.preservationAppendix.trim() : ''
  const lines = [
    '# 交接（自动摘要不可用，以下为最近对话节选）',
    '',
    `原标题：${cleanPromptText(title)}`,
  ]
  if (focus !== '') lines.push(`下一段对话的重点：${cleanPromptText(focus)}`)
  if (preserved !== '') lines.push('', cleanPromptText(preserved))
  const excerpt = renderFallbackExcerpt(input.trajectory, maxChars, { recallHint: false })
  lines.push('', '## 最近对话节选', '', excerpt)
  return lines.join('\n')
}

/**
 * 拼装新会话首条用户消息（交接正文 + 可选下一步任务），并做脱敏与字节上限截断。
 * 来源会话 ID 固定写在 `## 交接` 开头的元信息行，方便新会话里的 agent 回去查原对话；
 * 字节截断从尾部裁剪，因此来源 ID 始终保留。
 * @param {{ handoff?: string, task?: string, sourceSessionId?: string, maxBytes?: number }} input - 输入。
 * @returns {{ text: string, truncated: boolean }} 首条消息。
 */
export function composeHandoffFirstMessage(input) {
  const handoff = typeof input?.handoff === 'string' ? input.handoff.trim() : ''
  const task = typeof input?.task === 'string' ? input.task.trim() : ''
  const sourceSessionId = typeof input?.sourceSessionId === 'string' ? input.sourceSessionId.trim() : ''
  if (handoff === '' && task === '' && sourceSessionId === '') return { text: '', truncated: false }
  const parts = []
  if (handoff !== '' || sourceSessionId !== '') {
    const lines = ['## 交接']
    if (sourceSessionId !== '') lines.push('', `来源会话 ID：${sourceSessionId}`)
    if (handoff !== '') lines.push('', handoff)
    parts.push(lines.join('\n'))
  }
  if (task !== '') parts.push(`## 下一步任务\n\n${task}`)
  // 不做字节截断：MUST-KEEP 硬规则、保留项与「下一步任务」必须完整保留；handoffMaxBytes 仅作为告警阈值由调用方提示。
  const composed = redactSecrets(parts.join('\n\n'))
  return {
    text: composed,
    truncated: false,
    bytes: Buffer.byteLength(composed, 'utf8'),
    exceededMaxBytes: Buffer.byteLength(composed, 'utf8') > (Number.isFinite(input?.maxBytes) ? input.maxBytes : HANDOFF_DEFAULT_MAX_BYTES),
  }
}

/**
 * 时间短标签（UTC，稳定可测）。
 * @param {number} now - 时间戳（ms）。
 * @returns {string} `YYYY-MM-DD HH:mm`。
 */
export function timeLabel(now = Date.now()) {
  if (!Number.isFinite(now)) return '未知时间'
  return new Date(now).toISOString().slice(0, 16).replace('T', ' ')
}

/**
 * 默认交接会话标题：`交接 · <原标题>`；原标题为空则 `交接 · <时间>`。
 * @param {string} sourceTitle - 来源会话标题。
 * @param {number} [now] - 时间。
 * @returns {string} 标题。
 */
export function composeHandoffTitle(sourceTitle, now = Date.now()) {
  const title = typeof sourceTitle === 'string' ? sourceTitle.trim() : ''
  return `交接 · ${title !== '' ? title : timeLabel(now)}`
}

/**
 * 校验并规范化调用方传入的标题（LLM 工具可显式给标题）。
 * @param {unknown} requested - 传入标题。
 * @returns {string | undefined} 规范化标题（空则 undefined）。
 */
export function normalizeRequestedTitle(requested) {
  if (typeof requested !== 'string') return undefined
  const title = requested.trim()
  return title === '' ? undefined : title
}

/**
 * 是否允许作为交接来源的会话 header（子代理/侧边会话不允许）。
 * @param {any} header - SessionHeader。
 * @returns {{ ok: boolean, error?: string }} 判定。
 */
export function checkHandoffSourceHeader(header) {
  const origin = header?.origin
  if (origin === 'subagent') return { ok: false, error: '子代理会话不提供交接' }
  if (origin === 'side') return { ok: false, error: '侧边会话不提供交接' }
  return { ok: true }
}
