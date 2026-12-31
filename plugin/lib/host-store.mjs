// host-store.mjs — 从 index.mjs apply 闭包机械下沉的宿主模块（行为不变）。
import { CHECKPOINT_KINDS, LIMITS, PLUGIN_NAME } from './constants.mjs'
import { ktRewindDomainSpec } from './domain.mjs'
import { ktRewindProjectionDefinition } from './projection.mjs'
import { messageOf, registryUnavailable } from './errors.mjs'
import { planShortNumbers, previewOfUserMessage } from './checkpoints.mjs'
import { randomUUID } from 'node:crypto'

export function createHostStore(deps) {
  const { ctx, warn } = deps
  // --- 存储领域 'kt-rewind'：惰性解析 + 记忆化（storageDomain 可选；缺失时命令返回结构化错误）。
  /** @type {Promise<any> | undefined} */
  let tablePromise
  /** @type {any} */
  let openedDomain
  const getTablePromise = () => {
    if (tablePromise !== undefined) return tablePromise
    const storageDomain = ctx.get('storageDomain')
    tablePromise = storageDomain === undefined
      ? Promise.reject(registryUnavailable(
        'the storageDomain service is not composed in this profile — add the storage stack rows '
        + '(@deepseek-ai/dsh-storage + @deepseek-ai/dsh-storage-json with config.root + '
        + '@deepseek-ai/dsh-storage-domain with config.backend: json) to enable kt-rewind checkpoints',
      ))
      : (async () => {
          const domain = await storageDomain.open(ktRewindDomainSpec)
          openedDomain = domain
          ctx.effect(() => () => { void domain.close() }, `${PLUGIN_NAME}.domain.close`)
          return domain.table('checkpoints')
        })()
    tablePromise.catch(() => {})
    return tablePromise
  }

  // 领域/归档写操作串行链。
  let ops = Promise.resolve()
  /** @type {any} undo 重放期间正在 append 的会话（同步标志位，抑制自动检查点）。 */
  let undoReplay
  const setUndoReplay = (value) => { undoReplay = value }
  /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  const schedule = (fn) => {
    const run = ops.then(fn, fn)
    ops = run.then(() => undefined, () => undefined)
    return run
  }
  const drain = async () => { await ops.catch(() => {}) }

  // --- 每会话短号：单调、持久、永不复用（记录 short 为权威，领域 global 槽防复用）。
  let warnedNoCounterSlot = false
  const shortCounterSlot = () => {
    const domain = openedDomain
    if (domain === undefined) return undefined
    try {
      return domain.global
    } catch {
      return undefined
    }
  }
  const shortWatermarkOf = (sessionId) => {
    const slot = shortCounterSlot()
    if (slot === undefined) {
      if (!warnedNoCounterSlot) {
        warnedNoCounterSlot = true
        warn('storage domain has no global slot (older host row): checkpoint short numbers fall back to the highest stored number')
      }
      return 0
    }
    const value = slot.get()?.shortCounters?.[sessionId]
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
  }
  const raiseShortWatermark = async (sessionId, value) => {
    const slot = shortCounterSlot()
    if (slot === undefined) return
    const current = slot.get() ?? {}
    const counters = { ...current.shortCounters }
    const existing = counters[sessionId]
    if (Number.isInteger(existing) && existing >= value) return
    counters[sessionId] = value
    await slot.set({ ...current, shortCounters: counters })
  }
  /**
   * 短号对账：给缺 short 的记录按创建序补号并持久化；返回对账后的高水位。
   * @param {any} table - 检查点表。
   * @param {string} sessionId - 会话 id。
   * @returns {Promise<number>} 高水位。
   */
  /** @type {Map<string, any[]>} 每会话检查点记录缓存：首次从表加载，后续增量更新，避免每次全表扫描 O(n²)。 */
  const shortRecordsBySession = new Map()
  async function ensureShortNumbers(table, sessionId) {
    let mine = shortRecordsBySession.get(sessionId)
    if (mine === undefined) {
      mine = [...table.entries()]
        .filter(([, record]) => record.sessionId === sessionId)
        .map(([, record]) => record)
      shortRecordsBySession.set(sessionId, mine)
    }
    const watermark = shortWatermarkOf(sessionId)
    const plan = planShortNumbers(mine, watermark)
    for (const assignment of plan.assignments) {
      const current = table.get(assignment.id)
      if (current === undefined) continue
      const updated = { ...current, short: assignment.short }
      await table.put(assignment.id, updated)
      const cached = mine.find(record => record.id === assignment.id)
      if (cached !== undefined) cached.short = assignment.short
    }
    if (plan.high !== watermark) await raiseShortWatermark(sessionId, plan.high)
    return plan.high
  }

  // --- 自动检查点：每条真实用户消息（append、source.kind='user'）记录一条。
  // 宿主注入的 user/message（runtime-context / skill-catalog / time-context 等）不是用户消息，不记录。
  // undo 重放归档事件期间同样不记录（恢复的是历史消息，不是新发送的用户消息）。
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'user/message') return
    if (event.surfaceOp !== 'append') return
    if (event.data?.source?.kind !== 'user') return
    if (undoReplay === session) return
    const sessionId = String(session.id)
    const seq = event.seq
    const time = typeof event.time === 'number' && Number.isFinite(event.time) ? Math.trunc(event.time) : Date.now()
    const preview = previewOfUserMessage(event.data, LIMITS.PREVIEW_LENGTH)
    void schedule(async () => {
      try {
        const table = await getTablePromise()
        const high = await ensureShortNumbers(table, sessionId)
        const short = high + 1
        const record = {
          id: randomUUID(),
          short,
          sessionId,
          seq,
          time,
          kind: CHECKPOINT_KINDS.AUTO,
          preview,
        }
        await table.put(record.id, record)
        shortRecordsBySession.get(sessionId)?.push(record)
        await raiseShortWatermark(sessionId, short)
      } catch (error) {
        warn(`auto checkpoint failed: ${messageOf(error)}`)
      }
    })
  })

  // --- session projection 'kt-rewind'（可选能力；随插件 fiber 卸载撤销）。
  const projectionStatus = { registered: false, error: undefined, ready: Promise.resolve() }
  ctx.inject(['sessionProjections'], (projectionCtx) => {
    try {
      const handle = projectionCtx.sessionProjections.register(ktRewindProjectionDefinition)
      if (handle !== null && typeof handle === 'object' && typeof handle.then === 'function') {
        projectionStatus.ready = Promise.resolve(handle).then(
          () => { projectionStatus.registered = true; projectionStatus.error = undefined },
          (error) => { projectionStatus.registered = false; projectionStatus.error = error; warn(`session projection registration failed: ${messageOf(error)}`) },
        )
      } else {
        projectionStatus.registered = true
      }
    } catch (error) {
      projectionStatus.error = error
      warn(`session projection registration failed: ${messageOf(error)}`)
    }
  })

  // --- 会话检查点记录读取（含短号对账）。
  async function recordsFor(session) {
    const sessionId = String(session.id)
    const table = await getTablePromise()
    await ensureShortNumbers(table, sessionId)
    const rows = [...table.entries()]
      .filter(([, record]) => record.sessionId === sessionId)
      .map(([, record]) => record)
    rows.sort((a, b) => (a.short ?? 0) - (b.short ?? 0) || a.time - b.time || a.seq - b.seq)
    return rows
  }
  return { getTablePromise, schedule, drain, ensureShortNumbers, recordsFor, projectionStatus, setUndoReplay }
}
