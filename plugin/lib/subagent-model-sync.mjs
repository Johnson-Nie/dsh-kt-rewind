// lib/subagent-model-sync.mjs — Host 平面子 agent 模型白名单实时同步器（默认 off）。
//
// DSH 的 Host 设置 `subagent-model-selection-settings` 的 allowedModels 是精确
// {provider, model} 授权白名单，本体不会从 llm 目录派生它。用户主动把本插件的
// `subagentModelSync` 设为 `mirror` 或 `prune-only` 后，本模块在 Host 侧用实时
// llm.listProviders() + llm.listModels(provider) 计算路由，经宿主 settings.mutate()
// 写回 volatile 字段并持久化到 profile patch（实时生效，关闭/卸载不自动恢复原白名单）。
// DSH 0.4.1-alpha.1 新增的可选 `allowParentModel` 与 UI 锁定默认项不归本同步器管：
// 写回只替换 allowedModels 字段，其余字段（含 allowParentModel）原样保留。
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

// 宿主 HMR 的 runExclusive 用 AsyncLocalStorage 标记事务；settings/document-updated
// 等事件在该事务内派发，从事件回调里 setTimeout/setImmediate 会继承事务上下文，
// 导致 settings.mutate() 报 "HMR transactions cannot be nested"。
// 模块加载（含 HMR partialReload 重新 import）发生在 runExclusive 之外，
// 此时创建一次的 unref 定时器不继承事务上下文；用模块级干净 tick 通道
// 把实际写回切出事件的事务上下文，且同步器创建/释放只增删回调。
const tickCallbacks = new Set()
const tickTimer = setInterval(() => {
  for (const callback of tickCallbacks) callback()
}, 50)
tickTimer.unref?.()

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
 * 从实时 llm 服务读取完整目录；整体空目录或读取失败一律抛错，
 * 避免把 allowedModels 写空或触发宿主
 * INVALID_MODEL_SELECTION_SETTINGS（enabled=true 时必须至少一条路由）。
 * 宿主会注册尚无模型的 provider（如 deepseek-official）：此类 provider 从目录中跳过，
 * 但以 emptyProviders 返回，供写回时保留其既有授权路由，不因空目录撤销授权。
 * @param {any} llm - 宿主 llm 服务。
 * @returns {Promise<{routes: {provider: string, model: string}[], keys: Set<string>, emptyProviders: Set<string>}>} 目录路由、键集合与空目录 provider。
 */
async function readLiveCatalog(llm) {
  const providers = llm.listProviders?.()
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new Error('llm.listProviders() returned no providers')
  }
  /** @type {{provider: string, model: string}[]} */
  const collected = []
  const emptyProviders = new Set()
  for (const provider of providers) {
    const providerId = provider?.id
    if (typeof providerId !== 'string' || providerId.length === 0) {
      throw new Error('llm.listProviders() returned a provider without id')
    }
    const models = await llm.listModels(providerId)
    if (!Array.isArray(models)) {
      throw new Error(`llm.listModels(${providerId}) did not return an array`)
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
      emptyProviders.add(providerId)
      continue
    }
    collected.push(...valid)
  }
  const routes = canonicalRoutes(collected)
  if (routes.length === 0) throw new Error('live LLM catalog is empty')
  return { routes, keys: new Set(routes.map(routeKey)), emptyProviders }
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
  let dirty = false
  let inFlight = false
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
      const isValidRoute = (/** @type {any} */ row) => row
        && typeof row.provider === 'string' && row.provider.length > 0
        && typeof row.model === 'string' && row.model.length > 0
      const current = Array.isArray(currentRaw)
        ? currentRaw.filter(isValidRoute)
        : []
      // 宿主可能注册尚无模型的 provider（如 deepseek-official）：跳过其空目录，
      // 但保留现有授权中属于该 provider 的路由，绝不因空目录撤销既有授权。
      const preserveEmpty = (/** @type {any} */ row) => catalog.emptyProviders.has(row.provider)
      const desired = mode === 'prune-only'
        ? current.filter((/** @type {any} */ row) => catalog.keys.has(routeKey(row)) || preserveEmpty(row))
        : canonicalRoutes([...catalog.routes, ...current.filter(preserveEmpty)])

      // desired 与 current 相等时跳过写回：打断 mutate → settings/document-updated 自触发循环。
      if (sameRouteSet(desired, current)) return { ok: true, changed: false, mode }
      if (desired.length === 0) {
        warn(`subagent-model-sync: refusing to write an empty allowedModels for "${ns}"`)
        return { ok: false, changed: false, mode, reason: 'empty-desired' }
      }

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

  /** 事件回调只置脏标记，实际同步由模块级干净 tick 执行。 */
  function schedule() {
    if (disposed) return
    dirty = true
  }

  function runDirty() {
    if (disposed || !dirty || inFlight) return
    void runScheduled()
  }

  async function runScheduled() {
    if (disposed) return
    dirty = false
    inFlight = true
    try {
      await sync()
    } catch (error) {
      warn(`subagent-model-sync: unexpected sync failure: ${String(error)}`)
    } finally {
      inFlight = false
      if (dirty && !disposed) void runScheduled()
    }
  }

  for (const event of SYNC_EVENTS) {
    offs.push(ctx.on(event, () => schedule()))
  }
  tickCallbacks.add(runDirty)
  // 下一 tick 做一次初始对齐（off 模式下无副作用）。
  schedule()

  function dispose() {
    if (disposed) return
    disposed = true
    tickCallbacks.delete(runDirty)
    for (const off of offs.splice(0)) {
      try { off() } catch (error) {
        warn(`subagent-model-sync: listener dispose failed: ${String(error)}`)
      }
    }
  }

  return { sync, schedule, dispose }
}
