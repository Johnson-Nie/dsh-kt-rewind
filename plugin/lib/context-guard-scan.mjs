// lib/context-guard-scan.mjs — server 条目与状态扫描、config 恢复、可管理性/effectiveMode 判定、自动收编名单。
import { messageOf } from './errors.mjs'
import { defaultTriggers, parsePatchServerNames, shortenPath } from './context-guard-utils.mjs'

export function createScanModule({
  state,
  logWarn,
  patchPaths,
  readPatchTextAt,
  collectPatchMcpEntries,
  collectAllPatchMcpEntries,
  recoverConfigFromPatchText,
  readFigmaMetaFromText,
  findLoaderMcpEntryConfig,
  mergeConfig,
  listGlobalTools,
  persist,
}) {
  const ensureServerEntry = (serverName) => {
    let cfg = state.servers[serverName]
    if (!cfg) {
      cfg = {
        mode: state.defaultMode,
        modeExplicit: false,
        triggers: defaultTriggers(serverName),
        acknowledged: false,
        updatedAt: Date.now(),
      }
      state.servers[serverName] = cfg
    }
    return cfg
  }

  const hasStoredConfig = (serverName) => {
    const c = state.servers[serverName]?.config
    return Boolean(c && typeof c === 'object' && !Array.isArray(c))
  }

  /**
   * 为缺少 config 的 server 恢复配置：优先 loader entry 内存，其次受管块注释。
   * 只读受管块内的元数据，不会把其它 server 的 token/url 串过来。
   */
  const recoverConfigForName = (serverName) => {
    const cfg = state.servers[serverName] || ensureServerEntry(serverName)
    if (hasStoredConfig(serverName)) return false
    const fromLoader = findLoaderMcpEntryConfig(serverName)
    if (fromLoader && fromLoader.config && Object.keys(fromLoader.config).length > 1) {
      cfg.config = mergeConfig(cfg.config, fromLoader.config)
      cfg.patchEntryId = fromLoader.id || cfg.patchEntryId || `mcp-${serverName}`
      if (!cfg.patchFile && patchPaths.length > 0) cfg.patchFile = patchPaths[patchPaths.length - 1]
      return true
    }
    for (const filePath of patchPaths) {
      const text = readPatchTextAt(filePath)
      const recovered = recoverConfigFromPatchText(text, serverName)
      if (!recovered) continue
      cfg.config = recovered
      cfg.patchEntryId = cfg.patchEntryId || `mcp-${serverName}`
      cfg.patchFile = cfg.patchFile || filePath
      const meta = readFigmaMetaFromText(text)
      if (meta.expiresAt) cfg.figmaExpiresAt = meta.expiresAt
      if (meta.refreshB64) cfg.figmaRefreshB64 = meta.refreshB64
      return true
    }
    return false
  }

  const canManageWith = (serverName, insertServerNames) => insertServerNames.has(serverName) || hasStoredConfig(serverName)

  const effectiveModeOf = (serverName, canManage) => {
    if (!canManage) return 'keep'
    const cfg = state.servers[serverName]
    return cfg?.modeExplicit ? cfg.mode : state.defaultMode
  }

  const scanServers = () => {
    const map = new Map()
    const ensure = (name) => {
      let entry = map.get(name)
      if (!entry) {
        entry = { hasInsert: false, configFile: null, source: '已配置（暂未挂载工具）' }
        map.set(name, entry)
      }
      return entry
    }
    for (const filePath of patchPaths) {
      const text = readPatchTextAt(filePath)
      if (text === '') continue
      const shortPath = shortenPath(filePath)
      // 真实 insert 项：标记 hasInsert 与来源文件
      const insertNames = new Set()
      for (const entry of collectPatchMcpEntries(text)) {
        insertNames.add(entry.serverName)
      }
      for (const name of insertNames) {
        const entry = ensure(name)
        if (!entry.hasInsert) {
          entry.hasInsert = true
          entry.inPatch = true
          entry.configFile = filePath
          entry.source = `全局 patch: ${shortPath}`
        }
      }
      // 其它非 insert 但出现 serverName 的配置引用（过滤 # 注释行）：只用于发现名字，不标成可收编 insert
      for (const name of parsePatchServerNames(text)) {
        if (!insertNames.has(name) && !map.has(name)) {
          const entry = ensure(name)
          entry.configFile = filePath
          entry.source = `全局 patch 配置: ${shortPath}`
        }
      }
    }
    for (const tool of listGlobalTools()) {
      const name = tool && typeof tool.name === 'string' ? tool.name : ''
      const m = /^mcp__(.+?)__(.+)$/u.exec(name)
      if (!m) continue
      ensure(m[1])
    }
    for (const name of Object.keys(state.servers)) {
      const entry = ensure(name)
      const cfg = state.servers[name]
      if (!entry.hasInsert) {
        if (cfg.config) {
          entry.source = cfg.managedInPatch
            ? `按需托管（已收编自 ${shortenPath(cfg.patchFile || patchPaths[0] || '')}）`
            : '按需配置库'
          if (cfg.patchFile || patchPaths[0]) entry.configFile = cfg.patchFile || patchPaths[0]
        } else if (entry.source === '已配置（暂未挂载工具）') {
          entry.source = '运行时挂载（由运行时插件提供，无法由本插件独立卸载）'
        }
      }
    }
    // 无真实 insert 且无 stored config 的 server：统一给运行时说明（canManage 为 false）
    for (const [name, entry] of map) {
      if (!entry.hasInsert && !hasStoredConfig(name)) {
        entry.source = '运行时挂载（由运行时插件提供，无法由本插件独立卸载）'
      }
    }
    return map
  }

  const computeAutoManageableNames = (onlyServers) => {
    const allEntries = collectAllPatchMcpEntries()
    const insertServerNames = new Set(allEntries.map(e => e.serverName))
    const candidates = new Set([...Object.keys(state.servers), ...insertServerNames])
    // 先为 state 里已有但缺 config 的 server 尝试从注释块恢复 config，再判断 canManage（避免鸡生蛋漏判）
    const missingConfigNames = [...candidates].filter(name => !hasStoredConfig(name))
    if (missingConfigNames.length > 0) {
      let recoveredAny = false
      for (const name of missingConfigNames) {
        if (recoverConfigForName(name)) recoveredAny = true
      }
      if (recoveredAny) {
        try {
          persist()
        } catch (error) {
          logWarn(`context-guard persist after config recovery failed: ${messageOf(error)}`)
        }
      }
    }
    const out = []
    for (const name of candidates) {
      if (onlyServers && !onlyServers.includes(name)) continue
      const cm = canManageWith(name, insertServerNames)
      if (cm && effectiveModeOf(name, cm) === 'auto') out.push(name)
    }
    return out
  }

  return {
    ensureServerEntry,
    hasStoredConfig,
    recoverConfigForName,
    canManageWith,
    effectiveModeOf,
    scanServers,
    computeAutoManageableNames,
  }
}
