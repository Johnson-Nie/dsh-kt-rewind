// lib/live-state.mjs — 压缩保真 5（#15）：压缩提交前机械采集 live subagent / 活跃后台任务 / 小队最近绿记录，
// 渲染为结构化 <live-state> 块附在压缩文档元数据区（代码生成，模型不参与）。采集/渲染失败一律降级为空串，不阻塞压缩。

import { readLedger, defaultLedgerPath } from './squad-ledger.mjs'

/** 快照体积上限（约 2k token）。 */
export const LIVE_STATE_TOKEN_LIMIT = 2000
/** 小队台账最多带最近几条绿记录。 */
export const LIVE_STATE_GREEN_LIMIT = 5

const LIVE_STATE_OPEN = '<live-state>'
const LIVE_STATE_CLOSE = '</live-state>'
const LIVE_STATE_BLOCK_RE = /<live-state>[\s\S]*?<\/live-state>/g

function service(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get(name)
    return ctx?.[name]
  } catch { return undefined }
}

function eventsOf(session) {
  if (!session) return []
  try {
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
    if (Array.isArray(session.events)) return session.events
  } catch { /* noop */ }
  return []
}

function textOfMessage(event) {
  const content = event?.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join(' ')
}

function oneLine(text, max = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/**
 * 纯函数：从成员会话事件提取最近活动（优先最后一条 assistant 文本，否则最后事件类型）与时间。
 * @param {readonly any[]} events - 会话事件。
 * @param {{maxChars?: number}} [opts] - 截断长度。
 * @returns {{summary: string, at: number|undefined}} 最近活动。
 */
export function describeRecentActivity(events, { maxChars = 120 } = {}) {
  if (!Array.isArray(events) || events.length === 0) return { summary: 'no recorded activity', at: undefined }
  let at
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (!event) continue
    const time = Number.isFinite(event.time) ? event.time : undefined
    if (event.type === 'assistant/message') {
      const text = oneLine(textOfMessage(event), maxChars)
      if (text) return { summary: `assistant: ${text}`, at: time }
    }
    if (at === undefined && time !== undefined) at = time
    if (event.type === 'tool/result') {
      const tool = event.data?.toolName ?? event.data?.name ?? event.data?.tool ?? ''
      return { summary: `tool/${tool || 'result'}`, at: time }
    }
  }
  const last = [...events].reverse().find(e => e && Number.isFinite(e.time))
  return { summary: 'recent event logged', at: last?.time ?? at }
}

function modelLabel(agent, session) {
  try {
    const current = agent?.model?.current?.()
    if (current && (current.provider || current.model)) {
      return [current.provider, current.model].filter(Boolean).join('/')
    }
  } catch { /* noop */ }
  try {
    const hdr = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
    const cfg = hdr?.config ?? hdr ?? {}
    if (cfg.provider || cfg.model) return [cfg.provider, cfg.model].filter(Boolean).join('/')
  } catch { /* noop */ }
  return undefined
}

/**
 * 采集 live-state 快照（每项独立容错；采集失败只降级缺省，不抛错阻塞压缩）。
 * @param {{ctx?: any, agent?: any, session?: any, warn?: Function, ledgerPath?: string, greenLimit?: number, now?: number}} options - 宿主上下文。
 * @returns {Promise<{capturedAt: string, capacity?: {running: number, limit: number}, members: any[], tasks: any[], squadGreen: any[]}>} 快照。
 */
