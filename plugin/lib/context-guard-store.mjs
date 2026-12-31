// lib/context-guard-store.mjs — Context Guard 状态持久化/指纹重载、串行任务队列、宿主服务与工具自省。
import fs from 'node:fs'
import { messageOf } from './errors.mjs'
import {
  DEFAULT_IDLE_UNLOAD_MINUTES,
  VALID_MODES,
  clonePlain,
  defaultTriggers,
  hashText,
  normalizeServerName,
  normalizeTriggers,
  writeJsonAtomicSync,
} from './context-guard-utils.mjs'

export function createStoreModule({ ctx, storePath, logWarn, life }) {
  let state = {
    version: 2,
    enabled: true,
    askOnSession: true,
    minTools: 10,
    idleUnloadMinutes: DEFAULT_IDLE_UNLOAD_MINUTES,
    defaultMode: 'auto',
    servers: {},
  }
  /** @type {Map<string, {count: number, estimatedTokens: number}>} */
  const toolStatsCache = new Map()

  const resetStateToDefault = () => {
    // 就地重置：state 对象引用保持不变，供各职责模块共享读取
    state.version = 2
    state.enabled = true
    state.askOnSession = true
    state.minTools = 10
    state.idleUnloadMinutes = DEFAULT_IDLE_UNLOAD_MINUTES
    state.defaultMode = 'auto'
    state.servers = {}
    toolStatsCache.clear()
  }

  const loadState = (preloadedText) => {
    let text = preloadedText
    if (text === undefined) {
      try {
        text = fs.readFileSync(storePath, 'utf8')
      } catch (error) {
        if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') {
          logWarn(`context-guard state read failed: ${messageOf(error)}`)
        }
        return
      }
    }
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object') return
      if (typeof parsed.enabled === 'boolean') state.enabled = parsed.enabled
      if (typeof parsed.askOnSession === 'boolean') state.askOnSession = parsed.askOnSession
      if (Number.isFinite(parsed.minTools) && parsed.minTools >= 0) state.minTools = Math.floor(parsed.minTools)
      if (Number.isFinite(parsed.idleUnloadMinutes) && parsed.idleUnloadMinutes >= 0) {
        state.idleUnloadMinutes = Math.floor(parsed.idleUnloadMinutes)
      }
      if (VALID_MODES.has(parsed.defaultMode)) state.defaultMode = parsed.defaultMode
      const rawServers = parsed.servers && typeof parsed.servers === 'object' ? parsed.servers : {}
      for (const [rawName, rawCfg] of Object.entries(rawServers)) {
        const name = normalizeServerName(rawName)
        if (!name || !rawCfg || typeof rawCfg !== 'object') continue
        const entry = {
          mode: VALID_MODES.has(rawCfg.mode) ? rawCfg.mode : 'ask',
          modeExplicit: typeof rawCfg.modeExplicit === 'boolean' ? rawCfg.modeExplicit : rawCfg.mode === 'keep',
          triggers: normalizeTriggers(rawCfg.triggers, defaultTriggers(name)),
          acknowledged: rawCfg.acknowledged === true,
          updatedAt: Number.isFinite(rawCfg.updatedAt) ? rawCfg.updatedAt : Date.now(),
        }
        if (rawCfg.config && typeof rawCfg.config === 'object' && !Array.isArray(rawCfg.config)) {
          entry.config = clonePlain(rawCfg.config)
        }
        if (typeof rawCfg.patchEntryId === 'string' && rawCfg.patchEntryId !== '') entry.patchEntryId = rawCfg.patchEntryId
        if (typeof rawCfg.patchFile === 'string' && rawCfg.patchFile !== '') entry.patchFile = rawCfg.patchFile
        if (typeof rawCfg.managedInPatch === 'boolean') entry.managedInPatch = rawCfg.managedInPatch
        if (typeof rawCfg.restartRequired === 'boolean') entry.restartRequired = rawCfg.restartRequired
        if (typeof rawCfg.figmaExpiresAt === 'string') entry.figmaExpiresAt = rawCfg.figmaExpiresAt
        if (typeof rawCfg.figmaRefreshB64 === 'string') entry.figmaRefreshB64 = rawCfg.figmaRefreshB64
        if (Number.isFinite(rawCfg.lastKnownToolCount) && rawCfg.lastKnownToolCount >= 0) {
          entry.lastKnownToolCount = Math.floor(rawCfg.lastKnownToolCount)
        }
        state.servers[name] = entry
      }
    } catch (error) {
      logWarn(`context-guard state parse failed (using defaults): ${messageOf(error)}`)
      resetStateToDefault()
    }
  }

  let lastPersistedHash = null
  const noteStoreFingerprint = () => {
    try {
      lastPersistedHash = hashText(fs.readFileSync(storePath, 'utf8'))
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === 'ENOENT') lastPersistedHash = null
    }
  }

  const persist = () => {
    const text = writeJsonAtomicSync(storePath, {
      version: 2,
      enabled: state.enabled,
      askOnSession: state.askOnSession,
      minTools: state.minTools,
      idleUnloadMinutes: state.idleUnloadMinutes,
      defaultMode: state.defaultMode,
      servers: state.servers,
    })
    lastPersistedHash = hashText(text)
  }

  /** 磁盘 state 被外部更新（内容哈希变化）时重新读入内存；文件被删时回到默认 state。 */
  const reloadStateIfExternallyModified = () => {
    if (life.disposed) return
    let text
    try {
      text = fs.readFileSync(storePath, 'utf8')
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === 'ENOENT') {
        if (lastPersistedHash !== null || Object.keys(state.servers).length > 0 || state.defaultMode !== 'auto') {
          resetStateToDefault()
        }
        lastPersistedHash = null
        return
      }
      logWarn(`context-guard state reload read failed: ${messageOf(error)}`)
      return
    }
    const hash = hashText(text)
    if (lastPersistedHash !== null && hash === lastPersistedHash) return
    resetStateToDefault()
    loadState(text)
    lastPersistedHash = hash
  }

  loadState()
  noteStoreFingerprint()

  /** @type {Map<string, Set<string>>} */
  const sessionOverrides = new Map()
  /** @type {Map<string, Map<string, {handle?: any, status: 'loading'|'connected'|'error', toolCount: number, mountedAt: number, lastUsedAt: number, error?: string, loadedTools?: string[], promise?: Promise<any>}>>} */
  const sessionMounts = new Map()
  /** @type {Map<string, any>} */
  const extraAgents = new Map()
  let stateChain = Promise.resolve()
  const enqueueStateTask = (fn) => {
    if (life.stateTaskDepth > 0) return Promise.resolve().then(fn)
    const run = async () => {
      life.stateTaskDepth += 1
      try {
        reloadStateIfExternallyModified()
        return await fn()
      } finally {
        life.stateTaskDepth -= 1
      }
    }
    stateChain = stateChain.then(run, run)
    return stateChain
  }

  const getService = (name) => {
    try {
      if (typeof ctx.get === 'function') {
        const value = ctx.get(name)
        if (value !== undefined && value !== null) return value
      }
    } catch {
      // 继续走属性兜底
    }
    try {
      return ctx[name]
    } catch {
      return undefined
    }
  }

  const sessionIdOfAgent = (agent) => {
    const id = agent?.session?.id ?? agent?.id ?? agent?.sessionId
    return id === undefined || id === null ? '' : String(id)
  }

  const findAgentBySessionId = (sessionId, rawId) => {
    const svc = getService('agents')
    if (svc && typeof svc.get === 'function') {
      for (const key of [rawId, sessionId]) {
        if (key === undefined || key === null) continue
        try {
          const hit = svc.get(key)
          if (hit) return hit
        } catch {
          // 尝试下一个 key
        }
      }
    }
    const fromExtra = extraAgents.get(sessionId)
    if (fromExtra) return fromExtra
    if (svc && typeof svc.list === 'function') {
      try {
        for (const a of svc.list()) if (sessionIdOfAgent(a) === sessionId) return a
      } catch { /* ignore */ }
    }
    if (svc && typeof svc.values === 'function') {
      try {
        for (const a of svc.values()) if (sessionIdOfAgent(a) === sessionId) return a
      } catch { /* ignore */ }
    }
    return undefined
  }

  const safeGetAll = (toolsObj, scope) => {
    if (!toolsObj || typeof toolsObj.getAll !== 'function') return undefined
    try {
      const res = toolsObj.getAll(scope)
      if (Array.isArray(res)) return res
      if (res && typeof res[Symbol.iterator] === 'function') return [...res]
    } catch {
      // 尝试无参调用
    }
    try {
      const res = toolsObj.getAll()
      if (Array.isArray(res)) return res
      if (res && typeof res[Symbol.iterator] === 'function') return [...res]
    } catch {
      return undefined
    }
    return undefined
  }

  const listAgentTools = (agent) => {
    const fromAgent = safeGetAll(agent?.ctx?.tools, agent)
    if (Array.isArray(fromAgent)) return fromAgent
    const fromGlobal = safeGetAll(getService('tools'), agent)
    if (Array.isArray(fromGlobal)) return fromGlobal
    return []
  }

  const listGlobalTools = () => {
    const fromGlobal = safeGetAll(getService('tools'), undefined)
    if (Array.isArray(fromGlobal)) return fromGlobal
    return []
  }

  const filterPrefixTools = (tools, serverName) => {
    const prefix = `mcp__${serverName}__`
    return tools.filter(t => typeof t?.name === 'string' && t.name.startsWith(prefix))
  }

  const estimateTokens = (tools, serverName) => {
    if (tools.length === 0) return 0
    let estimatedTokens
    try {
      const jsonLen = JSON.stringify(tools).length
      estimatedTokens = Math.ceil(jsonLen / 4)
    } catch {
      estimatedTokens = 0
    }
    toolStatsCache.set(serverName, { count: tools.length, estimatedTokens })
    return estimatedTokens
  }


  loadState()
  noteStoreFingerprint()

  return {
    state,
    sessionOverrides,
    sessionMounts,
    extraAgents,
    enqueueStateTask,
    reloadStateIfExternallyModified,
    persist,
    getService,
    sessionIdOfAgent,
    findAgentBySessionId,
    listAgentTools,
    listGlobalTools,
    filterPrefixTools,
    estimateTokens,
  }
}
