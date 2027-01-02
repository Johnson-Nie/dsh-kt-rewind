// lib/squad-direct.mjs — 用户直连小队成员：Host 投递 helper + 任务板留痕 + board 行 view-model。
//
// 宿主接口事实（DSH 0.9.x）：
// - 用户到子代理的权威投递入口是 `ctx.subagents.prompt({requestId, childSessionId, delivery, content})`，
//   事件来源为人类用户；`send_message` 只服务有 caller 的 agent（根会话/host 不能凭空生成 sender）。
// - 任务板没有独立评论区，留痕追加到该成员进行中任务的描述尾部（见 squad-board-trace.mjs）。
// - board 成员行 UI 已接入 client/src/33b-squad-board.js，经 tidyCall op squadDirectSend 调用本模块的投递/留痕 helper。

import { randomUUID } from 'node:crypto'
import { appendTraceToBoard, formatBoardTrace } from './squad-board-trace.mjs'
import { cancelSteer, enqueueSteer, markSteerDelivered, wrapSteerContent } from './squad-steer-ledger.mjs'

export const DIRECT_MESSAGE_ACTION = 'squad.directMessage'
export const DIRECT_MESSAGE_MAX_CHARS = 4000

const STATUS_META = Object.freeze({
  running: Object.freeze({ label: '运行中', tone: 'active' }),
  idle: Object.freeze({ label: '空闲', tone: 'muted' }),
  stalled: Object.freeze({ label: '无响应', tone: 'warning' }),
  paused: Object.freeze({ label: '配额暂停', tone: 'danger' }),
  done: Object.freeze({ label: '已完成', tone: 'success' }),
  unknown: Object.freeze({ label: '未知', tone: 'muted' }),
})

/** 校验收到的用户直连文本。 */
export function normalizeDirectMessageText(text) {
  if (typeof text !== 'string') return { ok: false, error: '消息内容必须是文本' }
  const trimmed = text.trim()
  if (!trimmed) return { ok: false, error: '消息不能为空' }
  if (trimmed.length > DIRECT_MESSAGE_MAX_CHARS) {
    return { ok: false, error: `消息过长（${trimmed.length} 字），上限 ${DIRECT_MESSAGE_MAX_CHARS} 字` }
  }
  return { ok: true, text: trimmed }
}

function statusOf({ member, task, monitorState }) {
  if (monitorState?.paused) return 'paused'
  if (monitorState?.stalled) return 'stalled'
  const raw = member?.status
  if (raw === 'running' || raw === 'idle' || raw === 'done' || raw === 'unknown') return raw
  if (task?.status === 'in_progress') return 'running'
  if (task?.status === 'completed') return 'done'
  return 'idle'
}

/**
 * board 成员行 view-model（纯函数，可直接绑定 UI）：
 * 成员行左侧状态徽标 + 右侧「发消息」按钮描述（含无障碍名称与提交载荷）。
 * 「发消息」按钮点击后调用 Host 的直连入口并传 `{ agentId, agentName, text }`，成功后面板据回执刷新留痕。
 */
export function buildMemberRowView({ member, task, monitorState, canMessage = true } = {}) {
  const id = String(member?.id ?? task?.ownerId ?? '')
  const name = String(member?.name ?? task?.ownerName ?? member?.role ?? '成员')
  const status = statusOf({ member, task, monitorState })
  const meta = STATUS_META[status] || STATUS_META.unknown
  const enabled = Boolean(canMessage && id)
  const row = {
    id,
    name,
    role: member?.role || '成员',
    status,
    badge: {
      text: meta.label,
      tone: meta.tone,
      ...(status === 'stalled' && monitorState?.stalled?.activityAt
        ? { detail: `自 ${new Date(monitorState.stalled.activityAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 起无活动` }
        : {}),
      ...(status === 'paused' ? { detail: 'provider 配额/限流' } : {}),
    },
    taskId: task?.id || monitorState?.stalled?.taskId || monitorState?.paused?.taskId || undefined,
    taskTitle: task?.subject || '',
    sendMessage: {
      visible: true,
      label: '发消息',
      ariaLabel: `给成员 ${name} 发消息`,
      action: DIRECT_MESSAGE_ACTION,
      enabled,
      payload: { agentId: id, agentName: name },
      ...(enabled ? {} : { disabledReason: '当前无法向该成员发送消息' }),
    },
  }
  return row
}

/**
 * 整个 board 成员区 view-model：每次把任务板成员与其当前任务、Monitor 状态合成为行。
 * @param {{members?: Array<{id: string, name?: string, role?: string, status?: string}>, tasks?: Array<any>, monitorStates?: Record<string, any>, canMessage?: boolean}} [input]
 */
