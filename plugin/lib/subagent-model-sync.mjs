// lib/subagent-model-sync.mjs — Host 平面子 agent 模型白名单实时同步器（默认 off）。
//
// DSH 的 Host 设置 `subagent-model-selection-settings` 的 allowedModels 是精确
// {provider, model} 授权白名单，本体不会从 llm 目录派生它。用户主动把本插件的
// `subagentModelSync` 设为 `mirror` 或 `prune-only` 后，本模块在 Host 侧用实时
// llm.listProviders() + llm.listModels(provider) 计算路由，经宿主 settings.mutate()
// 写回 volatile 字段并持久化到 profile patch（实时生效，关闭/卸载不自动恢复原白名单）。
//
// 三种模式（默认 off，fail-safe）：
// - off（默认）：完全不读目录、不写回；undefined / 未知值 / 读取异常都视为 off。
// - mirror：全量镜像实时目录。**这是授权放宽**：目录里的每个 provider/model 都
//   会被写入 allowedModels，子 agent 可显式选择目录中任意模型。
// - prune-only：只清理已不在目录里的旧路由，不新增模型。
//
// 自触发循环：mutate 会触发 SettingsForms.write 末尾 describe() 发出
// settings/document-updated(ns, revision)；同步器在 desired 与 current 路由集合
// 相等时跳过写回，循环在一次回读后自然终止。
//
// 事件语义：远端模型目录变化不触发 settings/document-updated；loader/volatile-update
// 只定向发给拥有者 fiber，插件 fiber 收不到其它 entry 的该事件。主监听
// settings/document-updated（本插件配置热切换/设置写回）+ llm/adapters-updated，
// 远端模型目录增删的实际兜底依赖 llm/models-updated 与 app-boot/config-reload、
// ready。

import { DEFAULTS } from './constants.mjs'

export const SUBAGENT_MODEL_SETTINGS_NS = 'subagent-model-selection-settings'
export const DEFAULT_SYNC_MODE = DEFAULTS.SUBAGENT_MODEL_SYNC
export const SYNC_MODE_ENV = 'DSH_KT_REWIND_SUBAGENT_MODEL_SYNC'

const MAX_CONFLICT_RETRIES = 4
const SYNC_EVENTS = Object.freeze([
  'settings/document-updated',
  'loader/volatile-update',
  'llm/adapters-updated',
  'llm/models-updated',
  'app-boot/config-reload',
  'ready',
])

/**
 * 归一化同步模式（fail-safe）：只有明确启用值才启用，其余一律 off。
 * 启用字面量：true / "mirror" / "full" / "all" / "on" / "true"；
 * "prune-only" / "prune_only" / "prune"。
 * @param {unknown} value - 配置或环境变量值。
 * @returns {'mirror' | 'prune-only' | 'off'} 合法模式；未识别时 off。
 */
export function normalizeSyncMode(value) {
  if (value === true) return 'mirror'
  if (typeof value !== 'string') return DEFAULT_SYNC_MODE
  const text = value.trim().toLowerCase()
  if (text === 'mirror' || text === 'full' || text === 'all' || text === 'on' || text === 'true') return 'mirror'
  if (text === 'prune-only' || text === 'prune_only' || text === 'prune') return 'prune-only'
  return DEFAULT_SYNC_MODE
}

/**
 * 稳定路由键（与宿主 modelRouteKey 同口径）。
 * @param {{provider: string, model: string}} route - 精确路由。
 * @returns {string} 键。
 */
function routeKey(route) {
  return `${route.provider}\0${route.model}`
}

/**
 * 按 provider/model 排序并去重的路由数组。
 * @param {readonly {provider: string, model: string}[]} routes - 待规范化路由。
 * @returns {{provider: string, model: string}[]} 规范化路由。
 */
function canonicalRoutes(routes) {
  const seen = new Set()
  const out = []
  for (const route of routes) {
    const key = routeKey(route)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ provider: route.provider, model: route.model })
  }
  return out.sort((a, b) => (
    a.provider < b.provider ? -1 : a.provider > b.provider ? 1
      : a.model < b.model ? -1 : a.model > b.model ? 1 : 0
  ))
}

