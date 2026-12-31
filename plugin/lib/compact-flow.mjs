// lib/compact-flow.mjs — /kt-rewind compact 的接续消息（issue #12）与手动压缩取消（issue #13）纯逻辑。
//
// 本模块只放无 I/O 的纯函数与内存状态机，index.mjs 负责接线：
// 1. parseCompactArgs：解析 `compact [重点] [--then <接续消息>]` / `compact cancel`；
// 2. createManualCompactionRegistry：手动压缩 in-flight 登记（sessionId → AbortController + 开始时间 + 阶段）；
//    只有手动压缩登记；宿主引擎驱动的自动接管压缩不经过这里，因此没有用户取消入口；
// 3. 客户端状态行 view-model（client/index.js 本轮由其他成员拆分，不直接改）：
//    - 手动压缩：`压缩中… Ns` + action `{ id: 'compactCancel', label: '取消', enabled: true }`
//    - 自动压缩：`自动压缩中… Ns`，action 为 null（不提供取消，预写草稿仍由现有开关控制）
//    - 取消结果回显：`已取消，上下文未变` / `压缩已提交，不可取消` / `当前没有进行中的手动压缩；自动接管压缩不提供取消`。

export const COMPACT_THEN_FLAG = '--then'
export const COMPACT_USAGE = '/kt-rewind compact [重点] [--then <接续消息>] | /kt-rewind compact cancel'
export const COMPACT_HINT = 'compact [重点] [--then <接续消息>] | compact cancel'
export const COMPACT_CANCELLED_TEXT = '已取消，上下文未变'
export const COMPACT_COMMITTED_TEXT = '压缩已提交，不可取消'
export const COMPACT_NOT_RUNNING_TEXT = '当前没有进行中的手动压缩；自动接管压缩不提供取消'
export const COMPACT_ALREADY_RUNNING_TEXT = '已有手动压缩正在进行；请等待完成，或发送 /kt-rewind compact cancel 取消后再试'

/**
 * 把 `compact` 之后、`/kt-rewind` 原始输入里的剩余文本解析成动作。
 * `--then` 必须是独立旗标（前为开头或空白，后为空白或结尾）；旗标后的整段原文（含换行）作为接续消息保留。
 * `cancel` 是保留字：`compact cancel` 精确命中取消命令；`compact cancel 其他重点` 仍按普通压缩处理。
 * @param {string} rest - 命令名 `compact` 之后的原始文本。
 * @returns {{ok: true, kind: 'compact', focus: string, followUp: string | null} | {ok: true, kind: 'cancel'} | {ok: false, kind: 'compact', focus: string, followUp: string, error: string}} 解析结果（followUp 为接续消息，避免 thenable 命名）。
 */
export function parseCompactArgs(rest) {
  const raw = typeof rest === 'string' ? rest : ''
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, kind: 'compact', focus: '', followUp: null }
  if (trimmed === 'cancel') return { ok: true, kind: 'cancel' }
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
 * 手动压缩 in-flight 登记表（纯内存，随插件实例存活）。
 * 阶段只有两个：`summarizing`（可取消）→ `committing`（提交已开始，拒绝取消）。
 * `markCommitting` 由宿主在第一次追加会话事件之前的同步临界区调用，之后取消一律拒绝，保证无半提交。
 * @param {{now?: () => number}} [options] - 时钟（测试可注入）。
 * @returns {{begin: (sessionId: string) => ({controller: AbortController, startedAt: number, phase: 'summarizing' | 'committing'} | null), markCommitting: (sessionId: string, record?: {controller: AbortController, startedAt: number, phase: string}) => boolean, get: (sessionId: string) => ({controller: AbortController, startedAt: number, phase: 'summarizing' | 'committing'} | undefined), finish: (sessionId: string, record?: {controller: AbortController, startedAt: number, phase: string}) => void, cancel: (sessionId: string) => {ok: boolean, code: 'cancelled' | 'committed' | 'not-running', message: string}, size: () => number}} 登记表。
 */
