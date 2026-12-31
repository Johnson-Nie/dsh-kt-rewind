// lib/squad-board-trace.mjs — 任务板留痕（Monitor 标记与用户直连消息共用）。
//
// 宿主 Team 任务板没有独立评论区，留痕统一追加到任务描述尾部，保留当前 revision 做乐观并发。
// 任务描述上限 16384 字符：超出时从头部裁剪并保留尾部最新内容，绝不截断刚追加的留痕。

export const BOARD_DESCRIPTION_LIMIT = 16000
const TRIM_MARKER = '…（较早内容已截断）\n'

/** 追加一条留痕到描述尾部；超长时裁掉较早内容，保留新留痕。 */
export function appendBoardTrace(description, entry) {
  const base = typeof description === 'string' ? description : ''
  const text = String(entry ?? '').trim()
  if (!text) return base
  const next = base ? `${base}\n\n${text}` : text
  if (next.length <= BOARD_DESCRIPTION_LIMIT) return next
  const tail = next.slice(next.length - (BOARD_DESCRIPTION_LIMIT - TRIM_MARKER.length))
  return TRIM_MARKER + tail
}

/** 生成标注了时间与来源的留痕条目。 */
export function formatBoardTrace(kind, text, at = Date.now()) {
  const iso = new Date(at).toISOString()
  return `[${kind} ${iso}] ${String(text ?? '').trim()}`
}

/** 选取成员的留痕任务：优先进行中，其次最近更新的未完成/最近任务。 */
export function pickMemberTraceTask(tasks, memberId) {
  const owned = (tasks || []).filter((t) => t && t.ownerId === memberId)
  if (owned.length === 0) return undefined
  const active = owned.filter((t) => t.status === 'in_progress').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  if (active.length > 0) return active[0]
  const pending = owned.filter((t) => t.status !== 'completed').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  if (pending.length > 0) return pending[0]
  return owned.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
}

/**
 * 把留痕追加到指定（或成员的）任务描述。调用者以队长身份写入（Team 任务板允许 root/lead edit）。
 * @returns {Promise<{recorded: boolean, taskId?: string, revision?: number, error?: string}>}
 */
export async function appendTraceToBoard({ agentTeams, rootAgent, memberId, task, entry }) {
  if (!agentTeams || typeof agentTeams.updateTask !== 'function' || typeof agentTeams.listTasks !== 'function') {
    return { recorded: false, error: 'agentTeams 服务不可用' }
  }
  if (!rootAgent) return { recorded: false, error: '队长会话不可用' }
  try {
    let target = task
    if (!target) {
      const tasks = await agentTeams.listTasks(rootAgent)
      target = pickMemberTraceTask(tasks, memberId)
      if (!target) return { recorded: false, error: '成员名下没有可留痕的任务' }
    }
    const description = appendBoardTrace(target.description, entry)
    if (description === (target.description || '')) return { recorded: false, error: '留痕内容为空' }
    const updated = await agentTeams.updateTask(rootAgent, {
      id: target.id,
      expectedRevision: target.revision,
      action: 'edit',
      description,
    })
    return { recorded: true, taskId: target.id, revision: updated?.revision ?? target.revision + 1 }
  } catch (error) {
    return { recorded: false, error: error instanceof Error ? error.message : String(error) }
  }
}
