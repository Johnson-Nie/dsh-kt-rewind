// lib/squad-monitor.mjs — 小队 Monitor：防卡死（stalled）与 provider 配额暂停（paused）。
//
// Host 层单定时器（同 tidy checkInterval 模式）：按 squadMonitorIntervalMinutes 周期扫描活小队，
// 只看成员（非根）认领的 in_progress 任务：
// - 任务板活动（task.updatedAt）与会话活动（session/event 时间）都超过 squadStallMinutes 分钟 → 标记 stalled：
//   在任务描述追加留痕（任务板可见）并 followup 通知队长（队长决定催办/换模型重派）。
// - provider 配额/限流类错误（agent/error）→ 成员标记 paused，任务描述留痕并通知队长决定换模型重派；
//   成员恢复活动（新会话事件或任务 revision 变化）后自动解除暂停。
// 两者都在同一卡死阈值窗口内只告警一次，避免刷屏。

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { appendTraceToBoard, formatBoardTrace, pickMemberTraceTask } from './squad-board-trace.mjs'
import { SQUAD_PRESET_ID } from './squad-preset.mjs'
import { isSquadDescendant } from './squad-mode.mjs'
import { lastAssistantText } from './squad-receipt.mjs'
import { parseMemberStatusLine } from './squad-status.mjs'
import { ackSteer, formatNotDelivered, listUndelivered } from './squad-steer-ledger.mjs'

const QUOTA_ERROR_PATTERN = /(?:\b429\b|\b402\b|insufficient[_\s-]?quota|quota(?:[_\s-]?(?:exceeded|exhausted|limit))?|exceeded your current quota|rate[_\s-]?limit(?:ed|error)?|too many requests|resource[_\s-]?exhausted|billing|credit balance|payment required|insufficient[_\s-]?balance|usage limit|配额|限流|额度(?:用尽|不足|超限)|余额不足)/i

function messageOf(error) {
  return error instanceof Error ? error.message : String(error ?? '')
}

/** 从错误对象/文本提取摘要（最多沿 cause 链 4 层），供留痕与通知。 */
export function summarizeQuotaError(error) {
  const parts = []
  let current = error
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth++) {
    const text = typeof current === 'string' ? current : messageOf(current)
    if (text && !parts.includes(text)) parts.push(text)
    const meta = typeof current === 'object' ? current : null
    for (const key of ['code', 'status', 'type']) {
      const value = meta?.[key]
      if ((typeof value === 'string' || typeof value === 'number') && value !== '' && !parts.some((p) => p.includes(String(value)))) {
        parts.push(`${key}=${value}`)
      }
    }
    if (typeof current === 'object' && current?.cause) current = current.cause
    else if (typeof current === 'object' && current?.error && current.error !== current) current = current.error
    else break
  }
  const summary = parts.join(' | ').replace(/\s+/g, ' ').trim()
  return summary.length > 240 ? `${summary.slice(0, 237)}...` : summary
}

