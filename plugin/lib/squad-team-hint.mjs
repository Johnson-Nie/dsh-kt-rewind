// lib/squad-team-hint.mjs — #47 回执 team_hint：回执投递且无成员在跑时，按任务板生成确定性下一步清单。
// 五类：可派发 / 待 accept / 无人跑 / 全堵（仅无 ready 且无 in_progress 时报）/ 永不可达。
// 上限 8 个 id、总字节 1KiB；压缩时用 stripTeamHint 剥离旧 hint（Wave 2 接线）。
import { projectSquadBoard } from './squad-board.mjs'
import { sliceUtf8 } from './squad-receipt.mjs'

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

/** 五类判定（纯函数）。runningMemberIds 用于判断 in_progress 任务是否真有人跑。 */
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
    awaitingAccept: ids(tasks.filter((t) => t.status === 'completed' && t.ownerId)),
    unattended: ids(tasks.filter((t) => t.status === 'in_progress' && !(t.ownerId && running.has(t.ownerId)))),
    allBlocked: board.ready === 0 && board.inProgress === 0 ? ids(tasks.filter((t) => t.status === 'pending' && t.blocked)) : [],
    unreachable: ids(tasks.filter((t) => t.status !== 'completed' && !reachable(t.id, new Set()))),
  }
}

/** 生成 team_hint 文本；有成员在跑或清单为空时返回 ''。 */
export function buildTeamHint(rawTasks, { membersRunning = false, runningMemberIds = [], maxIds = TEAM_HINT_MAX_IDS, maxBytes = TEAM_HINT_MAX_BYTES } = {}) {
  if (membersRunning || (Array.isArray(runningMemberIds) && runningMemberIds.length > 0)) return ''
  const cats = classifyTeamTasks(rawTasks, { runningMemberIds })
  let used = 0
  const lines = []
  for (const [key, label] of CATEGORIES) {
    const list = cats[key]
    if (!list || list.length === 0) continue
    const shown = []
    for (const id of list) {
      if (used >= maxIds) break
      shown.push(id)
      used += 1
    }
    if (shown.length > 0) lines.push(`${label}(${list.length}): ${shown.join(', ')}${shown.length < list.length ? ' …' : ''}`)
  }
  if (lines.length === 0) return ''
  const head = `${TEAM_HINT_OPEN}\n`
  const tail = `\n${TEAM_HINT_CLOSE}`
  const body = lines.join('\n')
  const budget = maxBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8')
  const clipped = Buffer.byteLength(body, 'utf8') <= budget ? body : sliceUtf8(body, budget)
  return `${head}${clipped}${tail}`
}

/** 剥离回执里的旧 team_hint（含历史 [team_hint] 格式）。 */
export function stripTeamHint(text) {
  return String(text ?? '')
    .replace(/\n?<team-hint>[\s\S]*?<\/team-hint>/gu, '')
    .replace(/\n?\[team_hint\][\s\S]*?\[\/team_hint\]/gu, '')
    .replace(/\s+$/u, '')
}

/** 是否有小队成员（非根子代理）正在跑。 */
export function anySquadMemberRunning(ctx) {
  try {
    const agents = ctx?.get?.('agents')
    const list = typeof agents?.list === 'function' ? agents.list() : []
    return list.some((agent) => {
      const header = agent?.session?.header
      if (!header) return false
      const nonRoot = Boolean(header.parentSession) || Number(header.delegationDepth) > 0 || Number(agent?.options?.subagentDepth) > 0
      if (!nonRoot) return false
      if (typeof agent.running === 'boolean') return agent.running
      if (typeof agent.status === 'string') return agent.status === 'running'
      return false
    })
  } catch { return false }
}

/** 读取根会话任务板（供回执拼 hint）。 */
export async function listRootTasks(ctx, rootAgent) {
  try {
    const teams = ctx?.get?.('agentTeams')
    if (!teams || typeof teams.listTasks !== 'function') return []
    const tasks = await teams.listTasks(rootAgent)
    return Array.isArray(tasks) ? tasks : []
  } catch { return [] }
}