export async function collectLiveStateSnapshot({ ctx, agent, session, warn, ledgerPath, greenLimit = LIVE_STATE_GREEN_LIMIT, now = Date.now() } = {}) {
  const snapshot = { capturedAt: new Date(now).toISOString(), members: [], tasks: [], squadGreen: [] }
  const noteWarn = (message) => { try { warn?.(message) } catch { /* noop */ } }

  // 1) 任务板（agentTeams）：活跃后台任务 = in_progress（宿主规范值）；同时用于成员认领任务。
  let teamTasks = []
  try {
    const team = service(ctx, 'agentTeams')
    if (team && typeof team.listTasks === 'function') {
      const enabled = typeof team.isEnabled === 'function' ? team.isEnabled(agent) !== false : true
      if (enabled && agent) {
        const rows = await team.listTasks(agent)
        if (Array.isArray(rows)) {
          teamTasks = rows.filter(t => t && t.status === 'in_progress').map(t => ({
            id: String(t.id ?? ''),
            subject: String(t.subject ?? ''),
            ownerId: t.ownerId !== undefined && t.ownerId !== null ? String(t.ownerId) : undefined,
            ownerName: t.ownerName !== undefined ? String(t.ownerName) : undefined,
            status: 'in_progress',
          }))
          snapshot.tasks = teamTasks
        }
      }
    }
  } catch (error) {
    noteWarn(`kt-rewind: live-state 任务板采集降级（${error?.message ?? error}）`)
  }

  // 2) live subagents：等价 list_agents 运行时数据（subagents.listDescendants + agents 注册表 + agentPresets + session 最近活动）。
  try {
    const subagents = service(ctx, 'subagents')
    const agents = service(ctx, 'agents')
    const sessions = service(ctx, 'sessions')
    const presets = service(ctx, 'agentPresets')
    if (subagents && typeof subagents.rootOf === 'function' && typeof subagents.listDescendants === 'function' && agent) {
      const root = subagents.rootOf(agent)
      const rootId = root?.id ?? session?.id ?? agent?.id
      if (typeof subagents.capacityOf === 'function') {
        try {
          const cap = subagents.capacityOf(agent)
          if (cap && Number.isFinite(cap.running) && Number.isFinite(cap.limit)) snapshot.capacity = { running: cap.running, limit: cap.limit }
        } catch { /* noop */ }
      }
      const entries = rootId !== undefined ? await subagents.listDescendants(rootId) : []
      const byOwner = new Map()
      for (const task of teamTasks) {
        if (task.ownerId !== undefined && !byOwner.has(task.ownerId)) byOwner.set(task.ownerId, task)
      }
      for (const entry of Array.isArray(entries) ? entries : []) {
        try {
          if (!entry || entry.kind !== 'child' || entry.mode !== 'continuable') continue
          const id = String(entry.id)
          const memberAgent = typeof agents?.get === 'function' ? agents.get(entry.id) : undefined
          const status = memberAgent?.status ?? entry.activity
          if (status !== 'running') continue
          const memberSession = memberAgent?.session ?? (typeof sessions?.get === 'function' ? sessions.get(entry.id) : undefined)
          const activity = describeRecentActivity(eventsOf(memberSession))
          let preset
          try { preset = presets?.presetForSession?.(memberSession) ?? undefined } catch { /* noop */ }
          const ownerTask = byOwner.get(id)
          snapshot.members.push({
            id,
            name: String(entry.path ?? entry.id),
            status: 'running',
            preset: preset || undefined,
            model: modelLabel(memberAgent, memberSession),
            claimedTask: ownerTask ? (ownerTask.subject || ownerTask.id) : undefined,
            recentActivity: activity.summary,
            lastActivityAt: activity.at,
            description: entry.label !== undefined ? String(entry.label) : undefined,
          })
        } catch { /* 单成员失败跳过 */ }
      }
    }
  } catch (error) {
    noteWarn(`kt-rewind: live-state live subagent 采集降级（${error?.message ?? error}）`)
  }

  // 3) 小队台账最近绿记录：仅在确实有 live 成员/活跃任务时才读取，避免普通会话无端带块。
  if (snapshot.members.length > 0 || snapshot.tasks.length > 0) {
    try {
      const rows = readLedger(ledgerPath || defaultLedgerPath())
      snapshot.squadGreen = rows
        .filter(e => e && Number(e.exitCode) === 0)
        .sort((a, b) => String(b.ts ?? '').localeCompare(String(a.ts ?? '')))
        .slice(0, Math.max(0, greenLimit))
        .map(e => ({
          ts: String(e.ts ?? ''),
          task: e.task ? String(e.task) : undefined,
          command: oneLine(e.command, 160),
          actor: e.actor ? String(e.actor) : undefined,
        }))
    } catch (error) {
      noteWarn(`kt-rewind: live-state 小队台账采集降级（${error?.message ?? error}）`)
    }
  }

  return snapshot
}

function compareActivityDesc(a, b) {
  const at = Number.isFinite(a?.lastActivityAt) ? a.lastActivityAt : -Infinity
  const bt = Number.isFinite(b?.lastActivityAt) ? b.lastActivityAt : -Infinity
  return bt - at
}

function joinOrDash(value) {
  if (value === undefined || value === null) return '-'
  const s = oneLine(value, 200)
  return s === '' ? '-' : s
}

