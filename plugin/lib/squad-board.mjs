// lib/squad-board.mjs — 小队 Live board 只读快照：投影 wire schema + 纯构建函数。
//
// 快照由宿主在小队根会话上记录为 plugin:kt-rewind/squad（ignorable 仅日志记录），
// 投影折叠为 { squad } 字段，重启回放不丢。无小队时 projection 不写该字段。

import { z } from 'zod'

const nonNegativeInt = z.number().int().nonnegative()

/** 成员上限（含队长）。 */
export const SQUAD_MAX_MEMBERS = 24
/** 任务板保留的任务上限。 */
export const SQUAD_MAX_TASKS = 100
/** 台账保留的最近记录条数。 */
export const SQUAD_MAX_LEDGER = 20

export const SQUAD_MEMBER_STATUSES = /** @type {const} */ (['running', 'waiting', 'done', 'idle'])
export const SQUAD_TASK_STATUSES = /** @type {const} */ (['pending', 'in_progress', 'completed'])

const memberStatusSchema = z.enum(SQUAD_MEMBER_STATUSES)
const taskStatusSchema = z.enum(SQUAD_TASK_STATUSES)
const nullableTaskStatusSchema = taskStatusSchema.nullable()

/** 小队成员（队长或子代理）。 */
export const squadMemberSchema = z.object({
  id: z.string().min(1).max(160),
  name: z.string().max(80),
  role: z.enum(['lead', 'member']),
  preset: z.string().max(80),
  model: z.string().max(160),
  status: memberStatusSchema,
  taskId: z.string().max(80).nullable(),
  taskSubject: z.string().max(200).nullable(),
  taskStatus: nullableTaskStatusSchema,
  recentAt: nonNegativeInt.nullable(),
  monitorStatus: z.enum(['stalled', 'paused']).nullable().optional(),
})

/** 任务阻塞项（指向被依赖任务）。 */
export const squadBlockerSchema = z.object({
  id: z.string().min(1).max(80),
  status: nullableTaskStatusSchema,
  subject: z.string().max(200),
})

/** 任务板上的单个任务视图。 */
export const squadTaskSchema = z.object({
  id: z.string().min(1).max(80),
  subject: z.string().max(200),
  description: z.string().max(500),
  status: taskStatusSchema,
  ownerId: z.string().max(160).nullable(),
  ownerName: z.string().max(120).nullable(),
  blockedBy: z.array(z.string().max(80)).max(50),
  blockers: z.array(squadBlockerSchema).max(50),
  ready: z.boolean(),
  blocked: z.boolean(),
  writeScopes: z.array(z.string().max(160)).max(20),
  writeScopeWarnings: z.array(z.string().max(160)).max(20),
})

/** 任务板摘要 + 任务列表。 */
export const squadBoardSchema = z.object({
  total: nonNegativeInt,
  pending: nonNegativeInt,
  inProgress: nonNegativeInt,
  completed: nonNegativeInt,
  ready: nonNegativeInt,
  blocked: nonNegativeInt,
  tasks: z.array(squadTaskSchema).max(SQUAD_MAX_TASKS),
})

/** 台账最近一条验证记录。 */
export const squadLedgerEntrySchema = z.object({
  id: z.string().min(1).max(80),
  ts: z.string().max(64).nullable(),
  task: z.string().max(80).nullable(),
  command: z.string().max(240),
  exitCode: z.number().int(),
  passed: z.boolean(),
  cwd: z.string().max(240),
  fingerprint: z.string().max(128),
  scope: z.array(z.string().max(160)).max(20),
  actor: z.string().max(120).nullable(),
})

/** projection.squad 的完整 wire/state 快照。 */
export const squadSnapshotSchema = z.object({
  version: z.literal(1),
  rootSessionId: z.string().min(1).max(160),
  rootTitle: z.string().max(160),
  updatedAt: nonNegativeInt,
  members: z.array(squadMemberSchema).max(SQUAD_MAX_MEMBERS),
  board: squadBoardSchema,
  ledger: z.array(squadLedgerEntrySchema).max(SQUAD_MAX_LEDGER),
})

/** @param {unknown} value @param {number} max */
export function clipText(value, max) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, max)
}

/** @param {unknown} value @returns {string | null} */
function nullableText(value, max) {
  if (value === undefined || value === null) return null
  const text = clipText(value, max)
  return text === '' ? null : text
}

/** @param {unknown} value @returns {number | null} */
function finiteTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null
}

/** @param {unknown} value @returns {string[]} */
function stringList(value) {
  return Array.isArray(value) ? value.map(item => clipText(item, 160)).filter(Boolean) : []
}

