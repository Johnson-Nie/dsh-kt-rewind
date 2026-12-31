// lib/compact-flow.mjs — /kt-rewind compact 的接续消息（issue #12）纯逻辑与文案。
//
// 本模块只放无 I/O 的纯函数，index.mjs 负责接线：
// parseCompactArgs 解析 `compact [重点] [--then <接续消息>]`；失败回显、成功回执与触发失败文案见下。

export const COMPACT_THEN_FLAG = '--then'
export const COMPACT_USAGE = '/kt-rewind compact [重点] [--then <接续消息>]'
export const COMPACT_HINT = 'compact [重点] [--then <接续消息>]'

/**
 * 把 `compact` 之后、`/kt-rewind` 原始输入里的剩余文本解析成 focus 与接续消息。
 * `--then` 必须是独立旗标（前为开头或空白，后为空白或结尾）；旗标后的整段原文（含换行）作为接续消息保留。
 * @param {string} rest - 命令名 `compact` 之后的原始文本。
 * @returns {{ok: true, kind: 'compact', focus: string, followUp: string | null} | {ok: false, kind: 'compact', focus: string, followUp: string, error: string}} 解析结果（followUp 为接续消息，避免 thenable 命名）。
 */
export function parseCompactArgs(rest) {
  const raw = typeof rest === 'string' ? rest : ''
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, kind: 'compact', focus: '', followUp: null }
  const match = /(?:^|\s)--then(?=$|\s)/u.exec(raw)
  if (match === null) return { ok: true, kind: 'compact', focus: trimmed, followUp: null }
  const before = raw.slice(0, match.index).trim()
  const after = raw.slice(match.index + match[0].length).trim()
  if (after === '') {
    return {
      ok: false,
      kind: 'compact',
      focus: before,
      followUp: '',
      error: `${COMPACT_THEN_FLAG} 后缺少接续消息，未开始压缩。用法：${COMPACT_USAGE}`,
    }
  }
  return { ok: true, kind: 'compact', focus: before, followUp: after }
}

/**
 * 仅规范化接续消息：空串/纯空白视为「无接续消息」。
 * @param {unknown} value - 原始值。
 * @returns {string} 去掉首尾空白后的接续消息；无则空串。
 */
export function normalizeThenText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 压缩失败/取消时，若带了接续消息，在错误文案后回显原文供用户重试（无接续消息时原样返回）。
 * @param {string} text - 原错误文案。
 * @param {string | null | undefined} thenText - 接续消息。
 * @returns {string} 追加回显后的文案。
 */
export function withThenRetryEcho(text, thenText) {
  const then = normalizeThenText(thenText)
  if (then === '') return text
  return `${text}\n接续消息未发送，原文可重试：${then}`
}

/**
 * 压缩提交成功、接续消息经宿主正常 prompt 路径发送成功后的结果文案。
 * @param {string} baseText - 压缩成功文案。
 * @param {string} thenText - 接续消息。
 * @returns {string} 追加发送回执后的文案。
 */
export function formatCompactThenSent(baseText, thenText) {
  const then = normalizeThenText(thenText)
  if (then === '') return baseText
  return `${baseText}\n接续消息已作为用户消息发送并开启新一轮：${then}`
}

/**
 * 压缩已成功但触发新一轮失败时的结果文案。
 * persisted=true 表示宿主 prompt 路径已先把真实用户消息写入会话（用户可直接重试）；否则回显原文供重试。
 * @param {string} baseText - 压缩成功文案。
 * @param {string} thenText - 接续消息。
 * @param {string} error - 触发失败原因。
 * @param {boolean} persisted - 接续消息是否已作为真实用户消息进入会话。
 * @returns {string} 失败说明文案。
 */
export function formatCompactFollowUpFailure(baseText, thenText, error, persisted) {
  const then = normalizeThenText(thenText)
  const reason = String(error ?? '未知错误')
  if (persisted === true) {
    return `${baseText}\n接续消息已写入会话（真实用户消息），但触发新一轮失败：${reason}。可直接重试或重新发送：${then}`
  }
  return `${baseText}\n压缩已完成，但接续消息未能发送到会话：${reason}。原文可重试：${then}`
}