function renderSnapshotLines(snapshot, members, tasks, green, omitted) {
  const lines = [LIVE_STATE_OPEN]
  lines.push(`captured_at: ${snapshot.capturedAt || '-'}`)
  if (snapshot.capacity) lines.push(`subagent_capacity: running=${snapshot.capacity.running} limit=${snapshot.capacity.limit}`)
  lines.push('subagents:')
  if (members.length === 0) lines.push('- (none)')
  for (const m of members) {
    const parts = [`name=${joinOrDash(m.name ?? m.id)}`, `id=${joinOrDash(m.id)}`, `status=${m.status}`]
    if (m.preset) parts.push(`preset=${joinOrDash(m.preset)}`)
    if (m.model) parts.push(`model=${joinOrDash(m.model)}`)
    parts.push(`task=${joinOrDash(m.claimedTask)}`)
    parts.push(`recent=${joinOrDash(m.recentActivity)}`)
    if (Number.isFinite(m.lastActivityAt)) parts.push(`at=${new Date(m.lastActivityAt).toISOString()}`)
    lines.push(`- ${parts.join(' | ')}`)
  }
  lines.push('tasks_in_progress:')
  if (tasks.length === 0) lines.push('- (none)')
  for (const t of tasks) {
    lines.push(`- id=${joinOrDash(t.id)} | subject=${joinOrDash(t.subject)} | owner=${joinOrDash(t.ownerName ?? t.ownerId)} | status=in_progress`)
  }
  if (green.length > 0) {
    lines.push('squad_ledger_recent_green:')
    for (const g of green) {
      lines.push(`- ts=${joinOrDash(g.ts)} | command=${joinOrDash(g.command)}${g.task ? ` | task=${joinOrDash(g.task)}` : ''}${g.actor ? ` | actor=${joinOrDash(g.actor)}` : ''}`)
    }
  }
  if (omitted.total > 0) {
    lines.push(`omitted: ${omitted.members} oldest subagent(s), ${omitted.tasks} task(s), ${omitted.green} ledger record(s) due to size limit`)
  }
  lines.push(LIVE_STATE_CLOSE)
  return lines.join('\n')
}

/**
 * 纯函数：渲染 <live-state> 块。无 live 成员且无 in_progress 任务 → 返回空串（不生成空块）。
 * 超 token 上限时按最近活动截断（先丢最旧的台账/成员/任务），并注明省略数。
 * @param {any} snapshot - 快照。
 * @param {{maxTokens?: number, estimateTokens?: (text: string) => number}} [options] - 上限与计量。
 * @returns {string} 渲染块或空串。
 */
export function renderLiveStateBlock(snapshot, { maxTokens = LIVE_STATE_TOKEN_LIMIT, estimateTokens } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return ''
  const estimate = typeof estimateTokens === 'function' ? estimateTokens : (text => Math.ceil(String(text).length / 3))
  const liveMembers = (Array.isArray(snapshot.members) ? snapshot.members : [])
    .filter(m => m && m.status === 'running')
    .sort(compareActivityDesc)
  const inProgress = (Array.isArray(snapshot.tasks) ? snapshot.tasks : []).filter(t => t && t.status === 'in_progress')
  if (liveMembers.length === 0 && inProgress.length === 0) return ''
  const green = Array.isArray(snapshot.squadGreen) ? [...snapshot.squadGreen] : []

  const omitted = { members: 0, tasks: 0, green: 0, get total() { return this.members + this.tasks + this.green } }
  let members = [...liveMembers]
  let tasks = [...inProgress]
  let greens = [...green]
  let text = renderSnapshotLines(snapshot, members, tasks, greens, omitted)
  const limit = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : LIVE_STATE_TOKEN_LIMIT
  let guard = 0
  while (estimate(text) > limit && guard < 10000) {
    guard += 1
    if (greens.length > 0) {
      greens.pop()
      omitted.green += 1
    } else if (members.length > 0) {
      // members 已按最近活动倒序：丢末尾（最久无活动）。
      members.pop()
      omitted.members += 1
    } else if (tasks.length > 0) {
      tasks.pop()
      omitted.tasks += 1
    } else {
      break
    }
    text = renderSnapshotLines(snapshot, members, tasks, greens, omitted)
  }
  if (members.length === 0 && tasks.length === 0) return ''
  return text
}

/**
 * 纯函数：移除文本中所有旧 <live-state> 块（再次压缩时以最新采集覆盖，不累积/不残留已结束成员）。
 * @param {string} text - 文本。
 * @returns {string} 清理后的文本。
 */
export function stripLiveStateBlocks(text) {
  if (typeof text !== 'string' || text === '') return ''
  return text.replace(LIVE_STATE_BLOCK_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}
