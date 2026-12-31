// lib/context-guard-mount.mjs — 快照生成、按会话作用域的挂载/卸载、闲置自动卸载。
import { messageOf } from './errors.mjs'
import {
  canMountScopedPlugin,
  defaultTriggers,
  displayNameOf,
  isFiberDisposed,
  mountScopedPlugin,
  normalizeServerName,
} from './context-guard-utils.mjs'

export function createMountModule({
  state,
  life,
  sessionMounts,
  sessionOverrides,
  extraAgents,
  logWarn,
  reloadStateIfExternallyModified,
  persist,
  findAgentBySessionId,
  sessionIdOfAgent,
  listAgentTools,
  listGlobalTools,
  filterPrefixTools,
  estimateTokens,
  buildResolvedConfig,
  resolveMcpClientPlugin,
  scanServers,
  hasStoredConfig,
  canManageWith,
  effectiveModeOf,
  syncConfigFromPatchToState,
  collectAllPatchMcpEntries,
}) {
  const isSessionMounted = (sid, serverName) => {
    const rec = sessionMounts.get(sid)?.get(serverName)
    if (!rec || rec.status !== 'connected') return false
    if (rec.handle && rec.handle.fiber && isFiberDisposed(rec.handle.fiber)) return false
    return true
  }

  const countMountedSessions = (serverName) => {
    let count = 0
    for (const sid of sessionMounts.keys()) {
      if (isSessionMounted(sid, serverName)) count += 1
    }
    return count
  }

  /**
   * 生成契约规定的 contextGuardGet 快照 data（同步、只读汇总，不做异步 mount/dispose）。
   * @param {string} [sessionId] - 可选会话 id。
   */
  const getSnapshot = (sessionId) => {
    if (life.stateTaskDepth === 0) reloadStateIfExternallyModified()
    const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
    const scan = scanServers()
    const insertServerNames = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    const names = [...scan.keys()].sort((a, b) => a.localeCompare(b))
    const globalTools = listGlobalTools()
    const agent = sid ? findAgentBySessionId(sid) : undefined
    const agentTools = agent ? listAgentTools(agent) : undefined

    const servers = names.map((serverName) => {
      const info = scan.get(serverName)
      const cfg = state.servers[serverName]
      const storedConfig = hasStoredConfig(serverName)
      const canManage = canManageWith(serverName, insertServerNames)
      const mode = effectiveModeOf(serverName, canManage)
      const prefix = `mcp__${serverName}__`
      const mounted = sid ? isSessionMounted(sid, serverName) : false
      const rec = sid ? sessionMounts.get(sid)?.get(serverName) : undefined

      // 如实反映真实可见工具：不借用其它对话的挂载工具数
      let toolsForCount
      if (sid && agentTools) toolsForCount = filterPrefixTools(agentTools, serverName)
      else toolsForCount = filterPrefixTools(globalTools, serverName)
      const toolCount = toolsForCount.length
      const estimatedTokens = estimateTokens(toolsForCount, serverName)
      if (cfg && toolCount > 0) cfg.lastKnownToolCount = toolCount
      const knownToolCount = cfg?.lastKnownToolCount > 0 ? cfg.lastKnownToolCount : toolCount

      // 真实可见性：本对话 agent 能看到前缀工具即为 true（含全局未收编完的情况）
      let activeForSession
      if (sid && agentTools) activeForSession = filterPrefixTools(agentTools, serverName).length > 0
      else activeForSession = filterPrefixTools(globalTools, serverName).length > 0 || (sid ? mounted : false)

      const sessionOverride = sid ? sessionOverrides.get(sid)?.has(serverName) === true : false
      let mountedStatus = 'unmounted'
      if (sid && rec) {
        if (rec.status === 'connected' && !mounted) mountedStatus = 'unmounted'
        else mountedStatus = rec.status
      }
      const managedInPatch = Boolean(
        !insertServerNames.has(serverName)
        && (cfg?.managedInPatch === true || (mode === 'auto' && storedConfig)),
      )
      return {
        serverName,
        displayName: displayNameOf(serverName),
        prefix,
        toolCount,
        knownToolCount,
        estimatedTokens,
        source: info.source,
        configFile: info.configFile,
        mode,
        triggers: cfg ? [...cfg.triggers] : defaultTriggers(serverName),
        acknowledged: cfg ? cfg.acknowledged === true : false,
        activeForSession,
        sessionOverride,
        maskedAgentCount: 0,
        mountedStatus,
        mountError: rec?.error ? String(rec.error) : null,
        mountedSessionsCount: countMountedSessions(serverName),
        managedInPatch,
        hasStoredConfig: storedConfig,
        canManage,
        restartRequired: cfg?.restartRequired === true,
      }
    })
    return {
      enabled: state.enabled,
      askOnSession: state.askOnSession,
      minTools: state.minTools,
      idleUnloadMinutes: state.idleUnloadMinutes,
      defaultMode: state.defaultMode,
      restartRequired: servers.some(s => s.restartRequired),
      servers,
    }
  }

  // ---------- 真按需挂载 / 卸载核心 ----------

  const deleteSessionOverride = (sid, serverName) => {
    const overrides = sessionOverrides.get(sid)
    if (!overrides) return
    overrides.delete(serverName)
    if (overrides.size === 0) sessionOverrides.delete(sid)
  }

  const withTimeout = (value, ms, message) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
    Promise.resolve(value).then(
      (result) => { clearTimeout(timer); resolve(result) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })

  const ensureMounted = async (sessionId, serverInput, opts = {}) => {
    const serverName = normalizeServerName(serverInput)
    const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId)
    if (!sid) throw new Error('ensureMounted 需要 sessionId')
    if (serverName === '') throw new Error('ensureMounted 需要 server')

    let mapForSession = sessionMounts.get(sid)
    if (!mapForSession) {
      mapForSession = new Map()
      sessionMounts.set(sid, mapForSession)
    }
    const existing = mapForSession.get(serverName)
    if (existing) {
      if (existing.status === 'loading' && existing.promise) return existing.promise
      if (existing.status === 'connected' && existing.handle) {
        if (isSessionMounted(sid, serverName)) {
          existing.lastUsedAt = Date.now()
          return { ok: true, server: serverName, toolCount: existing.toolCount, loadedTools: existing.loadedTools ?? [] }
        }
        try { await existing.handle.dispose?.() } catch (error) { logWarn(`context-guard dispose stale handle failed for ${serverName}: ${messageOf(error)}`) }
        mapForSession.delete(serverName)
      } else if (existing.handle) {
        try { await existing.handle.dispose?.() } catch (error) { logWarn(`context-guard dispose stale handle failed for ${serverName}: ${messageOf(error)}`) }
        mapForSession.delete(serverName)
      }
    }

    if (!hasStoredConfig(serverName)) syncConfigFromPatchToState([serverName])
    const hasConfig = hasStoredConfig(serverName)
    const recordError = (msg) => {
      mapForSession.set(serverName, {
        status: 'error',
        error: msg,
        toolCount: 0,
        mountedAt: Date.now(),
        lastUsedAt: Date.now(),
      })
    }

    if (!hasConfig) {
      const msg = `server ${serverName} 没有可用于按需挂载的完整 config（可能由运行时插件提供或未在 patch 中配置）`
      recordError(msg)
      deleteSessionOverride(sid, serverName)
      throw new Error(msg)
    }
    if (life.disposed) {
      const msg = 'context-guard 已卸载'
      recordError(msg)
      deleteSessionOverride(sid, serverName)
      throw new Error(msg)
    }

    const agent = opts.agent && typeof opts.agent === 'object' ? opts.agent : findAgentBySessionId(sid)
    if (!agent || !agent.ctx || !canMountScopedPlugin(agent.ctx)) {
      return { ok: false, pending: true, server: serverName, toolCount: 0, loadedTools: [], message: 'agent 尚未就绪，已登记待创建后自动挂载' }
    }
    if (sessionIdOfAgent(agent)) extraAgents.set(sessionIdOfAgent(agent), agent)

    let overrides = sessionOverrides.get(sid)
    if (!overrides) {
      overrides = new Set()
      sessionOverrides.set(sid, overrides)
    }
    overrides.add(serverName)

    const rec = {
      handle: undefined,
      status: 'loading',
      toolCount: 0,
      mountedAt: Date.now(),
      lastUsedAt: Date.now(),
      loadedTools: [],
      promise: undefined,
    }
    mapForSession.set(serverName, rec)

    const promise = (async () => {
      try {
        const resolvedConfig = buildResolvedConfig(serverName)
        const McpClientPlugin = await resolveMcpClientPlugin()
        if (life.disposed || rec.handle) return { ok: false, server: serverName, toolCount: 0, loadedTools: [] }
        const handle = mountScopedPlugin(agent.ctx, McpClientPlugin, resolvedConfig)
        rec.handle = handle
        const timeoutMs = Number.isFinite(resolvedConfig.startupTimeoutMs) && resolvedConfig.startupTimeoutMs > 0
          ? resolvedConfig.startupTimeoutMs
          : 30000
        await withTimeout(handle, timeoutMs, `挂载 ${serverName} 超时（${timeoutMs}ms）`)
        if (handle?.fiber && isFiberDisposed(handle.fiber)) {
          throw new Error('挂载后 fiber 已失效（已释放）')
        }
        rec.status = 'connected'
        rec.lastUsedAt = Date.now()
        const names = [...new Set(listAgentTools(agent)
          .map(t => (t && typeof t.name === 'string' ? t.name : ''))
          .filter(n => n.startsWith(`mcp__${serverName}__`)))]
        rec.toolCount = names.length
        rec.loadedTools = names
        estimateTokens(listAgentTools(agent).filter(t => names.includes(t?.name)), serverName)
        if (names.length > 0 && state.servers[serverName]) {
          state.servers[serverName].lastKnownToolCount = names.length
          try {
            persist()
          } catch (error) {
            logWarn(`context-guard persist tool count failed: ${messageOf(error)}`)
          }
        }
        return { ok: true, server: serverName, toolCount: names.length, loadedTools: names.slice(0, 30) }
      } catch (error) {
        const msg = messageOf(error)
        rec.status = 'error'
        rec.error = msg
        deleteSessionOverride(sid, serverName)
        if (rec.handle) {
          try { await rec.handle.dispose?.() } catch (error) { logWarn(`context-guard dispose failed handle failed for ${serverName}: ${messageOf(error)}`) }
        }
        throw error instanceof Error ? error : new Error(msg)
      } finally {
        rec.promise = undefined
      }
    })()
    promise.catch(() => {})
    rec.promise = promise
    return promise
  }

  const unmountSessionServer = (sessionId, serverInput) => {
    const serverName = normalizeServerName(serverInput)
    const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId)
    const overrides = sessionOverrides.get(sid)
    if (overrides) {
      overrides.delete(serverName)
      if (overrides.size === 0) sessionOverrides.delete(sid)
    }
    const mapForSession = sessionMounts.get(sid)
    const rec = mapForSession?.get(serverName)
    if (mapForSession && rec) {
      mapForSession.delete(serverName)
      if (mapForSession.size === 0) sessionMounts.delete(sid)
    }
    if (!rec?.handle) return Promise.resolve()
    try {
      return Promise.resolve(rec.handle.dispose?.()).catch((error) => {
        logWarn(`context-guard dispose handle failed for ${serverName}: ${messageOf(error)}`)
      })
    } catch (error) {
      logWarn(`context-guard dispose handle failed for ${serverName}: ${messageOf(error)}`)
      return Promise.resolve()
    }
  }

  const unmountAllForServer = async (serverName) => {
    const tasks = []
    for (const sid of Array.from(sessionMounts.keys())) {
      if (sessionMounts.get(sid)?.has(serverName)) tasks.push(unmountSessionServer(sid, serverName))
    }
    for (const [sid, set] of Array.from(sessionOverrides.entries())) {
      set.delete(serverName)
      if (set.size === 0) sessionOverrides.delete(sid)
    }
    await Promise.allSettled(tasks)
  }

  const runIdleCheck = (now = Date.now()) => {
    const minutes = state.idleUnloadMinutes
    if (!Number.isFinite(minutes) || minutes <= 0) return Promise.resolve()
    const limitMs = minutes * 60000
    const tasks = []
    for (const [sid, map] of Array.from(sessionMounts.entries())) {
      for (const [name, rec] of Array.from(map.entries())) {
        if (rec.status === 'connected' && Number.isFinite(rec.lastUsedAt) && now - rec.lastUsedAt > limitMs) {
          tasks.push(unmountSessionServer(sid, name))
        }
      }
    }
    return Promise.allSettled(tasks)
  }

  return {
    isSessionMounted,
    countMountedSessions,
    getSnapshot,
    deleteSessionOverride,
    ensureMounted,
    unmountSessionServer,
    unmountAllForServer,
    runIdleCheck,
  }
}