/** 判断错误是否属于 provider 配额/限流类（而非普通网络或参数错误）。 */
export function isQuotaError(error) {
  if (error === undefined || error === null) return false
  return QUOTA_ERROR_PATTERN.test(summarizeQuotaError(error))
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function memberDisplayName(agent, task) {
  try {
    if (task?.ownerName) return task.ownerName
    const name = agent?.name ?? agent?.session?.header?.name ?? agent?.session?.header?.agentName
    if (typeof name === 'string' && name) return name
  } catch { /* fallthrough */ }
  return String(agent?.id ?? task?.ownerName ?? task?.ownerId ?? '成员')
}

/**
 * @param {object} deps
 * @param {object} deps.ctx - Host 根上下文。
 * @param {() => Record<string, any>} [deps.getLive] - 读取活配置（squadMonitorEnabled/squadStallMinutes/squadMonitorIntervalMinutes）。
 * @param {(message: string) => void} [deps.warn]
 * @param {() => number} [deps.now]
 * @param {(fn: () => void, ms: number) => any} [deps.setIntervalFn]
 * @param {(timer: any) => void} [deps.clearIntervalFn]
 */
export function createSquadMonitor({ ctx, getLive, warn, dataDirOf, now = () => Date.now(), setIntervalFn, clearIntervalFn } = {}) {
  const logWarn = typeof warn === 'function' ? warn : () => {}
  const toWarn = (message) => {
    try { logWarn(message) } catch { /* ignore */ }
    try { ctx?.logger?.warn?.(message) } catch { /* ignore */ }
  }
  const schedule = setIntervalFn || ((fn, ms) => {
    const timer = setInterval(fn, ms)
    if (typeof timer?.unref === 'function') timer.unref()
    return timer
  })
  const unschedule = clearIntervalFn || ((timer) => clearInterval(timer))

  let timer = null
  let scheduledMs = 0
  let started = false
  let disposed = false
  /** @type {Map<string, number>} 最近一次会话事件时间（ms）。 */
  const lastSessionActivity = new Map()
  /** @type {Map<string, any>} member sessionId → { paused?, stalled? } */
  const memberStates = new Map()
  /** @type {Map<string, { ids: Set<string>|null, ready: Promise<void>, startedAt: number }>} memberId → 本次 run 开始时的已完成任务基线 */
  const runBaselines = new Map()

  const liveConfig = () => {
    try { return (typeof getLive === 'function' ? getLive() : undefined) || {} } catch { return {} }
  }
  const isActive = () => {
    const cfg = liveConfig()
    if (disposed) return false
    if (cfg.squadMonitorEnabled === false) return false
    if (cfg.squadModeEnabled === false) return false
    return true
  }
  const intervalMs = () => clampInt(liveConfig().squadMonitorIntervalMinutes, 1, 60, 1) * 60_000
  const stallMs = () => clampInt(liveConfig().squadStallMinutes, 1, 1440, 10) * 60_000

  function recordActivity(sessionId, at = now()) {
    if (typeof sessionId !== 'string' || !sessionId) return
    const prev = lastSessionActivity.get(sessionId) || 0
    if (at > prev) lastSessionActivity.set(sessionId, at)
  }

  function liveAgents() {
    try {
      const list = ctx?.get?.('agents')?.list?.()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  function resolveRootAgent(agent, agents = liveAgents()) {
    try {
      const direct = ctx?.get?.('subagents')?.rootOf?.(agent)
      if (direct && direct.id) return direct
      if (typeof direct === 'string') return agents.find((a) => a?.id === direct)
    } catch { /* fallback to walk */ }
    let current = agent
    const seen = new Set()
    for (let hop = 0; hop < 16 && current?.session?.header?.parentSession; hop++) {
      const parentId = current.session.header.parentSession
      if (seen.has(parentId)) break
      seen.add(parentId)
      const parent = agents.find((a) => a?.id === parentId || a?.session?.header?.id === parentId)
      if (!parent) break
      current = parent
    }
    return current
  }

  async function notifyLead(rootAgent, text) {
    if (!rootAgent || typeof rootAgent.followup !== 'function') {
      toWarn('squad-monitor: 队长会话不可用，无法通知队长')
      return false
    }
    try {
      // 插件通知来源：latestUserTextOf/isRealUserEvent 只认 kind==='user'，不污染语言锚点与 turn 状态。
      const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin:kt-rewind-notice' } })
      await rootAgent.followup(message)
      return true
    } catch (error) {
      toWarn(`squad-monitor: 通知队长失败：${messageOf(error)}`)
      return false
    }
  }

  /** 快照成员 run 开始时任务板上已完成任务 id（只用于识别「本次 run 新完成」的任务）。 */
  async function snapshotCompletedBaseline(agent, memberId) {
    let ids = null
    try {
      const teams = ctx?.get?.('agentTeams')
      const root = resolveRootAgent(agent, liveAgents())
      if (teams && typeof teams.listTasks === 'function' && root) {
        const tasks = await teams.listTasks(root)
        ids = new Set((tasks || []).filter((t) => t && t.status === 'completed' && t.ownerId === memberId).map((t) => t.id))
      }
    } catch (error) {
      toWarn(`squad-monitor: 读取成员 ${memberId} run 开始基线失败：${messageOf(error)}`)
    }
    return ids
  }

  /** 成员 run 开始（agent/status 非 idle 状态）：同步登记基线占位并异步快照已完成任务。 */
  function beginMemberRun(agent) {
    const memberId = agent?.id
    if (!memberId) return
    let descendant = false
    try { descendant = isSquadDescendant(ctx, agent) } catch { descendant = false }
    if (!descendant) return
    const record = { ids: null, startedAt: now(), ready: null }
    record.ready = snapshotCompletedBaseline(agent, memberId).then((ids) => { record.ids = ids })
    runBaselines.set(memberId, record)
  }

  function memberLabel(task, agents) {
    if (task?.ownerName) return task.ownerName
    const agent = agents.find((a) => a?.id === task?.ownerId)
    return memberDisplayName(agent, task)
  }

  /** 周期性扫描一次。返回本次新标记的 stalled/paused 列表，便于测试与诊断。 */
  async function scan(at = now()) {
    const result = { checkedAt: at, stalled: [], paused: [] }
    if (!isActive()) return result
    let teams
    try { teams = ctx?.get?.('agentTeams') } catch { teams = undefined }
    if (!teams || typeof teams.listTasks !== 'function') return result
    const agents = liveAgents()
    const roots = []
    for (const agent of agents) {
      const header = agent?.session?.header
      if (!header || header.parentSession) continue
      if (agent?.options?.subagentDepth && agent.options.subagentDepth > 0) continue
      let presetId
      try {
        const presets = ctx?.get?.('agentPresets')
        presetId = presets?.composedPreset?.(agent.ctx)?.id
      } catch { presetId = undefined }
      if (presetId !== SQUAD_PRESET_ID) continue
      roots.push(agent)
    }
    const threshold = stallMs()
    for (const root of roots) {
      let enabled = true
      try { if (typeof teams.isEnabled === 'function') enabled = teams.isEnabled(root) !== false } catch { enabled = true }
      if (!enabled) continue
      let tasks
      try { tasks = await teams.listTasks(root) } catch (error) {
        toWarn(`squad-monitor: 读取任务板失败：${messageOf(error)}`)
        continue
      }
      for (const task of tasks || []) {
        if (!task || task.status !== 'in_progress' || !task.ownerId || task.ownerId === root.id) continue
        const memberId = task.ownerId
        const sessionAt = lastSessionActivity.get(memberId) || 0
        const state = memberStates.get(memberId) || {}
        // 成员恢复活动（新事件或任务 revision 变化）后解除 paused / stalled 标记。
        if (state.paused && (sessionAt > state.paused.at || (state.paused.taskId === task.id && state.paused.taskRevision !== undefined && task.revision !== state.paused.taskRevision))) {
          delete state.paused
        }
        if (state.stalled && (state.stalled.taskId !== task.id || task.revision !== state.stalled.taskRevision || sessionAt > state.stalled.alertedAt)) {
          delete state.stalled
        }
        if (state.paused || state.stalled) {
          memberStates.set(memberId, state)
          continue
        }
        const boardAt = Number.isFinite(task.updatedAt) ? task.updatedAt : 0
        const lastActivityAt = Math.max(boardAt, sessionAt)
        if (at - lastActivityAt < threshold) continue
        const minutes = Math.round(threshold / 60_000)
        const name = memberLabel(task, agents)
        const entry = formatBoardTrace(
          'squad-monitor stalled',
          `成员 ${name} 自 ${new Date(lastActivityAt).toISOString()} 起 ${minutes} 分钟无任务板活动与会话活动，已标记 stalled 并通知队长（等待队长决定催办/换模型重派）。`,
          at,
        )
        const trace = await appendTraceToBoard({ agentTeams: teams, rootAgent: root, memberId, task, entry, now: at })
        state.stalled = {
          taskId: task.id,
          taskRevision: trace.recorded ? trace.revision : task.revision,
          activityAt: lastActivityAt,
          alertedAt: at,
        }
        state.status = 'stalled'
        memberStates.set(memberId, state)
        const notified = await notifyLead(
          root,
          `[小队 Monitor] 成员 ${name}（会话 ${memberId}）在任务「${task.id}」上已 ${minutes} 分钟无任务板活动与会话活动，已标记 stalled${trace.recorded ? '并在任务描述留痕' : ''}。请决定：send_message 催办、换模型重派或收回任务。`,
        )
        result.stalled.push({ memberId, name, taskId: task.id, minutes, lastActivityAt, trace, notified })
      }
    }
    return result
  }

  /** #46 supervisor 复查：成员 run 结束/告警时按成员最终状态行复查已完成任务，partial/blocked 则重开并通知队长。 */
  async function recheckMemberCompletion(agent, at = now(), baselineOverride = undefined) {
    if (!agent) return null
    let descendant = false
    try { descendant = isSquadDescendant(ctx, agent) } catch { descendant = false }
    if (!descendant) return null
    const memberId = agent?.id
    const parsed = parseMemberStatusLine(lastAssistantText(agent))
    if (!parsed) return { memberId, status: 'none', reverted: [] }
    if (parsed.status === 'done') return { memberId, status: 'done', reason: parsed.reason, reverted: [] }
    const baseline = baselineOverride !== undefined ? baselineOverride : runBaselines.get(memberId)
    let baselineIds = null
    if (baseline) {
      try { await baseline.ready } catch { /* ignore */ }
      baselineIds = baseline.ids
    }
    if (!baselineIds) {
      toWarn(`squad-monitor: 成员 ${memberId} 缺少 run 开始基线，保守跳过复查重开（只重开本次 run 新完成的任务）`)
      return { memberId, status: parsed.status, reason: parsed.reason, reverted: [], skipped: 'no-baseline', at }
    }
    const agents = liveAgents()
    const root = resolveRootAgent(agent, agents)
    const reverted = []
    let teams
    try { teams = ctx?.get?.('agentTeams') } catch { teams = undefined }
    if (teams && typeof teams.listTasks === 'function' && typeof teams.updateTask === 'function' && root) {
      let tasks = []
      try { tasks = await teams.listTasks(root) } catch (error) {
        toWarn(`squad-monitor: 复查读取任务板失败：${messageOf(error)}`)
      }
      for (const task of tasks || []) {
        if (!task || task.status !== 'completed' || task.ownerId !== memberId) continue
        if (baselineIds.has(task.id)) continue // 本次 run 之前已完成，保持 completed
        try {
          await teams.updateTask(agent, { id: task.id, taskId: task.id, expectedRevision: task.revision, action: 'reopen' })
          reverted.push(task.id)
        } catch (error) {
          toWarn(`squad-monitor: 复查恢复任务 ${task.id} 失败：${messageOf(error)}`)
        }
      }
    }
    if (reverted.length > 0) {
      const name = memberDisplayName(agent)
      await notifyLead(
        root,
        `[小队 Monitor] 成员 ${name}（会话 ${memberId}）最终状态行 [${parsed.status}] ${parsed.reason || ''}，已把已完成任务 ${reverted.join('、')} 恢复为 claim 前状态（pending，无 owner），请队长复核。`,
      )
    }
    return { memberId, status: parsed.status, reason: parsed.reason, reverted, at }
  }

  /** 成员 run 结束/告警统一入口：supervisor 复查（#46）+ 未投递 steer 清单附回执尾部（#48）。 */
  async function handleMemberRunEnd(agent, at = now()) {
    let result = null
    const memberId = agent?.id
    const baseline = memberId ? runBaselines.get(memberId) : undefined
    try {
      result = await recheckMemberCompletion(agent, at, baseline)
    } catch (error) {
      toWarn(`squad-monitor: 成员结束复查失败：${messageOf(error)}`)
    } finally {
      if (memberId && baseline && runBaselines.get(memberId) === baseline) runBaselines.delete(memberId)
    }
    let notDelivered = 0
    try {
      const dir = typeof dataDirOf === 'function' ? dataDirOf() : undefined
      const root = resolveRootAgent(agent, liveAgents())
      const rootId = root?.id ?? agent?.session?.header?.parentSession
      const entries = dir && rootId ? listUndelivered({ dataDir: dir, rootSessionId: rootId, targetAgentId: agent?.id }) : []
      if (entries.length > 0) {
        notDelivered = entries.length
        const base = lastAssistantText(agent) || `[小队 Monitor] 成员 ${memberDisplayName(agent)} 运行结束`
        const notified = await notifyLead(root, `${base}\n\n${formatNotDelivered(entries)}`)
        // 已报告的未投递条目立即 ack：每条最多报告一次并清出队列（纯文本回复无工具调用也能释放 16 条上限）。
        if (notified) {
          try {
            ackSteer({ dataDir: dir, rootSessionId: rootId, ids: entries.map((e) => e.id), includeUndelivered: true, now: at })
          } catch (error) {
            toWarn(`squad-monitor: 未投递清单 ack 失败：${messageOf(error)}`)
          }
        }
      }
    } catch (error) {
      toWarn(`squad-monitor: 未投递清单处理失败：${messageOf(error)}`)
    }
    return { ...result, notDelivered }
  }

  /** 处理 provider 配额/限流错误：把小队成员标记 paused、任务板留痕并通知队长。 */
  async function handleAgentError(agent, error, at = now()) {
    if (!isActive()) return null
    if (!isQuotaError(error)) return null
    let descendant = false
    try { descendant = isSquadDescendant(ctx, agent) } catch { descendant = false }
    if (!descendant) return null
    const memberId = agent?.id
    if (!memberId) return null
    // #46/#48 agent/error 也是成员 run 结束：统一走 run-end（复查重开 + 未投递回执/ack）。
    try { await handleMemberRunEnd(agent, at) } catch (error2) { toWarn(`squad-monitor: 告警复查失败：${messageOf(error2)}`) }
    const summary = summarizeQuotaError(error)
    const state = memberStates.get(memberId) || {}
    const signature = summary
    if (state.paused && state.paused.signature === signature) return null
    const agents = liveAgents()
    const root = resolveRootAgent(agent, agents)
    let task
    let trace = { recorded: false }
    try {
      const teams = ctx?.get?.('agentTeams')
      if (teams && typeof teams.listTasks === 'function' && root) {
        const tasks = await teams.listTasks(root)
        task = pickMemberTraceTask(tasks, memberId)
        if (task && task.status === 'completed') task = undefined // 不收尾后已完成任务，避免污染已完成工单
        if (task) {
          const name = memberLabel(task, agents)
          const entry = formatBoardTrace(
            'squad-monitor paused',
            `成员 ${name} 遇 provider 配额/限流类错误：${summary || '未知错误'}。已标记 paused，等待队长决定换模型重派。`,
            at,
          )
          trace = await appendTraceToBoard({ agentTeams: teams, rootAgent: root, memberId, task, entry, now: at })
        }
      }
    } catch (error2) {
      toWarn(`squad-monitor: 暂停留痕失败：${messageOf(error2)}`)
    }
    state.paused = {
      at,
      signature,
      summary,
      taskId: task?.id,
      taskRevision: trace.recorded ? trace.revision : task?.revision,
    }
    state.status = 'paused'
    delete state.stalled
    memberStates.set(memberId, state)
    const name = memberLabel(task, agents)
    const notified = await notifyLead(
      root,
      `[小队 Monitor] 成员 ${name}（会话 ${memberId}）遇 provider 配额/限流类错误：${summary || '未知错误'}。已标记 paused${trace.recorded ? '并在任务描述留痕' : ''}，请决定换模型重派（参考模型场景表）或稍后 send_message 让其继续。`,
    )
    return { memberId, name, taskId: task?.id, summary, trace, notified }
  }

  const removeSessionEvent = typeof ctx?.on === 'function'
    ? ctx.on('session/event', (session, event) => {
      try {
        const sessionId = session?.id ?? session?.header?.id
        const at = Number.isFinite(event?.time) ? event.time : now()
        if (sessionId) recordActivity(String(sessionId), at)
      } catch { /* ignore */ }
    })
    : null
  const removeAgentError = typeof ctx?.on === 'function'
    ? ctx.on('agent/error', (payload) => {
      const agent = payload?.agent
      const error = payload?.error ?? payload
      void (async () => {
        // #46 非配额错误不进入暂停流程，但同样是成员 run 结束：也要走 run-end 复查与未投递回执。
        if (agent && isActive() && !isQuotaError(error)) {
          let descendant = false
          try { descendant = isSquadDescendant(ctx, agent) } catch { descendant = false }
          if (descendant) {
            try { await handleMemberRunEnd(agent) } catch (err) { toWarn(`squad-monitor: 处理 agent/error 失败：${messageOf(err)}`) }
          }
        }
        await handleAgentError(agent, error)
      })().catch((err) => toWarn(`squad-monitor: 处理 agent/error 失败：${messageOf(err)}`))
    })
    : null
  const removeAgentStatus = typeof ctx?.on === 'function'
    ? ctx.on('agent/status', (payload) => {
      const agent = payload?.agent
      const status = payload?.status
      if (!agent || typeof status !== 'string' || !status) return
      if (status === 'idle' || status === 'error') {
        void handleMemberRunEnd(agent).catch((err) => toWarn(`squad-monitor: 处理 agent/status 失败：${messageOf(err)}`))
        return
      }
      beginMemberRun(agent)
    })
    : null

  function tick() {
    try {
      if (disposed) return
      const ms = intervalMs()
      if (started && ms !== scheduledMs) scheduleTimer()
      void scan().catch((error) => toWarn(`squad-monitor: 扫描失败：${messageOf(error)}`))
    } catch (error) {
      toWarn(`squad-monitor: 定时器异常：${messageOf(error)}`)
    }
  }

  function scheduleTimer() {
    if (timer !== null) {
      try { unschedule(timer) } catch { /* ignore */ }
    }
    scheduledMs = intervalMs()
    timer = schedule(tick, scheduledMs)
  }

  return {
    start() {
      if (started || disposed) return
      started = true
      scheduleTimer()
      void scan().catch((error) => toWarn(`squad-monitor: 初始扫描失败：${messageOf(error)}`))
    },
    async dispose() {
      disposed = true
      started = false
      if (timer !== null) {
        try { unschedule(timer) } catch { /* ignore */ }
        timer = null
      }
      if (typeof removeSessionEvent === 'function') { try { removeSessionEvent() } catch { /* ignore */ } }
      if (typeof removeAgentError === 'function') { try { removeAgentError() } catch { /* ignore */ } }
      if (typeof removeAgentStatus === 'function') { try { removeAgentStatus() } catch { /* ignore */ } }
    },
    scan,
    recordActivity,
    handleAgentError,
    recheckMemberCompletion,
    handleMemberRunEnd,
    getMemberStates() {
      /** @type {Record<string, any>} */
      const out = {}
      for (const [id, state] of memberStates) out[id] = { ...state }
      return out
    },
    getMemberState(sessionId) {
      return memberStates.get(sessionId)
    },
    get isStarted() { return started && timer !== null },
    get scheduledIntervalMs() { return scheduledMs },
  }
}
