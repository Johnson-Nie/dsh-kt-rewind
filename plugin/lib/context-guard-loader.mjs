// lib/context-guard-loader.mjs — Loader entry 启停、@deepseek-ai/dsh-mcp-client 插件模块解析、生效 config 构建。
import { messageOf } from './errors.mjs'
import { MCP_PLUGIN_NAME, clonePlain } from './context-guard-utils.mjs'

export function createLoaderModule({ getService, logWarn, state }) {
  let cachedMcpClientPlugin = null

  const listLoaderEntries = () => {
    const loader = getService('loader')
    if (!loader || typeof loader.entries !== 'function') return []
    try {
      return [...loader.entries()]
    } catch {
      return []
    }
  }

  const disableLoaderEntries = async (serverName, patchEntryId) => {
    const loader = getService('loader')
    if (!loader || typeof loader.entries !== 'function') return
    for (const entry of listLoaderEntries()) {
      try {
        if (entry?.options?.name !== MCP_PLUGIN_NAME || entry.disabled) continue
        const matchId = patchEntryId ? entry.options?.id === patchEntryId : false
        const matchServer = entry.options?.config?.serverName === serverName
        if ((matchId || matchServer) && typeof entry.update === 'function') {
          await entry.update({ disabled: true })
        }
      } catch (error) {
        logWarn(`context-guard disable loader entry failed for ${serverName}: ${messageOf(error)}`)
      }
    }
  }

  const matchingLoaderEntries = (serverName, patchEntryId) => {
    const out = []
    for (const entry of listLoaderEntries()) {
      if (entry?.options?.name !== MCP_PLUGIN_NAME) continue
      const matchId = patchEntryId ? entry.options?.id === patchEntryId : false
      const matchServer = entry.options?.config?.serverName === serverName
      if (matchId || matchServer) out.push(entry)
    }
    return out
  }

  /**
   * 恢复 patch 后重新启用当前进程里被 disable 的 loader entry。
   * @returns {Promise<boolean>} 无法热启用、需要重启时为 true
   */
  const enableLoaderEntries = async (serverName, patchEntryId) => {
    const loader = getService('loader')
    if (!loader || typeof loader.entries !== 'function') return false
    let restartRequired = false
    for (const entry of matchingLoaderEntries(serverName, patchEntryId)) {
      if (!entry.disabled) continue
      if (typeof entry.update !== 'function') {
        restartRequired = true
        continue
      }
      try {
        await entry.update({ disabled: false })
      } catch (error) {
        logWarn(`context-guard enable loader entry failed for ${serverName}: ${messageOf(error)}`)
        restartRequired = true
      }
    }
    return restartRequired
  }

  const normalizeMcpPluginModule = (ns) => {
    if (!ns) return null
    let p = ns.default ?? ns
    if (p && p.__esModule) p = p.default ?? p
    const Config = p?.Config ?? ns?.Config
    const inject = p?.inject ?? ns?.inject
    if (p && typeof p === 'object' && typeof p.apply === 'function') {
      if (!p.Config && Config) return { ...p, Config, inject: p.inject ?? inject }
      return p
    }
    if (typeof p === 'function') {
      return { apply: p, Config, inject, name: 'dsh-mcp-client' }
    }
    return null
  }

  const resolveMcpClientPlugin = async () => {
    if (cachedMcpClientPlugin) return cachedMcpClientPlugin
    const entries = listLoaderEntries()
    for (const entry of entries) {
      if (entry?.options?.name !== MCP_PLUGIN_NAME) continue
      const normalized = normalizeMcpPluginModule(entry.moduleNamespace)
      if (normalized) {
        cachedMcpClientPlugin = normalized
        return normalized
      }
    }
    for (const entry of entries) {
      try {
        const treeImport = entry?.parent?.tree?.import
        if (typeof treeImport !== 'function') continue
        const mod = await treeImport.call(entry.parent.tree, MCP_PLUGIN_NAME)
        const normalized = normalizeMcpPluginModule(mod)
        if (normalized) {
          cachedMcpClientPlugin = normalized
          return normalized
        }
      } catch {
        // 继续尝试其它 entry
      }
    }
    throw new Error('未找到 dsh-mcp-client 插件模块（loader 中无可用 @deepseek-ai/dsh-mcp-client moduleNamespace）')
  }

  const buildResolvedConfig = (serverName) => {
    const raw = state.servers[serverName]?.config
    let config = clonePlain(raw)
    config.startupTimeoutMs = config.startupTimeoutMs ?? 30000
    config.failOnStartupError = true
    config.reconnect = config.reconnect ?? {
      enabled: true,
      initialDelayMs: 500,
      maxDelayMs: 30000,
      maxAttempts: 10,
    }
    const host = getService('mcpClientHost')
    if (host && typeof host.validate === 'function') {
      try {
        const validated = host.validate(config, ['contextGuard', serverName])
        if (validated && typeof validated === 'object') return validated
      } catch (error) {
        logWarn(`context-guard mcpClientHost.validate failed (using raw config): ${messageOf(error)}`)
      }
    }
    return config
  }

  return {
    listLoaderEntries,
    disableLoaderEntries,
    matchingLoaderEntries,
    enableLoaderEntries,
    normalizeMcpPluginModule,
    resolveMcpClientPlugin,
    buildResolvedConfig,
  }
}