/** @param {unknown} rawWarnings @returns {string[]} */
function warningList(rawWarnings) {
  if (!Array.isArray(rawWarnings)) return []
  return rawWarnings.map((item) => {
    if (typeof item === 'string') return clipText(item, 160)
    if (item && typeof item === 'object') return clipText(item.message ?? item.reason ?? JSON.stringify(item), 160)
    return clipText(item, 160)
  }).filter(Boolean).slice(0, 20)
}

/**
 * 把原始任务（agentTeam 投影视图或 team/task 事件 task）归一为只读任务板视图。
 * 就绪/阻塞按 blockedBy 依赖实时重算，不信任上游的 ready 字段。
 * @param {any[]} rawTasks
 * @returns {z.infer<typeof squadBoardSchema>}
 */
export function projectSquadBoard(rawTasks) {
  const list = Array.isArray(rawTasks) ? rawTasks : []
  const base = []
  const seen = new Set()
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const id = clipText(raw.id, 80)
    if (id === '' || seen.has(id)) continue
    if (raw.status === 'deleted') continue
    const status = SQUAD_TASK_STATUSES.includes(raw.status) ? raw.status : 'pending'
    seen.add(id)
    const blockedBy = Array.isArray(raw.blockedBy)
      ? [...new Set(raw.blockedBy.map(item => clipText(item, 80)).filter(Boolean))].slice(0, 50)
      : []
    base.push({
      id,
      subject: clipText(raw.subject, 200) || id,
      description: clipText(raw.description, 500),
      status,
      ownerId: nullableText(raw.ownerId, 160),
      ownerName: nullableText(raw.ownerName, 120),
      blockedBy,
      writeScopes: stringList(raw.writeScopes).slice(0, 20),
      writeScopeWarnings: warningList(raw.writeScopeWarnings),
    })
  }
  const byId = new Map(base.map(task => [task.id, task]))
  const tasks = base.map((task) => {
    const blockers = task.blockedBy.map((blockerId) => {
      const target = byId.get(blockerId)
      return {
        id: blockerId,
        status: target ? target.status : null,
        subject: target ? target.subject : '',
      }
    })
    const blocked = task.status !== 'completed' && blockers.some(blocker => blocker.status !== 'completed')
    return {
      ...task,
      blockers,
      blocked,
      ready: task.status === 'pending' && !blocked,
    }
  })
  const summary = {
    total: tasks.length,
    pending: tasks.filter(task => task.status === 'pending').length,
    inProgress: tasks.filter(task => task.status === 'in_progress').length,
    completed: tasks.filter(task => task.status === 'completed').length,
    ready: tasks.filter(task => task.ready).length,
    blocked: tasks.filter(task => task.blocked).length,
  }
  return { ...summary, tasks: tasks.slice(0, SQUAD_MAX_TASKS) }
}

/**
 * 从 team/task 会话事件折叠任务板（agentTeam 投影不可用时的持久化回退）。
 * @param {any[]} events
 * @returns {any[]}
 */
export function foldTeamTasks(events) {
  const byId = new Map()
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'team/task' || !event.data || typeof event.data !== 'object') continue
    const task = event.data.task
    if (!task || typeof task !== 'object' || typeof task.id !== 'string' || task.id === '') continue
    if (task.status === 'deleted') byId.delete(task.id)
    else byId.set(task.id, task)
  }
  return [...byId.values()]
}

/**
 * 从 subagent/catalog 会话事件折叠直属成员（subagentCatalog 投影不可用时的回退）。
 * @param {any[]} events
 * @returns {{ id: string, name?: string, label?: string, mode?: string, createdAt?: number }[]}
 */
export function foldCatalogEntries(events) {
  const entries = []
  const seen = new Set()
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'subagent/catalog' || !event.data || typeof event.data !== 'object') continue
    const data = event.data
    const id = typeof data.childId === 'string' ? data.childId : ''
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    entries.push({
      id,
      name: typeof data.name === 'string' ? data.name : undefined,
      label: typeof data.label === 'string' ? data.label : undefined,
      mode: typeof data.mode === 'string' ? data.mode : undefined,
      createdAt: finiteTime(data.childCreatedAt) ?? undefined,
    })
  }
  return entries
}

/**
 * 归一最近台账记录（输入按时间正序；输出最新在前，最多 SQUAD_MAX_LEDGER 条）。
 * @param {any[]} rawEntries
 * @returns {z.infer<typeof squadLedgerEntrySchema>[]}
 */
