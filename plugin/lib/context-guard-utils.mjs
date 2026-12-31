// lib/context-guard-utils.mjs — Context Guard 常量、纯工具函数、作用域挂载原语、patch/profile 文本解析。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parseDocument } from 'yaml'

export const LOAD_MCP_TOOL_NAME = 'kt_load_mcp_tools'
export const VALID_MODES = new Set(['keep', 'auto', 'ask'])
const DISPLAY_NAME_MAP = { figma: 'Figma' }
export const MCP_PLUGIN_NAME = '@deepseek-ai/dsh-mcp-client'

/**
 * 挂载作用域子插件：DSH 0.4.1-alpha.1 / Cordis 4.3.1-alpha.1 起重命名 `ctx.use()`，
 * 旧宿主仍只有 `ctx.plugin()`（新宿主保留弃用别名）；优先 use，缺失时回退 plugin。
 * @param {any} scope - agent 作用域上下文。
 * @param {any} plugin - 插件定义。
 * @param {any} config - 插件配置。
 * @returns {any} 可 await 的 fiber 句柄。
 */
/**
 * 解析上下文可用的子插件挂载方法。旧 Cordis 4.3.0 的 ctx 是受限代理，直接读取不存在的
 * `ctx.use` 会抛 `cannot get property "use" without inject`，所以必须先用 `in` 安全探测再取值。
 * @param {any} scope - 上下文。
 * @returns {'use' | 'plugin' | null} 可用方法名。
 */
function resolveMountMethod(scope) {
  if (!scope || (typeof scope !== 'object' && typeof scope !== 'function')) return null
  if ('use' in scope && typeof scope.use === 'function') return 'use'
  if ('plugin' in scope && typeof scope.plugin === 'function') return 'plugin'
  return null
}

export function mountScopedPlugin(scope, plugin, config) {
  const method = resolveMountMethod(scope)
  if (!method) throw new TypeError('宿主上下文不支持 ctx.use / ctx.plugin')
  return scope[method](plugin, config)
}

/**
 * 宿主上下文是否具备挂载子插件的能力（同样先用 `in` 探测，避免旧 Cordis 受限代理抛错）。
 * @param {any} scope - 上下文。
 * @returns {boolean} 是否可挂载。
 */
export function canMountScopedPlugin(scope) {
  return resolveMountMethod(scope) !== null
}

/**
 * fiber 是否已开始永久释放：新 Cordis 用 `isDisposed`，旧宿主只有 `uid === null`。
 * @param {any} fiber - 插件 fiber。
 * @returns {boolean} 是否已失效。
 */
export function isFiberDisposed(fiber) {
  if (!fiber || typeof fiber !== 'object') return true
  if (typeof fiber.isDisposed === 'boolean') return fiber.isDisposed
  return fiber.uid === null || fiber.uid === undefined
}
export const FIGMA_MARK_START = '# --- figma-mcp managed (auto-generated; do not edit) ---'
export const FIGMA_MARK_END = '# --- end figma-mcp managed ---'
export const FIGMA_DEFAULT_URL = 'https://mcp.figma.com/mcp'
export const DEFAULT_IDLE_UNLOAD_MINUTES = 30

const isAsciiText = (value) => [...String(value)].every(ch => ch.codePointAt(0) <= 0x7f)

export const normalizeTriggers = (value, fallback = []) => {
  const source = Array.isArray(value) ? value : fallback
  const out = []
  for (const item of source) {
    if (typeof item !== 'string') continue
    const kw = item.trim().toLowerCase()
    if (kw === '') continue
    if (kw.length < 2 && isAsciiText(kw)) continue
    if (!out.includes(kw)) out.push(kw)
  }
  return out
}

export const defaultTriggers = (serverName) => {
  const full = String(serverName ?? '').trim().toLowerCase()
  if (!full) return []
  const out = [full]
  const first = full.split('_')[0]
  if (first && first !== full && first.length >= 2) out.push(first)
  return out
}

export const triggerMatches = (textLower, keyword) => {
  const kw = String(keyword ?? '').trim().toLowerCase()
  if (kw === '') return false
  if (!isAsciiText(kw)) return textLower.includes(kw)
  if (kw.length < 2) return false
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'u').test(textLower)
}

export const displayNameOf = (serverName) => {
  if (DISPLAY_NAME_MAP[serverName]) return DISPLAY_NAME_MAP[serverName]
  return serverName.charAt(0).toUpperCase() + serverName.slice(1)
}

export function normalizeServerName(input) {
  if (typeof input !== 'string') return ''
  const text = input.trim()
  const fullMatch = /^mcp__(.+?)__(.+)$/u.exec(text)
  if (fullMatch) return fullMatch[1]
  if (text.startsWith('mcp__') && text.endsWith('__')) return text.slice(5, -2).trim()
  return text
}

/**
 * 从 cordis.patch.yml 文本解析非注释行里的 serverName。
 * @param {string} text - YAML 原文。
 * @returns {string[]}
 */
export function parsePatchServerNames(text) {
  const found = []
  const raw = String(text ?? '')
  if (!raw.trim()) return found
  try {
    const doc = parseDocument(raw, { logLevel: 'silent', uniqueKeys: false })
    const visit = (node) => {
      if (!node || typeof node !== 'object') return
      if ('key' in node && 'value' in node) {
        if (node.key && node.key.value === 'serverName') {
          const val = node.value && typeof node.value.value === 'string' ? node.value.value : ''
          if (/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(val) && !found.includes(val)) found.push(val)
        }
        visit(node.key)
        visit(node.value)
        return
      }
      if (Array.isArray(node.items)) {
        for (const item of node.items) visit(item)
      }
    }
    visit(doc.contents)
  } catch {
    // 解析失败时返回已发现的名字
  }
  return found
}

/**
 * 解析当前 profile 名：--profile xxx / --profile=xxx → DSH_PROFILE → 'desktop'。
 * @param {string[]} [argv] - process.argv。
 * @param {Record<string, any>} [env] - 环境变量。
 * @returns {string}
 */
export function resolveProfileName(argv = process.argv, env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--profile' && typeof argv[i + 1] === 'string' && argv[i + 1].trim() !== '') {
      return argv[i + 1].trim()
    }
    if (typeof arg === 'string' && arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length).trim()
      if (value !== '') return value
    }
  }
  if (env && typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim() !== '') return env.DSH_PROFILE.trim()
  return 'desktop'
}

export const writeJsonAtomicSync = (target, value) => {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const text = `${JSON.stringify(value, null, 2)}\n`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, target)
    return text
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true })
    } catch {
      // 忽略临时文件清理失败
    }
  }
}

export const clonePlain = (value) => {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

export const extractBearerToken = (authHeader) => {
  if (typeof authHeader !== 'string') return ''
  const m = /^Bearer\s+(\S+)$/iu.exec(authHeader.trim())
  return m ? m[1] : ''
}

export const hashText = (text) => createHash('sha256').update(String(text)).digest('hex')

export const shortenPath = (filePath) => {
  const homePrefix = os.homedir() + path.sep
  return typeof filePath === 'string' && filePath.startsWith(homePrefix) ? `~/${filePath.slice(homePrefix.length)}` : String(filePath)
}
