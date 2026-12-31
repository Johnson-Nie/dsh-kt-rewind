// host-core.mjs — 宿主入口共享的纯读取/配置辅助（从 index.mjs 机械下沉，行为不变）。
import { measureContextTokens } from './precompact.mjs'

/**
 * 会话事件快照（兼容老宿主 .events）。
 * @param {any} session - 宿主 Session。
 * @returns {readonly any[]} 事件数组。
 */
export function sessionEvents(session) {
  if (session === undefined || session === null) return []
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return Array.isArray(session.events) ? session.events : []
}

/**
 * 当前 surface 节点 seq 列表。
 * @param {any} session - 宿主 Session。
 * @returns {number[]} surface 节点 seq 副本。
 */
export function surfaceNodesOf(session) {
  const nodes = session?.surface?.nodes
  return Array.isArray(nodes) ? [...nodes] : []
}

/**
 * 读取一个配置字段（解包 volatile 引用）。
 * @param {unknown} value - 字段原值。
 * @returns {any} 纯值。
 */
export function readConfigField(value) {
  return typeof /** @type {any} */ (value)?.get === 'function' ? /** @type {any} */ (value).get() : value
}

export const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * 收集配置对象里的 volatile 引用。
 * @param {unknown} value - apply 收到的配置。
 * @returns {Array<{get: () => unknown}>} 引用列表。
 */
export function collectVolatileRefs(value) {
  /** @type {Array<{get: () => unknown}>} */
  const found = []
  /** @param {unknown} node */
  const visit = (node) => {
    if (typeof node !== 'object' || node === null) return
    if (VOLATILE_WRITE in node) {
      found.push(/** @type {{get: () => unknown}} */ (/** @type {unknown} */ (node)))
      return
    }
    for (const child of Object.values(node)) visit(child)
  }
  visit(value)
  return found
}

/**
 * 读取会话 contextWindow：优先复用 tokenMeter.measure 的缓存结果，失败再回退 contextPressure。
 * @param {any} ctx - Cordis 上下文。
 * @param {any} session - 会话。
 * @returns {number | undefined} 上下文窗口。
 */
export function readContextWindowTokens(ctx, session) {
  try {
    const tm = ctx.get('tokenMeter')
    const cached = measureContextTokens(tm, session)
    if (cached && Number.isFinite(cached.contextWindow) && cached.contextWindow > 0) return cached.contextWindow
    const p = tm?.contextPressure?.(session)
    if (p && Number.isFinite(p.contextWindow) && p.contextWindow > 0) return p.contextWindow
  } catch { /* noop */ }
  return undefined
}