export function normalizeLedgerEntries(rawEntries) {
  const list = Array.isArray(rawEntries) ? rawEntries : []
  const normalized = []
  for (let index = 0; index < list.length; index += 1) {
    const raw = list[index]
    if (!raw || typeof raw !== 'object') continue
    const exitCode = Number.isFinite(Number(raw.exitCode)) ? Math.trunc(Number(raw.exitCode)) : 1
    const rawScope = Array.isArray(raw.scope) ? raw.scope : (typeof raw.scope === 'string' && raw.scope !== '' ? raw.scope.split(',') : [])
    let ts = null
    if (typeof raw.ts === 'string' && raw.ts.trim() !== '') ts = clipText(raw.ts, 64)
    else if (typeof raw.ts === 'number' && Number.isFinite(raw.ts)) ts = new Date(raw.ts).toISOString()
    normalized.push({
      id: clipText(raw.id, 80) || `ledger-${index + 1}`,
      ts,
      task: nullableText(raw.task, 80),
      command: clipText(raw.command, 240) || '(未记录命令)',
      exitCode,
      passed: exitCode === 0,
      cwd: clipText(raw.cwd, 240),
      fingerprint: clipText(raw.fingerprint, 128),
      scope: rawScope.map(item => clipText(item, 160)).filter(Boolean).slice(0, 20),
      actor: nullableText(raw.actor, 120),
    })
  }
  return normalized.slice(-SQUAD_MAX_LEDGER).reverse()
}

/**
 * 构建一份完整的 projection.squad 快照。纯函数，输入缺失时安全降级。
 * @param {{
 *   root?: { id?: string, name?: string, title?: string, preset?: string, model?: string, running?: boolean, recentAt?: number | null },
 *   members?: { id?: string, name?: string, role?: string, preset?: string, model?: string, running?: boolean, recentAt?: number | null }[],
 *   tasks?: any[],
 *   ledgerEntries?: any[],
 *   now?: number,
 * }} [input]
 * @returns {z.infer<typeof squadSnapshotSchema>}
 */
export function buildSquadSnapshot(input = {}) {
  const now = finiteTime(input.now) ?? Date.now()
  const board = projectSquadBoard(input.tasks ?? [])
  const root = input.root && typeof input.root === 'object' ? input.root : {}
  const rootId = clipText(root.id, 160)
  const rawMembers = []
  if (rootId !== '') {
    rawMembers.push({
      id: rootId,
      name: clipText(root.name, 80) || '队长',
      role: 'lead',
      preset: clipText(root.preset, 80) || 'squad',
      model: clipText(root.model, 160),
      running: root.running === true,
      recentAt: finiteTime(root.recentAt),
    })
  }
  for (const raw of Array.isArray(input.members) ? input.members : []) {
    if (!raw || typeof raw !== 'object') continue
    rawMembers.push({
      id: clipText(raw.id, 160),
      name: clipText(raw.name, 80),
      role: raw.role === 'lead' ? 'lead' : 'member',
      preset: clipText(raw.preset, 80),
      model: clipText(raw.model, 160),
      running: raw.running === true,
      recentAt: finiteTime(raw.recentAt),
    })
  }
  const claimedTasks = new Map()
  const monitorStates = input.monitorStates && typeof input.monitorStates === 'object' ? input.monitorStates : {}
  for (const raw of rawMembers) {
    const state = monitorStates[raw.id]
    if (!state || typeof state !== 'object') continue
    if (state.paused) raw.monitorStatus = 'paused'
    else if (state.stalled) raw.monitorStatus = 'stalled'
  }
  for (const task of board.tasks) {
    if (!task.ownerId) continue
    const list = claimedTasks.get(task.ownerId) ?? []
    list.push(task)
    claimedTasks.set(task.ownerId, list)
  }
  const members = []
  const seen = new Set()
  for (const raw of rawMembers) {
    if (raw.id === '' || seen.has(raw.id) || members.length >= SQUAD_MAX_MEMBERS) continue
    seen.add(raw.id)
    const claimed = claimedTasks.get(raw.id) ?? []
    const primary = claimed.find(task => task.status === 'in_progress')
      ?? claimed.find(task => task.status === 'pending')
      ?? claimed[0]
    let status
    if (raw.running) status = 'running'
    else if (primary && primary.status === 'completed') status = 'done'
    else if (primary && (primary.status === 'in_progress' || primary.status === 'pending')) status = 'waiting'
    else status = 'idle'
    members.push({
      id: raw.id,
      name: raw.name || (raw.role === 'lead' ? '队长' : raw.id.slice(0, 12)),
      role: raw.role,
      preset: raw.preset,
      model: raw.model,
      status,
      taskId: primary ? primary.id : null,
      taskSubject: primary ? primary.subject : null,
      taskStatus: primary ? primary.status : null,
      recentAt: raw.recentAt,
      ...(raw.monitorStatus ? { monitorStatus: raw.monitorStatus } : {}),
    })
  }
  return squadSnapshotSchema.parse({
    version: 1,
    rootSessionId: rootId || 'unknown',
    rootTitle: clipText(root.title ?? root.name, 160),
    updatedAt: now,
    members,
    board,
    ledger: normalizeLedgerEntries(input.ledgerEntries ?? []),
  })
}
