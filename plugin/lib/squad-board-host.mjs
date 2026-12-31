// lib/squad-board-host.mjs — 小队 Live board 宿主采集器。
//
// 跟踪活跃的 squad 根会话（含子代理活动），把成员、任务板与台账快照写成
// plugin:kt-rewind/squad ignorable 仅日志记录；投影折叠后重启不丢。
// 任务板优先读会话投影 agentTeam；投影不可用时回退折叠持久化 team/task 事件。
// 成员优先读 subagentCatalog 投影 + 子会话 header/事件；台账读小队状态目录的 ledger.jsonl。

import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { SQUAD_RECORD_TYPE } from './constants.mjs'
import { buildSquadSnapshot, foldCatalogEntries, foldTeamTasks } from './squad-board.mjs'
import { readLedger } from './squad-ledger.mjs'
import { squadLedgerPath } from './squad-state.mjs'

/** @param {any} value @returns {string} */
function modelText(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof value.model === 'string') return value.model
  return ''
}

/** @param {any} session @returns {any[]} */
function eventsOf(session) {
  if (!session || typeof session !== 'object') return []
  try {
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents() ?? []
  } catch { /* fall through */ }
  return Array.isArray(session.events) ? session.events : []
}

/** @param {any[]} events @returns {number | null} */
function lastEventTime(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    // 本采集器写入的 squad 快照记录不算成员活动，否则每次追加都会把最近活动时间推后、轮询再次追加。
    if (event?.type === SQUAD_RECORD_TYPE) continue
    const time = event?.time
    if (typeof time === 'number' && Number.isFinite(time) && time >= 0) return Math.trunc(time)
  }
  return null
}

/**
 * @param {any} ctx
 * @returns {{ agents: any[], sessions: any[] }}
 */
function liveInventory(ctx) {
  let agents = []
  let sessions = []
  try {
    const list = ctx?.get?.('agents')?.list?.()
    if (Array.isArray(list)) agents = list
  } catch { /* service 不可用 */ }
  try {
    const list = ctx?.get?.('sessions')?.list?.()
    if (Array.isArray(list)) sessions = list
  } catch { /* service 不可用 */ }
  return { agents, sessions }
}

/** @param {any} item @returns {any} */
function sessionOfAgent(item) {
  return item && typeof item === 'object' && item.session && typeof item.session === 'object' ? item.session : undefined
}

/**
 * @param {any} rootSession
 * @param {any} events
 * @param {Record<string, any>} values
 * @returns {any[]}
 */
function readBoardTasks(rootSession, events, values) {
  const team = values.agentTeam
  if (team && typeof team === 'object' && Array.isArray(team.tasks)) {
    return team.tasks.filter((task) => task && typeof task === 'object' && task.status !== 'deleted')
  }
  return foldTeamTasks(events)
}

/**
 * @param {any[]} events
 * @param {Record<string, any>} values
 * @returns {any[]}
 */
function readCatalogEntries(events, values) {
  const catalog = values.subagentCatalog
  if (Array.isArray(catalog)) return catalog.filter(entry => entry && typeof entry === 'object' && typeof entry.id === 'string')
  return foldCatalogEntries(events)
}

/**
 * 创建并启动小队 Live board 宿主采集器。
 * @param {{
 *   ctx: any,
 *   dataDirOf?: () => string,
 *   warn?: (message: string) => void,
 *   pollMs?: number,
 *   refreshDelayMs?: number,
 *   minAppendIntervalMs?: number,
 *   now?: () => number,
 *   appendRecord?: (session: any, type: string, data: any) => any,
 *   timers?: { setTimeout: any, clearTimeout: any, setInterval: any, clearInterval: any },
 * }} options
 */
