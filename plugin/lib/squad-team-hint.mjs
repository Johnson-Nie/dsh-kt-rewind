// lib/squad-team-hint.mjs — #47 回执 team_hint：无成员在跑时生成确定性下一步清单（五类，上限 8 id / 1KiB）。
import { projectSquadBoard } from './squad-board.mjs'

export const TEAM_HINT_OPEN = '<team-hint>'
export const TEAM_HINT_CLOSE = '</team-hint>'
export const TEAM_HINT_MAX_IDS = 8
export const TEAM_HINT_MAX_BYTES = 1024

const CATEGORIES = [
  ['dispatchable', '可派发'],
  ['awaitingAccept', '待 accept'],
  ['unattended', '无人跑'],
  ['allBlocked', '全堵'],
  ['unreachable', '永不可达'],
]

/** 五类判定（纯函数）；全堵仅无 ready 且无 in_progress 时报。 */
export function classifyTeamTasks(rawTasks, { runningMemberIds = [] } = {}) {
  const board = projectSquadBoard(Array.isArray(rawTasks) ? rawTasks : [])
  const tasks = board.tasks
  const running = new Set(runningMemberIds)
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const memo = new Map()
  const reachable = (id, stack) => {
    if (memo.has(id)) return memo.get(id)
    const task = byId.get(id)
    if (!task) return false
    if (task.status === 'completed') return true
    if (stack.has(id)) return false
    stack.add(id)
    let ok = true
    for (const dep of task.blockedBy || []) {
      if (!reachable(dep, stack)) { ok = false; break }
    }
    stack.delete(id)
    memo.set(id, ok)
    return ok
  }
  const ids = (list) => list.map((t) => t.id)
  return {
    dispatchable: ids(tasks.filter((t) => t.status === 'pending' && t.ready && !t.ownerId)),
    // 待 accept 是启发式：宿主没有显式验收回执，按 completed 且仍有 ownerId 推断队长尚未验收。
    awaitingAccept: ids(tasks.filter((t) => t.status === 'completed' && t.ownerId)),
    unattended: ids(tasks.filter((t) => t.status === 'in_progress' && !(t.ownerId && running.has(t.ownerId)))),
    allBlocked: board.ready === 0 && board.inProgress === 0 ? ids(tasks.filter((t) => t.status === 'pending' && t.blocked)) : [],
    unreachable: ids(tasks.filter((t) => t.status !== 'completed' && !reachable(t.id, new Set()))),
  }
}

/** 生成 team_hint；有成员在跑或清单为空返回 ''。 */
export function buildTeamHint(rawTasks, { membersRunning = false, runningMemberIds = [], maxIds = TEAM_HINT_MAX_IDS, maxBytes = TEAM_HINT_MAX_BYTES } = {}) {
  if (membersRunning || (Array.isArray(runningMemberIds) && runningMemberIds.length > 0)) return ''
  const cats = classifyTeamTasks(rawTasks, { runningMemberIds })
  const head = `${TEAM_HINT_OPEN}\n`
  const tail = `\n${TEAM_HINT_CLOSE}`
  const budget = maxBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8')
  let used = 0
  let bytes = 0
  const lines = []
  for (const [key, label] of CATEGORIES) {
    const list = cats[key]
    if (!list || list.length === 0) continue
    if (used >= maxIds) break
    const shown = []
    // 按整 id 装入当前行；放不下的 id 整个丢弃，不切出半个 id。
    for (const id of list) {
      if (used >= maxIds) break
      const candidate = [...shown, id]
      const more = candidate.length < list.length
      const line = `${label}(${list.length}): ${candidate.join(', ')}${more ? ' …' : ''}`
      const candidateBytes = bytes + (lines.length > 0 ? 1 : 0) + Buffer.byteLength(line, 'utf8')
      if (candidateBytes > budget) break
      shown.push(id)
      used += 1
    }
    if (shown.length > 0) {
      const more = shown.length < list.length
      const line = `${label}(${list.length}): ${shown.join(', ')}${more ? ' …' : ''}`
      bytes += (lines.length > 0 ? 1 : 0) + Buffer.byteLength(line, 'utf8')
      lines.push(line)
    }
  }
  if (lines.length === 0) return ''
  return `${head}${lines.join('\n')}${tail}`
}

/** 剥离回执里的旧 team_hint（含历史 [team_hint] 格式）；Wave 2 压缩接线用。 */
export function stripTeamHint(text) {
  return String(text ?? '')
    .replace(/\n?<team-hint>[\s\S]*?<\/team-hint>/gu, '')
    .replace(/\n?\[team_hint\][\s\S]*?\[\/team_hint\]/gu, '')
    .replace(/\s+$/u, '')
}

function isDescendantOfRoot(ctx, agent, rootId) {
  const header = agent?.session?.header
  if (!header) return false
  const nonRoot = Boolean(header.parentSession) || Number(header.delegationDepth) > 0 || Number(agent?.options?.subagentDepth) > 0
  if (!nonRoot) return false
  const agents = ctx?.get?.('agents')
  const list = typeof agents?.list === 'function' ? agents.list() : []
  const byId = new Map()
  for (const a of list) {
    const id = a?.id ?? a?.session?.header?.id
    if (id) byId.set(id, a)
  }
  let pid = header.parentSession
  const seen = new Set()
  for (let hop = 0; pid && !seen.has(pid) && hop < 16; hop += 1) {
    if (pid === rootId) return true
    seen.add(pid)
    const parent = byId.get(pid) ?? (typeof agents?.get === 'function' ? agents.get(pid) : undefined)
    const parentHeader = parent?.session?.header
    if (!parentHeader) break
    pid = parentHeader.parentSession
  }
  return false
}

/** 是否有本 root 小队的后代成员正在跑（只看 header.parentSession 链归到 rootAgent 的后代）。 */
export function anySquadMemberRunning(ctx, rootAgent) {
  try {
    const rootId = rootAgent?.session?.header?.id ?? rootAgent?.id
    if (!rootId) return false
    const agents = ctx?.get?.('agents')
    const list = typeof agents?.list === 'function' ? agents.list() : []
    return list.some((agent) => {
      const header = agent?.session?.header
      if (!header) return false
      if ((agent?.id ?? header.id) === rootId) return false
      if (!isDescendantOfRoot(ctx, agent, rootId)) return false
      // 与 board isRunning 读法对齐：显式 agent.running 布尔优先，其次 session.running，再退回 status。
      if (typeof agent.running === 'boolean') return agent.running
      if (typeof agent.session?.running === 'boolean') return agent.session.running
      if (typeof agent.status === 'string') return agent.status === 'running'
      return false
    })
  } catch { return false }
}

/** 读取根会话任务板。 */
export async function listRootTasks(ctx, rootAgent) {
  try {
    const teams = ctx?.get?.('agentTeams')
    if (!teams || typeof teams.listTasks !== 'function') return []
    const tasks = await teams.listTasks(rootAgent)
    return Array.isArray(tasks) ? tasks : []
  } catch { return [] }
}
