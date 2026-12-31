// lib/context-guard-events.mjs — 全局撤下/回写收编流水线、会话消息事件触发、按需加载 MCP 服务工具。
import { messageOf } from './errors.mjs'
import { extractUserMessageText } from './checkpoints.mjs'
import { extractBearerToken, normalizeServerName, triggerMatches } from './context-guard-utils.mjs'

export function createEventsModule({
  state,
  life,
  sessionMounts,
  sessionOverrides,
  logWarn,
  enqueueStateTask,
  reloadStateIfExternallyModified,
  persist,
  collectAllPatchMcpEntries,
  syncConfigFromPatchToState,
  retractFromPatches,
  computeAutoManageableNames,
  ensureServerEntry,
  hasStoredConfig,
  effectiveModeOf,
  disableLoaderEntries,
  listAgentTools,
  listGlobalTools,
  filterPrefixTools,
  ensureMounted,
  sessionIdOfAgent,
}) {
  const recordGlobalToolCount = (serverName) => {
    const count = filterPrefixTools(listGlobalTools(), serverName).length
    if (count > 0 && state.servers[serverName]) state.servers[serverName].lastKnownToolCount = count
  }

  const runReconcileAuto = async (onlyServers) => {
    if (life.disposed) return
    const targets = computeAutoManageableNames(onlyServers)
    if (targets.length === 0) return
    for (const name of targets) ensureServerEntry(name)
    // 1) 捕获/恢复 config 到 state 并先落盘，保证 config 永不丢
    syncConfigFromPatchToState(targets)
    for (const name of targets) recordGlobalToolCount(name)
    try { persist() } catch (error) { logWarn(`context-guard persist failed: ${messageOf(error)}`) }

    // 2) 撤下各 patch 文件中属于目标 server 的 insert（不动其它文件与非目标 insert）
    const tokenHints = targets.includes('figma')
      ? { figma: extractBearerToken(state.servers.figma?.config?.headers?.Authorization) }
      : {}
    const retractedBy = retractFromPatches(targets, tokenHints)
    const remainingInserts = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    for (const name of targets) {
      const cfg = state.servers[name]
      if (retractedBy.get(name)) cfg.patchFile = retractedBy.get(name)
      cfg.managedInPatch = Boolean(cfg.config) && !remainingInserts.has(name)
    }
    try { persist() } catch (error) { logWarn(`context-guard persist failed: ${messageOf(error)}`) }

    // 3) 禁用运行中的全局 loader entry
    for (const name of targets) {
      const cfg = state.servers[name]
      if (!cfg.config && !cfg.patchEntryId) continue
      await disableLoaderEntries(name, cfg.patchEntryId)
    }
  }

  const reconcileFromPatch = (onlyServers) => {
    const run = () => runReconcileAuto(onlyServers).catch((error) => {
      logWarn(`context-guard reconcile failed: ${messageOf(error)}`)
    })
    return enqueueStateTask(run)
  }

  // ---------- 消息事件与 loader 工具 ----------

  const handleSessionEvent = (session, event) => {
    if (life.disposed) return
    if (life.stateTaskDepth === 0) reloadStateIfExternallyModified()
    if (event?.type === 'tool/result') {
      const rawId = session?.id ?? session?.sessionId
      if (rawId !== undefined && rawId !== null) {
        const sid = String(rawId)
        const map = sessionMounts.get(sid)
        if (map && map.size > 0) {
          let toolName = event?.data?.toolName ?? event?.data?.name ?? event?.data?.message?.toolName ?? event?.data?.message?.name
          if (typeof toolName !== 'string' && Array.isArray(event?.data?.message?.content)) {
            const tc = event.data.message.content.find(b => typeof b?.toolName === 'string')
            if (tc) toolName = tc.toolName
          }
          if (typeof toolName === 'string') {
            for (const name of map.keys()) {
              if (toolName.startsWith(`mcp__${name}__`)) map.get(name).lastUsedAt = Date.now()
            }
          }
        }
      }
      return
    }
    if (!state.enabled || event?.type !== 'user/message') return
    if (event.surfaceOp !== 'append') return
    if (event.data?.source?.kind !== 'user') return
    let text = extractUserMessageText(event?.data)
    if (text === '') {
      if (typeof event?.data?.text === 'string') text = event.data.text
      else if (typeof event?.data?.content === 'string') text = event.data.content
    }
    if (text === '') return
    const rawId = session?.id ?? session?.sessionId
    if (rawId === undefined || rawId === null || String(rawId) === '') return
    const sessionId = String(rawId)
    const lower = text.toLowerCase()
    const insertServerNames = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    const matched = []
    for (const [name, cfg] of Object.entries(state.servers)) {
      const cm = hasStoredConfig(name) || insertServerNames.has(name)
      const mode = effectiveModeOf(name, cm)
      if (mode !== 'auto') continue
      const kws = Array.isArray(cfg.triggers) ? cfg.triggers : []
      if (kws.some(kw => triggerMatches(lower, kw))) {
        matched.push(name)
      }
    }
    if (matched.length === 0) return
    for (const name of matched) {
      let overrides = sessionOverrides.get(sessionId)
      if (!overrides) {
        overrides = new Set()
        sessionOverrides.set(sessionId, overrides)
      }
      overrides.add(name)
      void ensureMounted(sessionId, name).catch((error) => {
        logWarn(`context-guard auto mount failed for ${name} in ${sessionId}: ${messageOf(error)}`)
      })
    }
  }

  const loadServerTools = async (serverInput, agentInput) => {
    const serverName = normalizeServerName(serverInput)
    if (serverName === '') {
      return { ok: false, server: String(serverInput ?? ''), toolCount: 0, loadedTools: [], message: '缺少 server 参数（例如 figma）' }
    }
    const agent = agentInput && typeof agentInput === 'object' ? agentInput : undefined
    const sid = agent ? sessionIdOfAgent(agent) : ''
    if (!sid) {
      return { ok: false, server: serverName, toolCount: 0, loadedTools: [], message: '无法确定当前会话 sessionId（缺少 agent）' }
    }
    try {
      const result = await ensureMounted(sid, serverName, { agent })
      if (result.pending) {
        return { ok: false, server: serverName, toolCount: 0, loadedTools: [], message: result.message }
      }
      const names = Array.isArray(result.loadedTools) && result.loadedTools.length > 0
        ? result.loadedTools
        : listAgentTools(agent).map(t => t?.name ?? '').filter(n => n.startsWith(`mcp__${serverName}__`))
      const toolCount = sessionMounts.get(sid)?.get(serverName)?.toolCount ?? names.length
      const message = names.length > 0
        ? `已为本对话按需挂载 ${serverName} MCP（共 ${toolCount} 个工具），下一轮即可直接调用：${names.slice(0, 8).join(', ')}${names.length > 8 ? ' 等' : ''}`
        : `已为本对话挂载 ${serverName} MCP，但当前尚未发现该服务的工具（连接可能仍在建立中）。`
      return { ok: true, server: serverName, toolCount, loadedTools: names.slice(0, 30), message }
    } catch (error) {
      return {
        ok: false,
        server: serverName,
        toolCount: 0,
        loadedTools: [],
        message: `挂载失败: ${messageOf(error)}`,
      }
    }
  }

  return {
    recordGlobalToolCount,
    reconcileFromPatch,
    handleSessionEvent,
    loadServerTools,
  }
}