/**
 * 忽略顺序比较两个路由集合是否完全一致。
 * @param {readonly {provider: string, model: string}[]} left - 集合 A。
 * @param {readonly {provider: string, model: string}[]} right - 集合 B。
 * @returns {boolean} 路由集合是否相等。
 */
function sameRouteSet(left, right) {
  const a = canonicalRoutes(left)
  const b = canonicalRoutes(right)
  return a.length === b.length && a.every((route, index) => (
    route.provider === b[index].provider && route.model === b[index].model
  ))
}

/**
 * 从实时 llm 服务读取完整目录；空目录、空 provider 或读取失败一律抛错，
 * 避免把 allowedModels 写空、丢掉某个 provider 的路由或触发宿主
 * INVALID_MODEL_SELECTION_SETTINGS（enabled=true 时必须至少一条路由）。
 * @param {any} llm - 宿主 llm 服务。
 * @returns {Promise<{routes: {provider: string, model: string}[], keys: Set<string>}>} 目录路由与键集合。
 */
async function readLiveCatalog(llm) {
  const providers = llm.listProviders?.()
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new Error('llm.listProviders() returned no providers')
  }
  /** @type {{provider: string, model: string}[]} */
  const collected = []
  for (const provider of providers) {
    const providerId = provider?.id
    if (typeof providerId !== 'string' || providerId.length === 0) {
      throw new Error('llm.listProviders() returned a provider without id')
    }
    const models = await llm.listModels(providerId)
    if (!Array.isArray(models) || models.length === 0) {
      throw new Error(`llm.listModels(${providerId}) returned no models`)
    }
    /** @type {{provider: string, model: string}[]} */
    const valid = []
    for (const model of models) {
      const modelId = model?.id
      if (typeof modelId !== 'string' || modelId.length === 0) continue
      if (model.provider !== undefined && model.provider !== providerId) continue
      valid.push({ provider: providerId, model: modelId })
    }
    if (valid.length === 0) {
      throw new Error(`llm.listModels(${providerId}) returned no valid models`)
    }
    collected.push(...valid)
  }
  const routes = canonicalRoutes(collected)
  if (routes.length === 0) throw new Error('live LLM catalog is empty')
  return { routes, keys: new Set(routes.map(routeKey)) }
}

/**
 * 是否为 settings 服务的 revision 冲突错误。
 * @param {unknown} error - mutate 抛出的错误。
 * @returns {boolean} 是否冲突。
 */
function isConflictError(error) {
  return error !== null && typeof error === 'object' && (
    /** @type {any} */ (error).code === 'SETTINGS_CONFLICT'
    || /** @type {any} */ (error).name === 'SettingsConflictError'
    || typeof /** @type {any} */ (error).message === 'string'
      && /** @type {any} */ (error).message.includes('changed since it was read')
  )
}

/**
 * 创建 Host 侧同步器；返回 sync / schedule / dispose。
 * @param {{ctx: any, getMode?: () => unknown, warn?: (message: string) => void}} options - 选项。
 * @returns {{sync: () => Promise<{ok: boolean, changed: boolean, mode?: string, reason?: string}>, schedule: () => void, dispose: () => void}} 同步器。
 */
