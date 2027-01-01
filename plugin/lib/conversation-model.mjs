// lib/conversation-model.mjs — 解析"被压缩/被交接对话"自己正在使用（或最近一次使用）的模型。

function pickSelection(value) {
  if (value === null || typeof value !== 'object') return undefined
  const { provider, model } = value
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return undefined
  const picked = { provider, model }
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort !== '') picked.reasoningEffort = value.reasoningEffort
  return picked
}

function snapshotOf(target) {
  try {
    if (target === null || target === undefined || typeof target.snapshotEvents !== 'function') return undefined
    const snapshot = target.snapshotEvents()
    return Array.isArray(snapshot) ? snapshot : undefined
  } catch {
    return undefined
  }
}

/**
 * 只读取对话自身的模型选择，不回退到全局默认模型：
 * 1. live agent 当前模型选择；
 * 2. 事件日志里最近一条 model/selection 或带 provider/model 的 assistant/message 来源；
 * 3. 会话 requestHeader / header 的 config；
 * 4. agent.options。
 * @param {{agent?: any, session?: any, events?: readonly any[]}} [source] - 对话来源。
 * @returns {{provider: string, model: string, reasoningEffort?: string} | undefined} 模型选择。
 */
export function conversationModelOf({ agent, session, events } = {}) {
  try {
    const picked = pickSelection(agent?.model?.current?.())
    if (picked !== undefined) return picked
  } catch { /* live model 不可用时继续读事件日志 */ }

  let log = Array.isArray(events) ? events : undefined
  if (log === undefined) log = snapshotOf(agent?.session) ?? snapshotOf(session)
  if (Array.isArray(log)) {
    for (let index = log.length - 1; index >= 0; index -= 1) {
      const event = log[index]
      if (event?.type === 'model/selection') {
        const picked = pickSelection(event.data)
        if (picked !== undefined) return picked
      }
      if (event?.type === 'assistant/message') {
        const picked = pickSelection(event.data?.message?.source)
        if (picked !== undefined) return picked
      }
    }
  }

  const target = agent?.session ?? session
  let header
  try {
    header = typeof target?.requestHeader === 'function' ? target.requestHeader() : undefined
  } catch { header = undefined }
  const fromHeader = pickSelection(header?.config) ?? pickSelection(header) ?? pickSelection(target?.header?.config) ?? pickSelection(target?.header)
  if (fromHeader !== undefined) return fromHeader

  const fromOptions = pickSelection(agent?.options)
  if (fromOptions !== undefined) return fromOptions
  return undefined
}