export function createManualCompactionRegistry({ now = () => Date.now() } = {}) {
  /** @type {Map<string, {controller: AbortController, startedAt: number, phase: 'summarizing' | 'committing'}>} */
  const entries = new Map()
  const idOf = (sessionId) => (typeof sessionId === 'string' ? sessionId : String(sessionId ?? ''))
  return {
    begin(sessionId) {
      const id = idOf(sessionId)
      if (id === '' || entries.has(id)) return null
      const record = { controller: new AbortController(), startedAt: now(), phase: 'summarizing' }
      entries.set(id, record)
      return record
    },
    markCommitting(sessionId, record) {
      const id = idOf(sessionId)
      const current = entries.get(id)
      if (current === undefined) return false
      if (record !== undefined && current !== record) return false
      current.phase = 'committing'
      return true
    },
    get(sessionId) {
      return entries.get(idOf(sessionId))
    },
    finish(sessionId, record) {
      const id = idOf(sessionId)
      if (record === undefined || entries.get(id) === record) entries.delete(id)
    },
    cancel(sessionId) {
      const entry = entries.get(idOf(sessionId))
      if (entry === undefined) return { ok: false, code: 'not-running', message: COMPACT_NOT_RUNNING_TEXT }
      if (entry.phase === 'committing') return { ok: false, code: 'committed', message: COMPACT_COMMITTED_TEXT }
      entry.controller.abort(new Error('用户取消手动压缩'))
      return { ok: true, code: 'cancelled', message: COMPACT_CANCELLED_TEXT }
    },
    size() {
      return entries.size
    },
  }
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

/**
 * 客户端状态行进度文案：手动 `压缩中… Ns`；自动接管 `自动压缩中… Ns`（无取消按钮）。
 * @param {{source?: 'manual' | 'auto', startedAt: number, nowMs: number}} input - 状态。
 * @returns {string} 进度文案（秒数向下取整，非负）。
 */
export function compactProgressText({ source = 'manual', startedAt, nowMs }) {
  const elapsedMs = Math.max(0, Number(nowMs) - Number(startedAt))
  const seconds = Number.isFinite(elapsedMs) ? Math.floor(elapsedMs / 1000) : 0
  return source === 'auto' ? `自动压缩中… ${seconds}s` : `压缩中… ${seconds}s`
}

/**
 * 归一化取消调用结果（Remote compactCancel / tidyCall compactCancel 均可）。
 * @param {any} result - {ok, text?, error?, message?}。
 * @returns {{ok: boolean, text: string}} 归一化反馈。
 */
export function normalizeCompactCancelFeedback(result) {
  if (result !== null && typeof result === 'object' && result.ok === true) {
    const text = typeof result.text === 'string' && result.text.trim() !== ''
      ? result.text
      : typeof result.message === 'string' && result.message.trim() !== ''
        ? result.message
        : COMPACT_CANCELLED_TEXT
    return { ok: true, text }
  }
  const error = result !== null && typeof result === 'object'
    ? (typeof result.error === 'string' && result.error.trim() !== '' ? result.error : typeof result.message === 'string' && result.message.trim() !== '' ? result.message : '')
    : ''
  return { ok: false, text: error !== '' ? error : COMPACT_NOT_RUNNING_TEXT }
}

/**
 * 客户端状态行 view-model（纯函数）。接线方按本地 1s tick 传 nowMs 重算即可。
 * cancelFeedback 非空时优先展示一次性回显（取到后由客户端在下一次 running 变化/超时清除）。
 * @param {{running?: {source?: 'manual' | 'auto', startedAt: number} | null, nowMs?: number, cancelFeedback?: any}} [input] - 输入。
 * @returns {{visible: boolean, state: 'idle' | 'running' | 'feedback', tone: 'neutral' | 'progress' | 'success' | 'error', text: string, action: {id: 'compactCancel', label: '取消', enabled: boolean} | null}} 视图模型。
 */
export function buildCompactStatusViewModel({ running = null, nowMs = Date.now(), cancelFeedback = null } = {}) {
  if (cancelFeedback !== null && cancelFeedback !== undefined) {
    const feedback = normalizeCompactCancelFeedback(cancelFeedback)
    return { visible: true, state: 'feedback', tone: feedback.ok ? 'success' : 'error', text: feedback.text, action: null }
  }
  if (running !== null && running !== undefined) {
    const source = running.source === 'auto' ? 'auto' : 'manual'
    return {
      visible: true,
      state: 'running',
      tone: 'progress',
      text: compactProgressText({ source, startedAt: running.startedAt, nowMs }),
      action: source === 'manual' ? { id: 'compactCancel', label: '取消', enabled: true } : null,
    }
  }
  return { visible: false, state: 'idle', tone: 'neutral', text: '', action: null }
}
