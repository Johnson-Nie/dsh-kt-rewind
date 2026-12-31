// lib/context-guard-patch.mjs — patch 多文件读写与备份、dsh-mcp-client 条目提取、Figma 托管块解析、config 恢复/同步/撤下/回写。
import fs from 'node:fs'
import path from 'node:path'
import YAML, { parseDocument } from 'yaml'
import { messageOf } from './errors.mjs'
import {
  FIGMA_DEFAULT_URL,
  FIGMA_MARK_END,
  FIGMA_MARK_START,
  MCP_PLUGIN_NAME,
  clonePlain,
  extractBearerToken,
} from './context-guard-utils.mjs'

export function createPatchModule({ rootDir, patchPaths, state, logWarn, listLoaderEntries, recoverConfigForName }) {
  // ---------- patch 多文件读取 / 写入 ----------

  const readPatchTextAt = (filePath) => {
    if (!filePath) return ''
    try {
      return fs.readFileSync(filePath, 'utf8')
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') {
        logWarn(`context-guard patch read failed (${filePath}): ${messageOf(error)}`)
      }
      return ''
    }
  }

  const backedUpPatchFiles = new Set()
  /** 记录本进程写出的 patch 内容，fs.watch 事件到达时据此跳过自写触发的 reconcile。 */
  const ownPatchWrites = new Map()
  let writingPatch = false
  const writePatchTextAtomic = (filePath, nextText) => {
    if (!filePath) return
    const dir = path.dirname(filePath)
    fs.mkdirSync(dir, { recursive: true })
    if (!backedUpPatchFiles.has(filePath) && fs.existsSync(filePath)) {
      try {
        const backupDir = path.join(rootDir, 'backups')
        fs.mkdirSync(backupDir, { recursive: true })
        let backupPath = path.join(backupDir, `cordis.patch.yml.${Date.now()}.bak`)
        let counter = 0
        while (fs.existsSync(backupPath)) {
          counter += 1
          backupPath = path.join(backupDir, `cordis.patch.yml.${Date.now()}-${counter}.bak`)
        }
        fs.copyFileSync(filePath, backupPath)
        backedUpPatchFiles.add(filePath)
      } catch (error) {
        logWarn(`context-guard patch backup failed: ${messageOf(error)}`)
      }
    }
    const tmp = path.join(dir, `.cordis.patch.yml.kt-guard-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`)
    writingPatch = true
    try {
      fs.writeFileSync(tmp, nextText, 'utf8')
      fs.renameSync(tmp, filePath)
      ownPatchWrites.set(filePath, nextText)
    } finally {
      writingPatch = false
      try { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    }
  }

  /**
   * 提取文本里所有 dsh-mcp-client 的真实 insert 项（忽略注释与非 insert 条目）。
   */
  const collectPatchMcpEntries = (text, filePath) => {
    const out = []
    if (!text || !text.trim()) return out
    try {
      const parsed = YAML.parse(text, { logLevel: 'silent' })
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!Array.isArray(item?.insert)) continue
          for (const pluginItem of item.insert) {
            const serverName = pluginItem?.config?.serverName
            if (typeof serverName !== 'string' || serverName === '') continue
            if (pluginItem?.name !== MCP_PLUGIN_NAME) continue
            const entry = { serverName, config: clonePlain(pluginItem.config) }
            if (filePath) entry.filePath = filePath
            if (typeof pluginItem.id === 'string' && pluginItem.id !== '') entry.id = pluginItem.id
            out.push(entry)
          }
        }
      }
    } catch (error) {
      logWarn(`context-guard patch YAML parse failed (${filePath || ''}): ${messageOf(error)}`)
    }
    return out
  }

  const collectAllPatchMcpEntries = () => {
    const out = []
    for (const filePath of patchPaths) {
      const text = readPatchTextAt(filePath)
      if (text) out.push(...collectPatchMcpEntries(text, filePath))
    }
    return out
  }

  const findManagedBlockBounds = (lines) => {
    const openIdx = lines.findIndex(line => line.includes(FIGMA_MARK_START))
    if (openIdx === -1) return null
    const closeIdx = lines.findIndex((line, idx) => idx > openIdx && line.includes(FIGMA_MARK_END))
    if (closeIdx === -1) return null
    return { openIdx, closeIdx }
  }

  const readFigmaMetaFromText = (text) => {
    if (!text) return {}
    const lines = String(text).split('\n')
    const bounds = findManagedBlockBounds(lines)
    if (!bounds) return {}
    return parseManagedBlockMeta(lines.slice(bounds.openIdx + 1, bounds.closeIdx).join('\n'))
  }

  /**
   * 只解析受管块内部的元数据与 figma insert 节点，不扫描整份 patch 的其它 server。
   */
  const parseManagedBlockMeta = (blockText) => {
    const meta = {}
    const exp = /^\s*#\s*figma-token-expires:\s*(\S+)\s*$/mu.exec(blockText)
    if (exp) meta.expiresAt = exp[1]
    const ref = /^\s*#\s*figma-refresh-b64:\s*(\S+)\s*$/mu.exec(blockText)
    if (ref) meta.refreshB64 = ref[1]
    try {
      const parsed = YAML.parse(blockText, { logLevel: 'silent' })
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!Array.isArray(item?.insert)) continue
          for (const pluginItem of item.insert) {
            if (pluginItem?.name !== MCP_PLUGIN_NAME) continue
            const cfg = pluginItem?.config
            if (!cfg || cfg.serverName !== 'figma') continue
            if (typeof cfg.url === 'string' && cfg.url) meta.url = cfg.url
            const token = extractBearerToken(cfg.headers?.Authorization)
            if (token) meta.token = token
          }
        }
      }
    } catch {
      // 块内 YAML 无法解析时仅保留注释元数据
    }
    if (!meta.token) {
      const auth = /^\s*#\s*Authorization:\s*Bearer\s+(\S+)\s*$/mu.exec(blockText)
      if (auth) meta.token = auth[1]
    }
    return meta
  }

  const recoverConfigFromPatchText = (text, serverName) => {
    if (!text || !serverName) return undefined
    const meta = readFigmaMetaFromText(text)
    if (!meta.token) return undefined
    const prevUrl = state.servers[serverName]?.config?.url
    const url = meta.url || prevUrl || (serverName === 'figma' ? FIGMA_DEFAULT_URL : undefined)
    if (!url) return undefined
    return {
      serverName,
      transport: 'streamable-http',
      url,
      headers: { Authorization: `Bearer ${meta.token}` },
    }
  }

  const mergeConfig = (prev, next) => {
    const base = prev && typeof prev === 'object' ? clonePlain(prev) : {}
    if (!next || typeof next !== 'object') return base
    const merged = { ...base, ...clonePlain(next) }
    if (base.headers || next.headers) merged.headers = { ...base.headers, ...clonePlain(next.headers) }
    return merged
  }

  const findLoaderMcpEntryConfig = (serverName) => {
    for (const entry of listLoaderEntries()) {
      try {
        if (entry?.options?.name !== MCP_PLUGIN_NAME) continue
        if (entry?.options?.config?.serverName !== serverName) continue
        const result = { config: clonePlain(entry.options.config) }
        if (typeof entry.options.id === 'string') result.id = entry.options.id
        return result
      } catch { /* ignore */ }
    }
    return undefined
  }

  /**
   * 从所有 patch 文件捕获/恢复 config 到 state（同步；patch insert 缺失时回退 loader entry 内存 config）。返回是否有字段更新。
   */
  const syncConfigFromPatchToState = (serverNames) => {
    if (patchPaths.length === 0 || serverNames.length === 0) return false
    const allEntries = collectAllPatchMcpEntries()
    let changed = false
    for (const name of serverNames) {
      const cfg = state.servers[name]
      if (!cfg) continue
      const candidates = allEntries.filter(e => e.serverName === name)
      const found = (cfg.patchFile && candidates.find(e => e.filePath === cfg.patchFile))
        || candidates[0]
        || (cfg.patchEntryId ? allEntries.find(e => e.id === cfg.patchEntryId) : undefined)
      if (found) {
        const nextConfig = mergeConfig(cfg.config, found.config)
        const nextId = found.id || cfg.patchEntryId || `mcp-${name}`
        const fileChanged = cfg.patchFile !== found.filePath
        if (JSON.stringify(nextConfig) !== JSON.stringify(cfg.config ?? null) || cfg.patchEntryId !== nextId || fileChanged) {
          changed = true
        }
        cfg.config = nextConfig
        cfg.patchEntryId = nextId
        cfg.patchFile = found.filePath
        const meta = readFigmaMetaFromText(readPatchTextAt(found.filePath))
        if (meta.expiresAt && meta.expiresAt !== cfg.figmaExpiresAt) { cfg.figmaExpiresAt = meta.expiresAt; changed = true }
        if (meta.refreshB64 && meta.refreshB64 !== cfg.figmaRefreshB64) { cfg.figmaRefreshB64 = meta.refreshB64; changed = true }
      } else if (!cfg.config) {
        if (recoverConfigForName(name)) changed = true
      }
    }
    return changed
  }

  /**
   * 把目标 server 的 insert 从包含它们的 patch 文件撤下（不含目标 insert 的文件绝不动）。
   * @returns {Map<string, string>} serverName -> 实际撤下它的 patch 文件路径。
   */
  const retractFromPatches = (serverNames, tokenHints) => {
    const retractedBy = new Map()
    const targetSet = new Set(serverNames)
    if (targetSet.size === 0) return retractedBy

    for (const filePath of patchPaths) {
      const text = readPatchTextAt(filePath)
      if (!text) continue
      const fileInsertEntries = collectPatchMcpEntries(text)
      const presentNames = new Set(fileInsertEntries.filter(e => targetSet.has(e.serverName)).map(e => e.serverName))
      if (presentNames.size === 0) continue // 该文件不含目标 insert，完全不读写

      let working = text
      if (presentNames.has('figma')) {
        const lines = working.split('\n')
        const bounds = findManagedBlockBounds(lines)
        if (bounds) {
          const blockText = lines.slice(bounds.openIdx + 1, bounds.closeIdx).join('\n')
          const meta = parseManagedBlockMeta(blockText)
          const cfg = state.servers.figma
          const expiresAt = meta.expiresAt || cfg?.figmaExpiresAt
          const refreshB64 = meta.refreshB64 || cfg?.figmaRefreshB64
          const token = meta.token || tokenHints?.figma || extractBearerToken(cfg?.config?.headers?.Authorization)
          const inner = []
          if (expiresAt) inner.push(`# figma-token-expires: ${expiresAt}`)
          if (refreshB64) inner.push(`# figma-refresh-b64: ${refreshB64}`)
          if (token) inner.push(`# Authorization: Bearer ${token}`)
          inner.push('- insert: []')
          working = [...lines.slice(0, bounds.openIdx + 1), ...inner, ...lines.slice(bounds.closeIdx)].join('\n')
        }
      }

      try {
        const doc = parseDocument(working, { logLevel: 'silent' })
        if (doc.contents && Array.isArray(doc.contents.items)) {
          for (let idx = 0; idx < doc.contents.items.length; idx += 1) {
            const seq = doc.getIn([idx, 'insert'])
            if (!seq || !Array.isArray(seq.items)) continue
            for (let i = seq.items.length - 1; i >= 0; i -= 1) {
              const node = seq.items[i]
              if (!node || typeof node.get !== 'function') continue
              const itemServer = node.getIn(['config', 'serverName'])
              const nodeName = node.get('name')
              if (presentNames.has(itemServer) && nodeName === MCP_PLUGIN_NAME) seq.items.splice(i, 1)
            }
            if (seq.items.length === 0) doc.setIn([idx, 'insert'], doc.createNode([]))
          }
          working = doc.toString()
        }
      } catch (error) {
        logWarn(`context-guard patch AST retract failed (${filePath}): ${messageOf(error)}`)
        continue
      }

      if (working !== text) writePatchTextAtomic(filePath, working)
      for (const name of presentNames) {
        if (!retractedBy.has(name)) retractedBy.set(name, filePath)
      }
    }
    return retractedBy
  }

  /**
   * 切回 keep 时把 config 写回全局 patch（优先写回 state 记录的 patchFile）。
   */
  const restoreToPatch = (serverName) => {
    const cfg = state.servers[serverName]
    const config = cfg?.config
    if (!config || typeof config !== 'object') return { changed: false }
    const id = cfg.patchEntryId || `mcp-${serverName}`

    // 选目标文件：cfg.patchFile > 含 figma 托管块文件 > patchPaths[0]
    let targetFile = typeof cfg.patchFile === 'string' && cfg.patchFile !== '' ? cfg.patchFile : ''
    if (!targetFile) {
      if (serverName === 'figma') {
        targetFile = patchPaths.find(p => findManagedBlockBounds(readPatchTextAt(p).split('\n')) !== null) || ''
      }
      if (!targetFile) targetFile = patchPaths[0] || ''
    }
    if (!targetFile) throw new Error(`没有可写回的 patch 文件（${serverName}）`)

    const text = readPatchTextAt(targetFile)
    if (serverName === 'figma') {
      const lines = text.split('\n')
      const bounds = findManagedBlockBounds(lines)
      if (bounds) {
        const blockText = lines.slice(bounds.openIdx + 1, bounds.closeIdx).join('\n')
        const meta = parseManagedBlockMeta(blockText)
        const expiresAt = meta.expiresAt || cfg.figmaExpiresAt || new Date(Date.now() + 3600_000).toISOString()
        const refreshB64 = meta.refreshB64 || cfg.figmaRefreshB64
        const nextConfig = clonePlain(config)
        nextConfig.serverName = 'figma'
        const rendered = YAML.stringify([{ insert: [{ id, name: MCP_PLUGIN_NAME, config: nextConfig }] }], { indent: 2 }).trimEnd().split('\n')
        const inner = [`# figma-token-expires: ${expiresAt}`]
        if (refreshB64) inner.push(`# figma-refresh-b64: ${refreshB64}`)
        inner.push(...rendered)
        const nextText = [...lines.slice(0, bounds.openIdx + 1), ...inner, ...lines.slice(bounds.closeIdx)].join('\n')
        if (nextText !== text) {
          try {
            writePatchTextAtomic(targetFile, nextText)
          } catch (error) {
            logWarn(`context-guard restore patch failed for ${serverName}: ${messageOf(error)}`)
            throw new Error(`写回 patch 失败（${serverName}）: ${messageOf(error)}`)
          }
          return { changed: true }
        }
        return { changed: false }
      }
    }

    try {
      const doc = parseDocument(text || '', { logLevel: 'silent' })
      if (!doc.contents || !Array.isArray(doc.contents.items)) {
        doc.contents = doc.createNode([])
      }
      let updated = false
      for (let idx = 0; idx < doc.contents.items.length && !updated; idx += 1) {
        const seq = doc.getIn([idx, 'insert'])
        if (!seq || !Array.isArray(seq.items)) continue
        for (const node of seq.items) {
          if (node && typeof node.getIn === 'function' && node.getIn(['config', 'serverName']) === serverName) {
            node.set('config', doc.createNode(config))
            updated = true
            break
          }
        }
      }
      if (!updated) {
        doc.contents.items.push(doc.createNode({ insert: [{ id, name: MCP_PLUGIN_NAME, config }] }))
      }
      const nextText = doc.toString()
      if (nextText !== text) {
        writePatchTextAtomic(targetFile, nextText)
        return { changed: true }
      }
      return { changed: false }
    } catch (error) {
      logWarn(`context-guard restore patch failed for ${serverName}: ${messageOf(error)}`)
      throw new Error(`写回 patch 失败（${serverName}）: ${messageOf(error)}`)
    }
  }

  return {
    readPatchTextAt,
    ownPatchWrites,
    isWritingPatch: () => writingPatch,
    collectPatchMcpEntries,
    collectAllPatchMcpEntries,
    readFigmaMetaFromText,
    recoverConfigFromPatchText,
    mergeConfig,
    findLoaderMcpEntryConfig,
    syncConfigFromPatchToState,
    retractFromPatches,
    restoreToPatch,
  }
}
