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
import { currentPresetOfSession, eventsOfSession } from './session-preset.mjs'

/** @param {any} value @returns {string} */
function modelText(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof value.model === 'string') return value.model
  return ''
}

/** @param {any} session @returns {any[]} */
function eventsOf(session) {
  return eventsOfSession(session)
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

  /**
   * 取父会话 id：DSH 正常为字符串，也兼容对象引用与 parentId / parentSessionId 变体。
   * @param {any} session
   * @returns {string}
   */
  function parentSessionIdOf(session) {
    const header = session?.header ?? {}
    const raw = header.parentSession ?? header.parentId ?? header.parentSessionId ?? session?.parentSession
    if (typeof raw === 'string') return raw
    if (raw && typeof raw === 'object') {
      const nested = raw.id ?? raw.sessionId ?? raw.session?.id ?? raw.rootSessionId
      if (typeof nested === 'string' || typeof nested === 'number') return String(nested)
    }
    return ''
  }

  /** @param {any} session @returns {boolean} */
  function isSquadRootSession(session) {
    if (!session || typeof session !== 'object') return false
    return currentPresetOfSession(session) === 'squad' && parentSessionIdOf(session) === ''
  }

  /** @param {any} session @returns {number} */
  function activityTimeOf(session) {
    const events = eventsOf(session)
    const last = lastEventTime(events)
    if (last !== null) return last
    const raw = session?.header?.createdAt ?? session?.createdAt
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.trunc(raw)
    if (typeof raw === 'string' && raw !== '') {
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed) && parsed >= 0) return parsed
    }
    return 0
  }

  /** liveInventory 中的全部会话对象（agents.session 优先，sessions 列表去重补充）。 */
  function inventorySessions() {
    const { agents, sessions } = liveInventory(ctx)
    const byId = new Map()
    const add = (session) => {
      if (!session || typeof session !== 'object') return
      const id = sessionIdOf(session)
      if (id !== '' && !byId.has(id)) byId.set(id, session)
    }
    for (const agent of agents) add(sessionOfAgent(agent))
    for (const session of sessions) add(session)
    for (const rootId of roots.keys()) add(findSession(rootId))
    return [...byId.values()]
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
    return currentPresetOfSession(session, events, fallback)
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
   * 采集 squad 根会话快照（纯读取，不登记根、不写会话日志）；供 refresh 与只读根列表共用。
   * @param {any} rootSession
   * @returns {ReturnType<typeof buildSquadSnapshot> | null}
   */
  function collectSnapshot(rootSession) {
    if (disposed || !rootSession) return null
    const rootId = sessionIdOf(rootSession)
    if (rootId === '' || !isSquadRootSession(rootSession)) return null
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
    return snapshot
  }

  /**
   * 立即刷新一个 squad 根会话并（内容变化时）追加快照记录。
   * @param {any} rootSession
   * @returns {ReturnType<typeof buildSquadSnapshot> | null}
   */
  function refresh(rootSession) {
    if (disposed || !rootSession) return null
    const rootId = sessionIdOf(rootSession)
    if (rootId === '' || !isSquadRootSession(rootSession)) return null
    register(rootId)
    const entry = roots.get(rootId)
    const snapshot = collectSnapshot(rootSession)
    if (!snapshot) return null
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

  /**
   * 构造可切换的小队根描述符（#54）。
   * - 操作态：根会话或其成员正在运行 → 可操作（可给成员发直连消息）；否则视为只读（例如已关闭的旧交接根）。
   * - 活跃排序只认“正在运行”，不把仅时间较新的旧只读根排到活跃根前面。
   * @param {any} session
   * @returns {Record<string, any> | null}
   */
  function describeRoot(session) {
    if (!session || typeof session !== 'object') return null
    const id = sessionIdOf(session)
    if (id === '') return null
    let snapshot = null
    try { snapshot = collectSnapshot(session) } catch { snapshot = null }
    const members = snapshot && Array.isArray(snapshot.members) ? snapshot.members : []
    const lead = members.find(member => member && member.role === 'lead')
    const rootRunning = isRunning(session) === true
    const leadRunning = rootRunning || Boolean(lead && lead.status === 'running')
    const runningMembers = members.filter(member => member && member.role !== 'lead' && member.status === 'running').length
    const hasRunningMembers = runningMembers > 0
    const readOnly = !(leadRunning || hasRunningMembers)
    const taskCount = snapshot && snapshot.board && typeof snapshot.board.total === 'number'
      ? snapshot.board.total
      : (snapshot && snapshot.board && Array.isArray(snapshot.board.tasks) ? snapshot.board.tasks.length : 0)
    let lastActivityAt = activityTimeOf(session)
    for (const member of members) {
      if (member && typeof member.recentAt === 'number' && member.recentAt > lastActivityAt) lastActivityAt = member.recentAt
    }
    let title = ''
    try { title = typeof session.title === 'string' ? session.title : '' } catch { title = '' }
    if (title === '' && snapshot && typeof snapshot.rootTitle === 'string') title = snapshot.rootTitle
    if (title === '') title = id.slice(0, 12)
    return {
      sessionId: id,
      title,
      isRoot: true,
      running: leadRunning,
      runningMembers,
      hasRunningMembers,
      taskCount,
      boardEmpty: taskCount === 0,
      readOnly,
      operable: !readOnly,
      lastActivityAt,
    }
  }

  /** @param {any} a @param {any} b */
  function compareRoots(a, b) {
    const aActive = a.running === true || a.hasRunningMembers === true
    const bActive = b.running === true || b.hasRunningMembers === true
    if (aActive !== bActive) return aActive ? -1 : 1
    if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt
    if (a.sessionId === b.sessionId) return 0
    return a.sessionId < b.sessionId ? -1 : 1
  }

  /**
   * 可切换的小队根会话列表（#54）。按“有成员/队长在运行优先、最近活动其次”排序。
   * @param {string[]} [extraSessionIds] 额外纳入的根会话（例如显式查询命中的旧只读根）。
   * @returns {any[]}
   */
  function listRoots(extraSessionIds) {
    try {
      if (disposed) return []
      const sessions = new Map()
      const add = (session) => {
        if (!session || typeof session !== 'object' || !isSquadRootSession(session)) return
        const id = sessionIdOf(session)
        if (id !== '' && !sessions.has(id)) sessions.set(id, session)
      }
      for (const session of inventorySessions()) add(session)
      const extras = Array.isArray(extraSessionIds) ? extraSessionIds : (typeof extraSessionIds === 'string' ? [extraSessionIds] : [])
      for (const raw of extras) {
        const id = typeof raw === 'string' ? raw.trim() : ''
        if (id === '' || sessions.has(id)) continue
        add(findSession(id))
      }
      const items = []
      for (const session of sessions.values()) {
        const descriptor = describeRoot(session)
        if (descriptor) items.push(descriptor)
      }
      items.sort(compareRoots)
      return items
    } catch {
      return []
    }
  }

  /** 发现当前 live 的 squad 根会话（例如插件热重载后）。 */
  function discoverRoots() {
    const { agents, sessions } = liveInventory(ctx)
    for (const agent of agents) {
      const session = sessionOfAgent(agent)
      if (session && isSquadRootSession(session)) register(sessionIdOf(session))
    }
    for (const session of sessions) {
      if (isSquadRootSession(session)) register(sessionIdOf(session))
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

  /** @param {any} sessionOrEvent @param {any} [maybeEvent] */
  function onSessionEvent(sessionOrEvent, maybeEvent) {
    if (disposed || !sessionOrEvent) return
    try {
      // 兼容宿主两种派发：ctx.on('session/event', {global:true}) 的 (session,event) 或单参 event（带 .session）。
      const session = (maybeEvent === undefined && sessionOrEvent.session && typeof sessionOrEvent.session === 'object' && !sessionOrEvent.header)
        ? sessionOrEvent.session
        : sessionOrEvent
      if (!session) return
      const sid = sessionIdOf(session)
      if (isSquadRootSession(session)) {
        register(sid)
        schedule(sid)
        return
      }
      let parentId = parentSessionIdOf(session)
      for (let depth = 0; depth < 4 && parentId !== ''; depth += 1) {
        const parent = findSession(parentId)
        if (!parent) break
        if (isSquadRootSession(parent)) {
          const rootId = sessionIdOf(parent)
          register(rootId)
          schedule(rootId)
          break
        }
        parentId = parentSessionIdOf(parent)
      }
    } catch { /* 绝不干扰会话事件提交 */ }
  }

  // 启动：订阅会话事件 + 轮询。
  try {
    let off
    try {
      off = ctx?.on?.('session/event', onSessionEvent, { global: true })
    } catch {
      off = ctx?.on?.('session/event', onSessionEvent)
    }
    if (typeof off === 'function') unsubscribers.push(off)
  } catch { /* ctx.on 缺失（测试假 ctx） */ }
  if (pollMs > 0) {
    pollTimer = timers.setInterval(tick, pollMs)
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref()
  }
  // 启动后立即发现已存在的小队根并刷新一次，不等首个轮询周期。
  try {
    discoverRoots()
    tick()
  } catch { /* 启动扫描失败不阻塞宿主 */ }

  /**
   * 主动查询当前根会话快照（面板打开/轮询用）。查询本身绝不抛异常。
   * - 显式 sessionId 是 squad 根 → 直接刷新返回；
   * - 显式 sessionId 是 squad 子会话 → 沿 parentSession 上溯到根；
   * - 未传 / 非小队 / 找不到 → 回退 liveInventory 中最近活动的 squad 根；
   * - 无小队 → null。
   * @param {string | { sessionId?: string, rootSessionId?: string } | undefined} sessionIdOrOp
   * @returns {ReturnType<typeof buildSquadSnapshot> | null}
   */
  function getLiveSnapshot(sessionIdOrOp) {
    try {
      if (disposed) return null
      let explicit = ''
      if (typeof sessionIdOrOp === 'string') explicit = sessionIdOrOp.trim()
      else if (sessionIdOrOp && typeof sessionIdOrOp === 'object') {
        const raw = sessionIdOrOp.sessionId ?? sessionIdOrOp.rootSessionId ?? ''
        explicit = typeof raw === 'string' ? raw.trim() : ''
      }
      if (explicit !== '') {
        let current = findSession(explicit)
        const seen = new Set()
        for (let depth = 0; depth < 8 && current; depth += 1) {
          const id = sessionIdOf(current)
          if (id === '' || seen.has(id)) break
          seen.add(id)
          if (isSquadRootSession(current)) {
            const snapshot = refresh(current)
            if (snapshot) return snapshot
            break
          }
          const parentId = parentSessionIdOf(current)
          if (parentId === '') break
          current = findSession(parentId)
        }
      }
      const candidates = inventorySessions()
        .filter(isSquadRootSession)
        .map(session => ({ session, at: activityTimeOf(session) }))
        .sort((a, b) => b.at - a.at)
      for (const candidate of candidates) {
        const snapshot = refresh(candidate.session)
        if (snapshot) return snapshot
      }
      return null
    } catch {
      return null
    }
  }

  return {
    refresh,
    getLiveSnapshot,
    listRoots,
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