export function createSubagentModelSync(options) {
  const { ctx, getMode, warn = () => {} } = options
  const ns = SUBAGENT_MODEL_SETTINGS_NS

  let disposed = false
  let timer = null
  let inFlight = false
  let rerun = false
  /** @type {Array<() => void>} */
  const offs = []

  function resolveMode() {
    let configured
    try {
      configured = getMode?.()
    } catch (error) {
      warn(`subagent-model-sync: failed to read sync mode, keeping sync off: ${String(error)}`)
      return DEFAULT_SYNC_MODE
    }
    if (configured !== undefined && configured !== null && configured !== '') return normalizeSyncMode(configured)
    let fromEnv
    try { fromEnv = process.env[SYNC_MODE_ENV] } catch { return DEFAULT_SYNC_MODE }
    return normalizeSyncMode(fromEnv)
  }

  async function sync() {
    if (disposed) return { ok: false, changed: false, reason: 'disposed' }
    const mode = resolveMode()
    if (mode === 'off') return { ok: true, changed: false, mode }

    const settings = typeof ctx.get === 'function' ? ctx.get('settings') : undefined
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    if (typeof settings?.describe !== 'function' || typeof settings?.mutate !== 'function'
      || typeof llm?.listProviders !== 'function' || typeof llm?.listModels !== 'function') {
      return { ok: false, changed: false, mode, reason: 'unavailable' }
    }

    /** @type {{routes: {provider: string, model: string}[], keys: Set<string>}} */
    let catalog
    try {
      catalog = await readLiveCatalog(llm)
    } catch (error) {
      warn(`subagent-model-sync: failed to read live LLM catalog, keeping current allowedModels: ${String(error)}`)
      return { ok: false, changed: false, mode, reason: 'catalog-error' }
    }

    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
      if (disposed) return { ok: false, changed: false, mode, reason: 'disposed' }
      const descriptor = settings.describe()?.find?.(/** @type {any} */ (row) => row?.ns === ns)
      if (!descriptor) return { ok: false, changed: false, mode, reason: 'no-descriptor' }
      const currentRaw = descriptor.value?.allowedModels
      const current = Array.isArray(currentRaw)
        ? currentRaw.filter((/** @type {any} */ row) => row && typeof row.provider === 'string' && typeof row.model === 'string')
        : []
      const desired = mode === 'prune-only'
        ? current.filter((/** @type {any} */ row) => catalog.keys.has(routeKey(row)))
        : catalog.routes

      // desired 与 current 相等时跳过写回：打断 mutate → settings/document-updated 自触发循环。
      if (sameRouteSet(desired, current)) return { ok: true, changed: false, mode }

      try {
        await settings.mutate(ns, [{ op: 'set', path: ['allowedModels'], value: desired }], descriptor.revision)
        return { ok: true, changed: true, mode }
      } catch (error) {
        if (isConflictError(error)) {
          if (attempt === MAX_CONFLICT_RETRIES) {
            warn(`subagent-model-sync: settings revision conflict for "${ns}" after ${attempt + 1} attempts; will retry on next event`)
            return { ok: false, changed: false, mode, reason: 'conflict' }
          }
          continue
        }
        warn(`subagent-model-sync: mutate failed for "${ns}": ${String(error)}`)
        return { ok: false, changed: false, mode, reason: 'mutate-error' }
      }
    }
    return { ok: false, changed: false, mode, reason: 'conflict' }
  }

  /** 合并同一 tick 内的多次事件，避免重复读取目录与并发写回。 */
  function schedule() {
    if (disposed || timer !== null) return
    if (inFlight) {
      rerun = true
      return
    }
    timer = setImmediate(() => {
      timer = null
      void runScheduled()
    })
  }

  async function runScheduled() {
    if (disposed) return
    inFlight = true
    try {
      await sync()
    } catch (error) {
      warn(`subagent-model-sync: unexpected sync failure: ${String(error)}`)
    } finally {
      inFlight = false
      if (rerun && !disposed) {
        rerun = false
        schedule()
      }
    }
  }

  for (const event of SYNC_EVENTS) {
    offs.push(ctx.on(event, () => schedule()))
  }
  // 宿主未发 ready 或测试直挂时，下一 tick 做一次初始对齐（off 模式下无副作用）。
  schedule()

  function dispose() {
    if (disposed) return
    disposed = true
    if (timer !== null) {
      clearImmediate(timer)
      timer = null
    }
    for (const off of offs.splice(0)) {
      try { off() } catch (error) {
        warn(`subagent-model-sync: listener dispose failed: ${String(error)}`)
      }
    }
  }

  return { sync, schedule, dispose }
}
