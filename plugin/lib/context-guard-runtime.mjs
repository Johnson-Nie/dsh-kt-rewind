// lib/context-guard-runtime.mjs — Context Guard 装配与生命周期：路径解析、职责模块接线、启动初始化、事件/watcher/定时器、工具注册与 dispose。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { messageOf } from './errors.mjs'
import { resolveProfileName } from './context-guard-utils.mjs'
import { createStoreModule } from './context-guard-store.mjs'
import { createLoaderModule } from './context-guard-loader.mjs'
import { createPatchModule } from './context-guard-patch.mjs'
import { createScanModule } from './context-guard-scan.mjs'
import { createMountModule } from './context-guard-mount.mjs'
import { createEventsModule } from './context-guard-events.mjs'
import { createActionsModule } from './context-guard-actions.mjs'
import { registerLoadMcpTool } from './context-guard-tool.mjs'

export function createContextGuard({ ctx, dataDir, logger, warn: warnOpt, patchFilePath, patchFilePaths, watch = true } = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('createContextGuard requires ctx')
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  const rootDir = typeof dataDir === 'string' && dataDir.trim() !== ''
    ? dataDir
    : path.join(dshHome, 'kt-rewind')
  const storePath = path.join(rootDir, 'context-guard.json')

  // patch 文件列表：显式 patchFilePaths > patchFilePath（null 表示禁用 patch）> 默认 [home, profile(若存在)]
  const computeDefaultPatchPaths = () => {
    const homePatch = path.join(dshHome, 'cordis.patch.yml')
    const profilePatch = path.join(dshHome, 'profiles', resolveProfileName(), 'cordis.patch.yml')
    const list = [homePatch]
    if (fs.existsSync(profilePatch)) list.push(profilePatch)
    return [...new Set(list)]
  }
  let patchPaths
  if (Array.isArray(patchFilePaths)) {
    patchPaths = patchFilePaths.filter(p => typeof p === 'string' && p.trim() !== '')
  } else if (patchFilePath === null) {
    patchPaths = []
  } else if (typeof patchFilePath === 'string' && patchFilePath.trim() !== '') {
    patchPaths = [patchFilePath]
  } else {
    patchPaths = computeDefaultPatchPaths()
  }
  patchPaths = [...new Set(patchPaths)]

  const logWarn = (msg) => {
    try {
      if (typeof warnOpt === 'function') warnOpt(msg)
      else if (typeof logger?.warn === 'function') logger.warn(msg)
    } catch {
      // logger 不可用时静默
    }
  }

  const life = { disposed: false, stateTaskDepth: 0 }
  /** @type {Array<() => void>} */
  const cleanups = []
  /** @type {Array<import('node:fs').FSWatcher>} */
  const patchWatchers = []
  let watchDebounceTimer = null
  let idleTimer = null
  let disposePromise = null

  const storeApi = createStoreModule({ ctx, storePath, logWarn, life })
  const {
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
  } = storeApi
  const loaderApi = createLoaderModule({ getService, logWarn, state })
  let scanApi
  const patchApi = createPatchModule({
    rootDir,
    patchPaths,
    state,
    logWarn,
    listLoaderEntries: loaderApi.listLoaderEntries,
    recoverConfigForName: (...args) => scanApi.recoverConfigForName(...args),
  })
  scanApi = createScanModule({
    state,
    logWarn,
    patchPaths,
    readPatchTextAt: patchApi.readPatchTextAt,
    collectPatchMcpEntries: patchApi.collectPatchMcpEntries,
    collectAllPatchMcpEntries: patchApi.collectAllPatchMcpEntries,
    recoverConfigFromPatchText: patchApi.recoverConfigFromPatchText,
    readFigmaMetaFromText: patchApi.readFigmaMetaFromText,
    findLoaderMcpEntryConfig: patchApi.findLoaderMcpEntryConfig,
    mergeConfig: patchApi.mergeConfig,
    listGlobalTools,
    persist,
  })
  const mountApi = createMountModule({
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
    buildResolvedConfig: loaderApi.buildResolvedConfig,
    resolveMcpClientPlugin: loaderApi.resolveMcpClientPlugin,
    scanServers: scanApi.scanServers,
    hasStoredConfig: scanApi.hasStoredConfig,
    canManageWith: scanApi.canManageWith,
    effectiveModeOf: scanApi.effectiveModeOf,
    syncConfigFromPatchToState: patchApi.syncConfigFromPatchToState,
    collectAllPatchMcpEntries: patchApi.collectAllPatchMcpEntries,
  })
  const eventsApi = createEventsModule({
    state,
    life,
    sessionMounts,
    sessionOverrides,
    logWarn,
    enqueueStateTask,
    reloadStateIfExternallyModified,
    persist,
    collectAllPatchMcpEntries: patchApi.collectAllPatchMcpEntries,
    syncConfigFromPatchToState: patchApi.syncConfigFromPatchToState,
    retractFromPatches: patchApi.retractFromPatches,
    computeAutoManageableNames: scanApi.computeAutoManageableNames,
    ensureServerEntry: scanApi.ensureServerEntry,
    hasStoredConfig: scanApi.hasStoredConfig,
    effectiveModeOf: scanApi.effectiveModeOf,
    disableLoaderEntries: loaderApi.disableLoaderEntries,
    listAgentTools,
    listGlobalTools,
    filterPrefixTools,
    ensureMounted: mountApi.ensureMounted,
    sessionIdOfAgent,
  })
  const actionsApi = createActionsModule({
    state,
    logWarn,
    enqueueStateTask,
    persist,
    sessionOverrides,
    collectAllPatchMcpEntries: patchApi.collectAllPatchMcpEntries,
    syncConfigFromPatchToState: patchApi.syncConfigFromPatchToState,
    retractFromPatches: patchApi.retractFromPatches,
    restoreToPatch: patchApi.restoreToPatch,
    disableLoaderEntries: loaderApi.disableLoaderEntries,
    enableLoaderEntries: loaderApi.enableLoaderEntries,
    ensureServerEntry: scanApi.ensureServerEntry,
    hasStoredConfig: scanApi.hasStoredConfig,
    canManageWith: scanApi.canManageWith,
    effectiveModeOf: scanApi.effectiveModeOf,
    scanServers: scanApi.scanServers,
    getSnapshot: mountApi.getSnapshot,
    ensureMounted: mountApi.ensureMounted,
    unmountSessionServer: mountApi.unmountSessionServer,
    unmountAllForServer: mountApi.unmountAllForServer,
    reconcileFromPatch: eventsApi.reconcileFromPatch,
    recordGlobalToolCount: eventsApi.recordGlobalToolCount,
  })
  const { ensureMounted, unmountSessionServer, getSnapshot, runIdleCheck } = mountApi
  const { recordGlobalToolCount, reconcileFromPatch, handleSessionEvent, loadServerTools } = eventsApi
  const { applyAction } = actionsApi
  const { ensureServerEntry, hasStoredConfig, computeAutoManageableNames } = scanApi
  const { syncConfigFromPatchToState, ownPatchWrites, readPatchTextAt, isWritingPatch } = patchApi

  // ---------- 生命周期清理 ----------

  const dispose = () => {
    if (life.disposed) return disposePromise ?? Promise.resolve()
    life.disposed = true
    if (idleTimer) {
      clearInterval(idleTimer)
      idleTimer = null
    }
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer)
      watchDebounceTimer = null
    }
    while (patchWatchers.length > 0) {
      const w = patchWatchers.pop()
      try { w.close() } catch { /* ignore */ }
    }
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      try { fn() } catch { /* ignore */ }
    }
    const disposeTasks = []
    for (const map of sessionMounts.values()) {
      for (const rec of map.values()) {
        if (rec.handle) {
          try {
            disposeTasks.push(Promise.resolve(rec.handle.dispose()).catch(() => {}))
          } catch { /* ignore */ }
        }
      }
    }
    sessionMounts.clear()
    sessionOverrides.clear()
    extraAgents.clear()
    disposePromise = Promise.allSettled(disposeTasks).then(() => undefined)
    return disposePromise
  }

  const pushCleanup = (maybeDisposer) => {
    if (typeof maybeDisposer === 'function') cleanups.push(maybeDisposer)
  }

  // 启动初始化：先确保默认项落盘，再对所有 effectiveMode === 'auto' 且可管理的 server 自动收编
  // （含干净首启新默认出来的 auto server，以及 defaultMode: 'auto' 下 profile patch 中的 server）。
  let ready = Promise.resolve()
  try {
    const autoTargets = computeAutoManageableNames()
    if (autoTargets.length > 0) {
      for (const name of autoTargets) ensureServerEntry(name)
      syncConfigFromPatchToState(autoTargets)
      for (const name of autoTargets) recordGlobalToolCount(name)
      persist()
      ready = reconcileFromPatch(autoTargets)
    }
  } catch (error) {
    logWarn(`context-guard initial reconcile failed: ${messageOf(error)}`)
  }

  if (typeof ctx.on === 'function') {
    pushCleanup(ctx.on('agent/created', (payload) => {
      if (life.disposed) return
      const agent = payload && payload.ctx ? payload : (payload?.agent ?? payload)
      if (!agent || typeof agent !== 'object') return
      const sid = sessionIdOfAgent(agent)
      if (!sid) return
      extraAgents.set(sid, agent)
      if (!state.enabled) return
      const overrides = sessionOverrides.get(sid)
      if (!overrides || overrides.size === 0) return
      for (const name of overrides) {
        void ensureMounted(sid, name, { agent }).catch((error) => {
          logWarn(`context-guard agent/created auto mount failed: ${messageOf(error)}`)
        })
      }
    }))
    pushCleanup(ctx.on('agent/disposed', (payload) => {
      const agent = payload?.agent ?? payload
      const sid = agent && typeof agent === 'object' ? sessionIdOfAgent(agent) : (typeof payload === 'string' ? payload : '')
      for (const [key, ref] of extraAgents) {
        if (ref === agent || (sid && key === sid)) extraAgents.delete(key)
      }
      if (sid) {
        const map = sessionMounts.get(sid)
        if (map) {
          for (const rec of map.values()) {
            if (rec.handle) {
              try { void Promise.resolve(rec.handle.dispose()).catch(() => {}) } catch { /* ignore */ }
            }
          }
        }
        sessionMounts.delete(sid)
        sessionOverrides.delete(sid)
      }
    }))
    pushCleanup(ctx.on('session/event', (sessionOrEvent, maybeEvent) => {
      try {
        if (maybeEvent !== undefined) handleSessionEvent(sessionOrEvent, maybeEvent)
        else handleSessionEvent(sessionOrEvent?.session, sessionOrEvent)
      } catch (error) {
        logWarn(`context-guard session/event failed: ${messageOf(error)}`)
      }
    }))
  }

  // 各 patch 文件目录 watcher（home 与 profile 目录不同则分别监听；500ms 防抖；unref；dispose 全关）
  if (watch !== false && patchPaths.length > 0 && typeof fs.watch === 'function') {
    for (const filePath of patchPaths) {
      if (!ownPatchWrites.has(filePath)) ownPatchWrites.set(filePath, readPatchTextAt(filePath))
    }
    const dirToBaseNames = new Map()
    for (const filePath of patchPaths) {
      const dir = path.dirname(filePath)
      let set = dirToBaseNames.get(dir)
      if (!set) {
        set = new Set()
        dirToBaseNames.set(dir, set)
      }
      set.add(path.basename(filePath))
    }
    for (const [dir, baseNames] of dirToBaseNames) {
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
          if (life.disposed || isWritingPatch()) return
          if (filename && !baseNames.has(path.basename(String(filename)))) return
          if (watchDebounceTimer) clearTimeout(watchDebounceTimer)
          watchDebounceTimer = setTimeout(() => {
            watchDebounceTimer = null
            if (life.disposed || isWritingPatch()) return
            const externalChanged = patchPaths.some((filePath) => ownPatchWrites.get(filePath) !== readPatchTextAt(filePath))
            if (!externalChanged) return
            void reconcileFromPatch()
          }, 500)
          watchDebounceTimer.unref?.()
        })
        watcher.unref?.()
        patchWatchers.push(watcher)
      } catch (error) {
        logWarn(`context-guard fs.watch failed (${dir}): ${messageOf(error)}`)
      }
    }
  }

  idleTimer = setInterval(() => {
    void runIdleCheck()
  }, 60000)
  idleTimer.unref?.()


  registerLoadMcpTool({
    ctx,
    state,
    hasStoredConfig,
    collectAllPatchMcpEntries: patchApi.collectAllPatchMcpEntries,
    loadServerTools,
    logWarn,
  })


  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => dispose(), 'kt-rewind.context-guard.dispose')
  }

  return {
    getSnapshot,
    applyAction,
    handleSessionEvent,
    loadServerTools,
    ensureMounted,
    unmountSessionServer,
    reconcileFromPatch,
    _runIdleCheck: runIdleCheck,
    sessionMounts,
    sessionOverrides,
    ready,
    dispose,
    storePath,
    patchPaths: [...patchPaths],
  }
}
