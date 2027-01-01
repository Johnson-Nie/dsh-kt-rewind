// lib/session-preset.mjs — 会话当前 agent 预设的统一判定（#26）。
//
// header.agentPreset 是创建时预设，UI 切预设只记 agent-preset/selected 事件、
// header 不更新。因此当前预设必须以最后一条选择事件为准，无事件才回退 header。

/** @param {any} session @returns {any[]} */
export function eventsOfSession(session) {
  if (!session || typeof session !== 'object') return []
  try {
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents() ?? []
  } catch { /* fall through */ }
  return Array.isArray(session.events) ? session.events : []
}

/**
 * 最后一条 agent-preset/selected 事件的预设；无有效事件返回 ''。
 * @param {any[]} events @returns {string}
 */
export function presetFromEvents(events) {
  if (!Array.isArray(events)) return ''
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string' && event.data.agentPreset !== '') {
      return event.data.agentPreset
    }
  }
  return ''
}

/**
 * 会话当前预设：选择事件优先，header 兜底，都没有返回 fallback。
 * @param {any} session @param {any[]} [events] @param {string} [fallback] @returns {string}
 */
export function currentPresetOfSession(session, events, fallback = '') {
  const fromEvents = presetFromEvents(Array.isArray(events) ? events : eventsOfSession(session))
  if (fromEvents !== '') return fromEvents
  const headerPreset = session?.header?.agentPreset
  if (typeof headerPreset === 'string' && headerPreset !== '') return headerPreset
  return fallback
}