export function createSquadBoardHost(options = {}) {
  const { ctx } = options
  const dataDirOf = typeof options.dataDirOf === 'function' ? options.dataDirOf : () => ''
  const warn = typeof options.warn === 'function' ? options.warn : () => {}
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs >= 0 ? options.pollMs : 4000
  const refreshDelayMs = Number.isFinite(options.refreshDelayMs) && options.refreshDelayMs >= 0 ? options.refreshDelayMs : 120
  const minAppendIntervalMs = Number.isFinite(options.minAppendIntervalMs) && options.minAppendIntervalMs >= 0 ? options.minAppendIntervalMs : 1500
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const appendRecord = typeof options.appendRecord === 'function' ? options.appendRecord : appendPluginRecord
  const timers = options.timers ?? { setTimeout, clearTimeout, setInterval, clearInterval }
  const getMonitorStates = typeof options.getMonitorStates === 'function' ? options.getMonitorStates : () => ({})
  /** @type {Map<string, { lastKey: string, lastAppendAt: number, pending: any }>} */
  const roots = new Map()
  let pollTimer = null
  let disposed = false
  const unsubscribers = []

  /** @param {any} session @returns {string} */
  function sessionIdOf(session) {
    const id = session?.id ?? session?.header?.id
    return id === undefined || id === null ? '' : String(id)
  }

  /** @param {string} sessionId @returns {any} */
  function findAgent(sessionId) {
    if (sessionId === '') return undefined
    try {
      const direct = ctx?.get?.('agents')?.get?.(sessionId)
      if (direct && (sessionOfAgent(direct) || typeof direct.running === 'boolean')) return direct
    } catch { /* fall through */ }
    const { agents } = liveInventory(ctx)
    return agents.find(item => sessionIdOf(sessionOfAgent(item)) === sessionId || String(item?.id ?? '') === sessionId)
  }

  /** @param {string} sessionId @returns {any} */
  function findSession(sessionId) {
    if (sessionId === '') return undefined
    const agent = findAgent(sessionId)
    const fromAgent = sessionOfAgent(agent)
    if (fromAgent) return fromAgent
    try {
      const direct = ctx?.get?.('sessions')?.get?.(sessionId)
      if (direct) return direct
    } catch { /* fall through */ }
    try {
      const legacy = ctx?.sessions?.get?.(sessionId)
      if (legacy) return legacy
    } catch { /* fall through */ }
    const { sessions } = liveInventory(ctx)
    return sessions.find(item => sessionIdOf(item) === sessionId)
  }

  /** @param {any} session @returns {boolean} */
  function isRunning(session) {
    if (!session) return false
    const agent = findAgent(sessionIdOf(session))
    if (agent && typeof agent.running === 'boolean') return agent.running
    if (typeof session.running === 'boolean') return session.running
    if (agent && typeof agent.status === 'string') return agent.status === 'running'
    return false
  }

  /** @param {any} session @returns {string} */
  function readModel(session) {
    if (!session) return ''
    try {
      const header = typeof session.requestHeader === 'function' ? session.requestHeader() : session.requestHeader
      const model = modelText(header?.config?.model ?? header?.model)
      if (model !== '') return model
    } catch { /* fall through */ }
    const events = eventsOf(session)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (!event || typeof event !== 'object') continue
      if (event.type === 'request/header') {
        const model = modelText(event.data?.config?.model ?? event.data?.model)
        if (model !== '') return model
      }
      if (event.type === 'model/selection') {
        const model = modelText(event.data?.selected?.model ?? event.data?.model)
        if (model !== '') return model
      }
    }
    return ''
  }

  /** @param {any} session @param {any[]} events @param {string} fallback @returns {string} */
  function readPreset(session, events, fallback) {
    const headerPreset = session?.header?.agentPreset
    if (typeof headerPreset === 'string' && headerPreset !== '') return headerPreset
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string' && event.data.agentPreset !== '') {
        return event.data.agentPreset
      }
    }
    return fallback
  }

  /** @param {any} session @param {string[]} keys @returns {Record<string, any>} */
  function projectionValues(session, keys) {
    try {
      const snapshot = ctx?.get?.('sessionProjections')?.getProjections?.(session, keys)
      if (snapshot && typeof snapshot === 'object' && !('error' in snapshot) && snapshot.values && typeof snapshot.values === 'object') {
        return snapshot.values
      }
    } catch { /* 投影不可用 → 调用方回退事件折叠 */ }
    return {}
  }

  /** @param {string} rootId */
  function register(rootId) {
    if (rootId === '' || roots.has(rootId)) return
    roots.set(rootId, { lastKey: '', lastAppendAt: 0, pending: null })
  }

  /** @param {string} rootId */
  function schedule(rootId) {
    const entry = roots.get(rootId)
    if (!entry || entry.pending !== null || disposed) return
    entry.pending = timers.setTimeout(() => {
      entry.pending = null
      if (disposed) return
      const session = findSession(rootId)
      if (!session) return
      // 事件密集时限制追加快照的频率，Live 面板仍由轮询兜底到最新；避免把会话日志写膨胀。
      if (minAppendIntervalMs > 0 && now() - entry.lastAppendAt < minAppendIntervalMs) return
      refresh(session)
    }, refreshDelayMs)
    if (entry.pending && typeof entry.pending.unref === 'function') entry.pending.unref()
  }

  /** @returns {Record<string, any>} Monitor 状态快照；服务不可用时安全降级为空。 */
  function monitorStatesNow() {
    try {
      const states = getMonitorStates()
      return states && typeof states === 'object' ? states : {}
    } catch { /* 监控不可用 → 不显示异常徽标 */ }
    return {}
  }

  /**
   * 立即刷新一个 squad 根会话并（内容变化时）追加快照记录。
   * @param {any} rootSession
   * @returns {ReturnType<typeof buildSquadSnapshot> | null}
   */
  function refresh(rootSession) {
    if (disposed || !rootSession) return null
    const rootId = sessionIdOf(rootSession)
    const header = rootSession.header ?? {}
    if (rootId === '' || header.agentPreset !== 'squad' || header.parentSession) return null
    register(rootId)
    const entry = roots.get(rootId)
    const events = eventsOf(rootSession)
    const values = projectionValues(rootSession, ['agentTeam', 'subagentCatalog'])
    const rawTasks = readBoardTasks(rootSession, events, values)
    const entries = readCatalogEntries(events, values)
    const memberInputs = []
    for (const catalogEntry of entries) {
      const id = typeof catalogEntry.id === 'string' ? catalogEntry.id : ''
      if (id === '') continue
      const child = catalogEntry.mode === 'external' ? undefined : findSession(id)
      const childEvents = eventsOf(child)
      const childTime = lastEventTime(childEvents)
      const catalogTime = typeof catalogEntry.createdAt === 'number' && Number.isFinite(catalogEntry.createdAt) && catalogEntry.createdAt >= 0
        ? Math.trunc(catalogEntry.createdAt) : null
      const recentCandidates = [childTime, catalogTime].filter(value => value !== null)
      memberInputs.push({
        id,
        name: catalogEntry.name || catalogEntry.label || id.slice(0, 12),
        preset: child ? readPreset(child, childEvents, 'default') : (catalogEntry.mode === 'external' ? 'external' : ''),
        model: readModel(child),
        running: isRunning(child),
        recentAt: recentCandidates.length > 0 ? Math.max(...recentCandidates) : null,
      })
    }
    let ledgerEntries = []
    try {
      const dataDir = dataDirOf()
      if (typeof dataDir === 'string' && dataDir !== '') ledgerEntries = readLedger(squadLedgerPath(dataDir, rootId))
    } catch { /* 台账不可读 → 空台账降级 */ }
    let rootTitle = ''
    try {
      rootTitle = typeof rootSession.title === 'string' ? rootSession.title : ''
    } catch { /* noop */ }
    const snapshot = buildSquadSnapshot({
      root: {
        id: rootId,
        name: '队长',
        title: rootTitle,
        preset: 'squad',
        model: readModel(rootSession),
        running: isRunning(rootSession),
        recentAt: lastEventTime(events),
      },
      members: memberInputs,
      tasks: rawTasks,
      ledgerEntries,
      monitorStates: monitorStatesNow(),
      now: now(),
    })
    const key = JSON.stringify({ ...snapshot, updatedAt: 0 })
    if (entry && entry.lastKey === key) return snapshot
    try {
      appendRecord(rootSession, SQUAD_RECORD_TYPE, snapshot)
      if (entry) {
        entry.lastKey = key
        entry.lastAppendAt = now()
      }
      return snapshot
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      // 会话已关闭/不可写时停止跟踪，避免轮询重复失败；下一次会话事件会重新登记。
      roots.delete(rootId)
      warn(`squad board snapshot append failed: ${detail}`)
      return null
    }
  }

  /** 发现当前 live 的 squad 根会话（例如插件热重载后）。 */
  function discoverRoots() {
    const { agents, sessions } = liveInventory(ctx)
    for (const agent of agents) {
      const session = sessionOfAgent(agent)
      if (!session) continue
      const header = session.header ?? {}
      if (header.agentPreset === 'squad' && !header.parentSession) register(sessionIdOf(session))
    }
    for (const session of sessions) {
      const header = session?.header ?? {}
      if (header.agentPreset === 'squad' && !header.parentSession) register(sessionIdOf(session))
    }
  }

  /** 轮询：发现新根会话，并刷新已知根会话（拾取台账文件等非事件变化）。 */
  function tick() {
    if (disposed) return
    discoverRoots()
    for (const rootId of roots.keys()) {
      const session = findSession(rootId)
      if (session) refresh(session)
    }
  }

  /** @param {any} session */
  function onSessionEvent(session) {
    if (disposed || !session) return
    try {
      const header = session.header ?? {}
      const sid = sessionIdOf(session)
      if (header.agentPreset === 'squad' && !header.parentSession) {
        register(sid)
        schedule(sid)
        return
      }
      let parentId = typeof header.parentSession === 'string' ? header.parentSession : (typeof header.parentId === 'string' ? header.parentId : '')
      for (let depth = 0; depth < 4 && parentId !== ''; depth += 1) {
        const parent = findSession(parentId)
        if (!parent) break
        const parentHeader = parent.header ?? {}
        if (parentHeader.agentPreset === 'squad' && !parentHeader.parentSession) {
          const rootId = sessionIdOf(parent)
          register(rootId)
          schedule(rootId)
          break
        }
        const next = parentHeader.parentSession ?? parentHeader.parentId
        parentId = typeof next === 'string' ? next : ''
      }
    } catch { /* 绝不干扰会话事件提交 */ }
  }

  // 启动：订阅会话事件 + 轮询。
  try {
    const off = ctx?.on?.('session/event', onSessionEvent)
    if (typeof off === 'function') unsubscribers.push(off)
  } catch { /* ctx.on 缺失（测试假 ctx） */ }
  if (pollMs > 0) {
    pollTimer = timers.setInterval(tick, pollMs)
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  return {
    refresh,
    refreshRoot(rootId) {
      const id = typeof rootId === 'string' ? rootId : ''
      if (id === '') return null
      const session = findSession(id)
      return session ? refresh(session) : null
    },
    tick,
    discoverRoots,
    dispose() {
      if (disposed) return
      disposed = true
      if (pollTimer !== null) {
        try { timers.clearInterval(pollTimer) } catch { /* noop */ }
        pollTimer = null
      }
      for (const entry of roots.values()) {
        if (entry.pending !== null) {
          try { timers.clearTimeout(entry.pending) } catch { /* noop */ }
          entry.pending = null
        }
      }
      roots.clear()
      for (const off of unsubscribers.splice(0)) {
        try { off() } catch { /* noop */ }
      }
    },
  }
}
