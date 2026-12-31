// types.d.ts — dsh-kt-rewind 对外契约类型（M1 宿主核心）。

export interface KtRewindCheckpointRecord {
  id: string
  short: number
  sessionId: string
  seq: number
  time: number
  kind: 'auto' | 'manual'
  preview: string
}

export interface KtRewindHiddenRange {
  startSeq: number
  endSeq: number
  markerSeq: number
  seqs?: number[]
  /** 压缩账目（可选；旧日志的隐藏区间没有该字段）。 */
  stats?: KtRewindCompactionStats
}

export type KtRewindCompactionMode = 'manual' | 'auto' | 'precompact-hit'

/** 一次压缩提交的账目（写入 hidden 区间，由压缩标记事件透传）。 */
export interface KtRewindCompactionStats {
  mode: KtRewindCompactionMode
  stepsSummarized: number
  tokensBefore: number
  tokensAfter?: number
  summaryTokens?: number
  durationMs: number
}

export type KtRewindSquadMemberStatus = 'running' | 'waiting' | 'done' | 'idle'
export type KtRewindSquadTaskStatus = 'pending' | 'in_progress' | 'completed'
export type KtRewindSquadMonitorStatus = 'stalled' | 'paused'

export interface KtRewindSquadMember {
  id: string
  name: string
  role: 'lead' | 'member'
  preset: string
  model: string
  status: KtRewindSquadMemberStatus
  taskId: string | null
  taskSubject: string | null
  taskStatus: KtRewindSquadTaskStatus | null
  recentAt: number | null
  monitorStatus?: KtRewindSquadMonitorStatus | null
}

export interface KtRewindSquadBlocker {
  id: string
  status: KtRewindSquadTaskStatus | null
  subject: string
}

export interface KtRewindSquadTask {
  id: string
  subject: string
  description: string
  status: KtRewindSquadTaskStatus
  ownerId: string | null
  ownerName: string | null
  blockedBy: string[]
  blockers: KtRewindSquadBlocker[]
  ready: boolean
  blocked: boolean
  writeScopes: string[]
  writeScopeWarnings: string[]
}

export interface KtRewindSquadBoard {
  total: number
  pending: number
  inProgress: number
  completed: number
  ready: number
  blocked: number
  tasks: KtRewindSquadTask[]
}

export interface KtRewindSquadLedgerEntry {
  id: string
  ts: string | null
  task: string | null
  command: string
  exitCode: number
  passed: boolean
  cwd: string
  fingerprint: string
  scope: string[]
  actor: string | null
}

/** projection.squad 的小队只读快照（无小队运行时缺省）。 */
export interface KtRewindSquadSnapshot {
  version: 1
  rootSessionId: string
  rootTitle: string
  updatedAt: number
  members: KtRewindSquadMember[]
  board: KtRewindSquadBoard
  ledger: KtRewindSquadLedgerEntry[]
}

export interface KtRewindHandoffHint {
  to: string
  title: string
  seq: number
  time: number
  open: boolean
}

export interface KtRewindProjectionView {
  version: 1
  hidden: KtRewindHiddenRange[]
  handoff?: KtRewindHandoffHint
  squad?: KtRewindSquadSnapshot
}

export interface KtRewindArchiveEntry {
  id: string
  sessionId: string
  checkpointShort: number
  startSeq: number
  endSeq: number
  affected: number
  markerSeq: number
  createdAt: number
  file: string
  bytes: number
  undone: boolean
  undoneAt?: number
  restoredSeqs?: number[]
}

export interface KtRewindConfig {
  enabled?: boolean
  confirmVia?: 'auto' | 'userQuestions' | 'approval'
  maxArchives?: number
  maxArchiveBytes?: number
  dataDir?: string
  handoffEnabled?: boolean
  handoffMaxBytes?: number
  handoffAutoOpen?: boolean
  /** 打开交接对话框时后台预写草稿（默认 false）。 */
  handoffDialogPrebuild?: boolean
  tidyArchiveAfterDays?: number
  tidyDeleteAfterDays?: number
  tidyTrashRetentionDays?: number
  tidyAutoArchive?: boolean
  tidyAutoDelete?: boolean
  tidyCheckIntervalMinutes?: number
  goCliPath?: string
  /** 由插件接管宿主原生压缩（默认 false）。 */
  compactReplaceNative?: boolean
  /** 上下文占用达到该百分比即自动压缩，整数 0–99（默认 0 = 沿用内置 80% 阈值）。 */
  compactThresholdPercent?: number
  compactThresholdTokens?: number
  /** 自动裁剪旧工具结果（默认 true）。 */
  autoPruneToolResults?: boolean
  /** 工具结果裁剪保留的最近条数，整数 1–500（默认 100）。 */
  toolPruneKeepRecent?: number
  /** 压缩后保留的尾部原文 token 数，整数 2000–200000（默认 20000）。 */
  compactKeepTokens?: number
  /** 压缩规则块预算 token 数，整数 2000–64000（默认 16000）。 */
  pressureWarnSteps?: boolean
  pressureWarnImages?: boolean
  pressureWarnTokens?: boolean
  /** 压缩摘要单批 token 上限，整数 10000–200000（默认 80000）。 */
  compactSummaryBatchTokens?: number
  /** 压缩在后台执行（默认 true）。 */
  precompactBackground?: boolean
  /** 交接正文预写（默认 false）。 */
  handoffPrebuild?: boolean
  /** 工具结果裁剪保留的最近 token 数，整数 1000–50000（默认 15000）。 */
  toolPruneKeepTokens?: number
  /** 工具结果裁剪的最小可裁剪 token 数，整数 1000–50000（默认 8000）。 */
  toolPruneMinPruneTokens?: number
  /** 小队模式（默认 true）。 */
  squadModeEnabled?: boolean
  /** Monitor 防卡死定时巡检（默认 true）。 */
  squadMonitorEnabled?: boolean
  /** 成员认领后无任务板/会话活动达到该分钟数即标记 stalled，整数 1–1440（默认 10）。 */
  squadStallMinutes?: number
  /** Monitor 巡检间隔分钟数，整数 1–60（默认 1）。 */
  squadMonitorIntervalMinutes?: number
  /** 任务类型 → provider/model/effort 场景表（JSON 字符串，默认空 = 仅用内置场景）。 */
  squadModelScenarios?: string
  directorRecoveryEnabled?: boolean
  /** 子 agent 模型白名单实时同步模式（默认 off；mirror / prune-only 需显式开启）。 */
  subagentModelSync?: 'off' | 'mirror' | 'prune-only'
}

export interface KtRewindHandoffResult {
  ok: boolean
  sessionId?: string
  title?: string
  deferredPrompt?: boolean
  draftText?: string
  warning?: string
  error?: string
}

export interface KtRewindJsonResult {
  ok: boolean
  json?: string
  error?: string
}

export interface KtHandoffToolResult {
  ok: boolean
  error?: string
  session_id?: string
  title?: string
  started?: boolean
  warning?: string
}
