// 编译期类型契约测试：只被 `npm run typecheck`（tsc -p tsconfig.json）检查，不进入运行时测试。
// 覆盖小队配置字段、hidden[].stats 与 projection.squad；若声明缺失或类型漂移，tsc 会在此报错。

import type {
  KtRewindCompactionMode,
  KtRewindCompactionStats,
  KtRewindConfig,
  KtRewindHiddenRange,
  KtRewindProjectionView,
  KtRewindSquadBoard,
  KtRewindSquadLedgerEntry,
  KtRewindSquadMember,
  KtRewindSquadMonitorStatus,
  KtRewindSquadSnapshot,
  KtRewindSquadTask,
  KtRewindSquadTaskStatus,
} from '../types.js'

const config: KtRewindConfig = {
  squadModeEnabled: true,
  squadMonitorEnabled: false,
  squadStallMinutes: 10,
  squadMonitorIntervalMinutes: 1,
  squadModelScenarios: '{"verify":{"provider":"p","model":"m"}}',
}

const stallMinutes: KtRewindConfig['squadStallMinutes'] = 10
const intervalMinutes: KtRewindConfig['squadMonitorIntervalMinutes'] = 1
const monitorEnabled: KtRewindConfig['squadMonitorEnabled'] = true
const scenarios: KtRewindConfig['squadModelScenarios'] = ''

// @ts-expect-error squadStallMinutes 是 number，不是 string
const badStallMinutes: KtRewindConfig['squadStallMinutes'] = '10'
// @ts-expect-error squadMonitorIntervalMinutes 是 number，不是 string
const badIntervalMinutes: KtRewindConfig['squadMonitorIntervalMinutes'] = '1'
// @ts-expect-error squadMonitorEnabled 是 boolean，不是 string
const badMonitorEnabled: KtRewindConfig['squadMonitorEnabled'] = 'true'
// @ts-expect-error squadModelScenarios 是 string，不是 number
const badScenarios: KtRewindConfig['squadModelScenarios'] = 1

const stats: KtRewindCompactionStats = {
  mode: 'manual',
  stepsSummarized: 4,
  tokensBefore: 1000,
  tokensAfter: 800,
  summaryTokens: 120,
  durationMs: 42,
}
const mode: KtRewindCompactionMode = 'precompact-hit'
const rangeWithStats: KtRewindHiddenRange = { startSeq: 1, endSeq: 3, markerSeq: 4, stats }
const legacyRange: KtRewindHiddenRange = { startSeq: 1, endSeq: 3, markerSeq: 4 }
const rangeStats: KtRewindHiddenRange['stats'] = { mode: 'auto', stepsSummarized: 1, tokensBefore: 10, durationMs: 1 }
const rangeMode: NonNullable<KtRewindHiddenRange['stats']>['mode'] = mode

// @ts-expect-error mode 只允许 manual | auto | precompact-hit
const badMode: KtRewindHiddenRange['stats'] = { mode: 'other', stepsSummarized: 1, tokensBefore: 10, durationMs: 1 }
// @ts-expect-error tokensBefore 是 number
const badStats: KtRewindHiddenRange['stats'] = { mode: 'manual', stepsSummarized: 1, tokensBefore: '10', durationMs: 1 }

const member: KtRewindSquadMember = {
  id: 'lead',
  name: '队长',
  role: 'lead',
  preset: 'squad',
  model: 'm',
  status: 'running',
  taskId: null,
  taskSubject: null,
  taskStatus: 'in_progress',
  recentAt: 1,
  monitorStatus: 'stalled',
}
const monitorStatus: KtRewindSquadMonitorStatus | null | undefined = member.monitorStatus
const taskStatus: KtRewindSquadTaskStatus = 'pending'
const task: KtRewindSquadTask = {
  id: 't1',
  subject: 's',
  description: 'd',
  status: taskStatus,
  ownerId: null,
  ownerName: null,
  blockedBy: [],
  blockers: [{ id: 't0', status: null, subject: 'dep' }],
  ready: true,
  blocked: false,
  writeScopes: ['plugin/types.d.ts'],
  writeScopeWarnings: [],
}
const board: KtRewindSquadBoard = {
  total: 1,
  pending: 1,
  inProgress: 0,
  completed: 0,
  ready: 1,
  blocked: 0,
  tasks: [task],
}
const ledger: KtRewindSquadLedgerEntry = {
  id: 'l1',
  ts: null,
  task: null,
  command: 'npm run typecheck',
  exitCode: 0,
  passed: true,
  cwd: 'plugin',
  fingerprint: 'fp',
  scope: [],
  actor: null,
}
const squad: KtRewindSquadSnapshot = {
  version: 1,
  rootSessionId: 'root',
  rootTitle: 'title',
  updatedAt: 1,
  members: [member],
  board,
  ledger: [ledger],
}
const viewWithSquad: KtRewindProjectionView = { version: 1, hidden: [rangeWithStats, legacyRange], squad }
const viewWithoutSquad: KtRewindProjectionView = { version: 1, hidden: [] }
const viewSquad: KtRewindProjectionView['squad'] = squad

// @ts-expect-error 成员状态只允许 running | waiting | done | idle
const badMember: KtRewindSquadMember = { ...member, status: 'busy' }
// @ts-expect-error monitorStatus 只允许 stalled | paused | null
const badMonitor: KtRewindSquadMember = { ...member, monitorStatus: 'paused2' }
// @ts-expect-error ownerId 允许 string | null，不允许 undefined
const badTask: KtRewindSquadTask = { ...task, ownerId: undefined }

// 防止未使用变量在严格检查下被误删（tsconfig 未启用 noUnusedLocals，仅作显式消费）。
export const typeContract = {
  config,
  stallMinutes,
  intervalMinutes,
  monitorEnabled,
  scenarios,
  badStallMinutes,
  badIntervalMinutes,
  badMonitorEnabled,
  badScenarios,
  rangeStats,
  rangeMode,
  badMode,
  badStats,
  monitorStatus,
  viewWithSquad,
  viewWithoutSquad,
  viewSquad,
  badMember,
  badMonitor,
  badTask,
} as const
