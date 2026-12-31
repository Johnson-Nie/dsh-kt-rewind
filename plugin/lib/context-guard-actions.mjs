// lib/context-guard-actions.mjs — 模式切换（keep/auto/ask）、全局 defaultMode 变更及动作执行（串行化、带回滚）。
import { messageOf } from './errors.mjs'
import { VALID_MODES, clonePlain, extractBearerToken, normalizeServerName, normalizeTriggers } from './context-guard-utils.mjs'

export function createActionsModule({
  state,
  logWarn,
  enqueueStateTask,
  persist,
  sessionOverrides,
  collectAllPatchMcpEntries,
  syncConfigFromPatchToState,
  retractFromPatches,
  restoreToPatch,
  disableLoaderEntries,
  enableLoaderEntries,
  ensureServerEntry,
  hasStoredConfig,
  canManageWith,
  effectiveModeOf,
  scanServers,
  getSnapshot,
  ensureMounted,
  unmountSessionServer,
  unmountAllForServer,
  reconcileFromPatch,
  recordGlobalToolCount,
}) {
  const applySetMode = async (serverName, mode, sid) => {
    if (!VALID_MODES.has(mode)) throw new Error(`非法 mode：${String(mode)}`)
    const cfg = ensureServerEntry(serverName)
    const beforeCfg = clonePlain(cfg)
    const rollback = () => {
      state.servers[serverName] = beforeCfg
      try {
        persist()
      } catch (error) {
        logWarn(`context-guard rollback persist failed for ${serverName}: ${messageOf(error)}`)
      }
    }

    if (mode === 'auto') {
      try {
        syncConfigFromPatchToState([serverName])
        recordGlobalToolCount(serverName)
        const tokenHints = serverName === 'figma'
          ? { figma: extractBearerToken(state.servers[serverName]?.config?.headers?.Authorization) }
          : {}
        const retractedBy = retractFromPatches([serverName], tokenHints)
        const liveCfg = state.servers[serverName] || cfg
        if (retractedBy.get(serverName)) liveCfg.patchFile = retractedBy.get(serverName)
        const stillHasInsert = collectAllPatchMcpEntries().some(e => e.serverName === serverName)
        liveCfg.managedInPatch = hasStoredConfig(serverName) && !stillHasInsert
        liveCfg.mode = 'auto'
        liveCfg.modeExplicit = true
        liveCfg.acknowledged = true
        liveCfg.updatedAt = Date.now()
        liveCfg.restartRequired = false
        await unmountAllForServer(serverName)
        persist()
        if (hasStoredConfig(serverName)) await disableLoaderEntries(serverName, liveCfg.patchEntryId)
      } catch (error) {
        rollback()
        throw error instanceof Error ? error : new Error(messageOf(error))
      }
    } else {
      // keep / ask：先把 config 写回全局 patch（写失败直接抛错，不改 state）
      try {
        restoreToPatch(serverName)
        await unmountAllForServer(serverName)
        const restartRequired = await enableLoaderEntries(serverName, cfg.patchEntryId)
        cfg.mode = mode
        cfg.modeExplicit = true
        cfg.acknowledged = mode !== 'ask'
        cfg.updatedAt = Date.now()
        cfg.managedInPatch = false
        cfg.restartRequired = restartRequired
        persist()
      } catch (error) {
        rollback()
        throw error instanceof Error ? error : new Error(messageOf(error))
      }
    }
    return getSnapshot(sid)
  }

  const applyDefaultModeChange = async (nextDefaultMode) => {
    if (!VALID_MODES.has(nextDefaultMode)) throw new Error('defaultMode 必须是 auto、keep 或 ask 之一')
    const prevDefaultMode = state.defaultMode
    // 先算变更前各非显式 server 的 effectiveMode
    const candidateNames = new Set([...scanServers().keys(), ...Object.keys(state.servers)])
    const beforeInsertNames = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    const prevModes = new Map()
    for (const name of candidateNames) {
      const cm = hasStoredConfig(name) || beforeInsertNames.has(name)
      prevModes.set(name, effectiveModeOf(name, cm))
    }

    state.defaultMode = nextDefaultMode
    persist()

    const afterInsertNames = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    const toAuto = []
    const toKeep = []
    const toAsk = []
    for (const name of candidateNames) {
      const cfg = state.servers[name]
      if (cfg?.modeExplicit === true) continue // 用户单独点过模式的 server 不覆盖
      const cm = canManageWith(name, afterInsertNames)
      const nextMode = effectiveModeOf(name, cm)
      if (nextMode === prevModes.get(name)) continue
      if (nextMode === 'auto' && cm) toAuto.push(name)
      else if (nextMode === 'keep' && cfg && (cfg.managedInPatch || hasStoredConfig(name))) toKeep.push(name)
      else if (nextMode === 'ask') toAsk.push(name)
    }

    const restoreNames = [...toKeep, ...toAsk]
    const beforeServers = new Map(restoreNames.map(name => [name, clonePlain(state.servers[name])]))
    const processed = []
    try {
      for (const name of restoreNames) {
        restoreToPatch(name)
        await unmountAllForServer(name)
        const cfg = state.servers[name]
        if (!cfg) continue
        cfg.managedInPatch = false
        cfg.restartRequired = await enableLoaderEntries(name, cfg.patchEntryId)
        processed.push(name)
      }
      if (toKeep.length > 0 || toAsk.length > 0) persist()
    } catch (error) {
      for (const name of processed.reverse()) {
        try {
          retractFromPatches([name], {})
          await disableLoaderEntries(name, beforeServers.get(name)?.patchEntryId)
          const snapshot = beforeServers.get(name)
          if (snapshot === undefined) delete state.servers[name]
          else state.servers[name] = snapshot
        } catch (rollbackError) {
          logWarn(`context-guard rollback server ${name} failed: ${messageOf(rollbackError)}`)
        }
      }
      state.defaultMode = prevDefaultMode
      try { persist() } catch (e) { logWarn(`context-guard rollback defaultMode persist failed: ${messageOf(e)}`) }
      throw error
    }
    if (toAuto.length > 0) {
      await reconcileFromPatch(toAuto)
    }
  }

  const applyActionInner = async (op) => {
    if (!op || typeof op !== 'object' || typeof op.action !== 'string') {
      throw new Error('contextGuardAction 需要 action 字段')
    }
    const sid = typeof op.sessionId === 'string' ? op.sessionId : undefined
    switch (op.action) {
      case 'setSettings': {
        if (op.defaultMode !== undefined && !VALID_MODES.has(op.defaultMode)) {
          throw new Error(`非法 defaultMode：${String(op.defaultMode)}`)
        }
        const updates = {}
        if (op.enabled !== undefined) {
          if (typeof op.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
          updates.enabled = op.enabled
        }
        if (op.askOnSession !== undefined) {
          if (typeof op.askOnSession !== 'boolean') throw new Error('askOnSession 必须是布尔值')
          updates.askOnSession = op.askOnSession
        }
        if (op.minTools !== undefined) {
          const n = Number(op.minTools)
          if (!Number.isFinite(n) || n < 0) throw new Error('minTools 必须是非负数字')
          updates.minTools = Math.floor(n)
        }
        if (op.idleUnloadMinutes !== undefined) {
          const n = Number(op.idleUnloadMinutes)
          if (!Number.isFinite(n) || n < 0) throw new Error('idleUnloadMinutes 必须是非负整数')
          updates.idleUnloadMinutes = Math.floor(n)
        }
        const prev = {}
        for (const key of Object.keys(updates)) prev[key] = state[key]
        Object.assign(state, updates)
        try {
          persist()
        } catch (error) {
          Object.assign(state, prev)
          throw error
        }
        if (op.defaultMode !== undefined && op.defaultMode !== state.defaultMode) {
          try {
            await applyDefaultModeChange(op.defaultMode)
          } catch (error) {
            Object.assign(state, prev)
            try { persist() } catch (e) { logWarn(`context-guard rollback settings persist failed: ${messageOf(e)}`) }
            throw error
          }
        }
        return getSnapshot(sid)
      }
      case 'setMode': {
        const serverName = normalizeServerName(op.server)
        if (!serverName) throw new Error('setMode 需要 server')
        return applySetMode(serverName, op.mode, sid)
      }
      case 'acknowledge': {
        const serverName = normalizeServerName(op.server)
        if (!serverName) throw new Error('acknowledge 需要 server')
        const cfg = ensureServerEntry(serverName)
        cfg.acknowledged = true
        cfg.updatedAt = Date.now()
        persist()
        return getSnapshot(sid)
      }
      case 'setTriggers': {
        const serverName = normalizeServerName(op.server)
        if (!serverName) throw new Error('setTriggers 需要 server')
        if (!Array.isArray(op.triggers)) throw new Error('setTriggers 需要 triggers 数组')
        const cfg = ensureServerEntry(serverName)
        cfg.triggers = normalizeTriggers(op.triggers)
        cfg.updatedAt = Date.now()
        persist()
        return getSnapshot(sid)
      }
      case 'enableForSession': {
        const serverName = normalizeServerName(op.server)
        if (!serverName) throw new Error('enableForSession 需要 server')
        if (typeof op.sessionId !== 'string' || op.sessionId.trim() === '') throw new Error('enableForSession 需要 sessionId')
        if (typeof op.enabled !== 'boolean') throw new Error('enableForSession 需要布尔 enabled')
        const targetSid = op.sessionId
        if (op.enabled) {
          let overrides = sessionOverrides.get(targetSid)
          if (!overrides) {
            overrides = new Set()
            sessionOverrides.set(targetSid, overrides)
          }
          overrides.add(serverName)
          try {
            await ensureMounted(targetSid, serverName)
          } catch (error) {
            logWarn(`context-guard enableForSession mount failed: ${messageOf(error)}`)
          }
        } else {
          await unmountSessionServer(targetSid, serverName)
        }
        return getSnapshot(targetSid)
      }
      default:
        throw new Error(`未知 contextGuardAction：${op.action}`)
    }
  }

  const applyAction = (op) => enqueueStateTask(() => applyActionInner(op))

  return { applyAction }
}