export function buildSquadBoardViewModel({ members = [], tasks = [], monitorStates = {}, canMessage = true } = {}) {
  const byOwner = new Map()
  for (const task of tasks || []) {
    if (!task?.ownerId) continue
    if (task.ownerId === byOwner.get(task.ownerId)?.ownerId && task.status !== 'in_progress') continue
    const prev = byOwner.get(task.ownerId)
    if (!prev || task.status === 'in_progress' || (task.updatedAt || 0) > (prev.updatedAt || 0)) byOwner.set(task.ownerId, task)
  }
  const ids = new Set()
  const rows = []
  for (const member of members || []) {
    const id = String(member?.id ?? '')
    if (!id) continue
    ids.add(id)
    const monitorState = monitorStates?.[id]
    rows.push(buildMemberRowView({ member, task: byOwner.get(id), monitorState, canMessage }))
  }
  // Monitor 已标记但成员列表尚未同步到的成员也显示一行，避免告警状态消失。
  for (const [id, monitorState] of Object.entries(monitorStates || {})) {
    if (ids.has(id)) continue
    const task = byOwner.get(id)
    rows.push(buildMemberRowView({ member: { id, name: task?.ownerName || id, role: '成员' }, task, monitorState, canMessage }))
  }
  return { rows }
}

/**
 * 用户直连投递：prompt 到成员（人类用户来源）→ 成功后把消息留痕追加到成员当前任务描述。
 * 投递失败不写留痕；留痕失败不回滚投递，结果如实返回 trace.recorded=false 与原因。
 */
export async function deliverUserDirectMessage({
  ctx,
  rootAgent,
  targetAgentId,
  targetName,
  text,
  requestId,
  delivery = 'queue',
  clientTimeZone,
  signal,
  source = 'user',
  dataDir,
  now = Date.now(),
} = {}) {
  const validated = normalizeDirectMessageText(text)
  if (!validated.ok) return { ok: false, error: validated.error }
  const steerSource = source === 'agent' ? 'agent' : 'user'
  const userAuthorized = steerSource === 'user'
  let subagents
  try { subagents = ctx?.get?.('subagents') } catch (error) {
    return { ok: false, error: `subagents 服务不可用：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!subagents || typeof subagents.prompt !== 'function') return { ok: false, error: '当前宿主缺少 subagents.prompt 直连接口' }
  let targetId = typeof targetAgentId === 'string' && targetAgentId ? targetAgentId : ''
  if (!targetId && typeof targetName === 'string' && targetName && typeof subagents.resolveName === 'function') {
    try {
      targetId = await subagents.resolveName(rootAgent, targetName, signal)
    } catch (error) {
      return { ok: false, error: `找不到成员「${targetName}」：${error instanceof Error ? error.message : String(error)}` }
    }
  }
  if (!targetId) return { ok: false, error: '缺少成员目标' }
  if (rootAgent?.id && targetId === rootAgent.id) return { ok: false, error: '不能向队长自身发送直连消息' }
  const id = typeof requestId === 'string' && requestId ? requestId : randomUUID()
  // #48 steer 账本：入队记 unacked（来源标记 user/agent）；缺 dataDir 时仅内存投递，保持旧调用兼容。
  let steer = null
  const rootSessionId = rootAgent?.session?.header?.id ?? rootAgent?.id
  if (typeof dataDir === 'string' && dataDir && rootSessionId) {
    const queued = enqueueSteer({ dataDir, rootSessionId, targetAgentId: targetId, text: validated.text, source: steerSource, requestId: id, now })
    if (!queued.ok) return { ok: false, error: queued.error }
    steer = queued.entry
  }
  let receipt
  try {
    receipt = await subagents.prompt({
      requestId: id,
      childSessionId: targetId,
      delivery,
      content: [{ type: 'text', text: wrapSteerContent(validated.text, steerSource) }],
      ...(typeof clientTimeZone === 'string' && clientTimeZone ? { clientTimeZone } : {}),
    }, signal)
  } catch (error) {
    // 投递失败：取消刚入队的未确认条目，避免占满 16 条上限锁死后续发送。
    if (steer) {
      try { cancelSteer({ dataDir, rootSessionId, id: steer.id }) } catch { /* 账本清理失败不覆盖投递错误 */ }
    }
    return { ok: false, error: `发送给成员失败：${error instanceof Error ? error.message : String(error)}` }
  }
  // #52：仅 subagents.prompt 成功返回后才标记 deliveredAt；步边界 ack 只认已投递条目。
  if (steer) {
    try { markSteerDelivered({ dataDir, rootSessionId, id: steer.id, now }) } catch { /* 标记失败保留 unacked，run 结束仍会报 [not delivered] */ }
  }
  let trace = { recorded: false, error: 'agentTeams 服务不可用' }
  try {
    const teams = ctx?.get?.('agentTeams')
    if (teams && typeof teams.updateTask === 'function') {
      trace = await appendTraceToBoard({
        agentTeams: teams,
        rootAgent,
        memberId: targetId,
        entry: formatBoardTrace(userAuthorized ? '用户直连' : '成员消息', validated.text, now),
        now,
      })
    }
  } catch (error) {
    trace = { recorded: false, error: error instanceof Error ? error.message : String(error) }
  }
  return {
    ok: true,
    requestId: id,
    messageId: receipt?.messageId,
    targetAgentId: targetId,
    trace,
    source: steerSource,
    userAuthorized,
    ...(steer ? { steerId: steer.id } : {}),
  }
}
