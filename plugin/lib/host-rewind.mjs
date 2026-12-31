// host-rewind.mjs — 从 index.mjs apply 闭包机械下沉的宿主模块（行为不变）。
import { sessionEvents, surfaceNodesOf } from './host-core.mjs'
import { MARKER_SOURCE_KIND, REWIND_MARKER_TEXT, HIDE_RANGE_RECORD_TYPE, COMPACT_STATS_RECORD_TYPE } from './constants.mjs'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import * as archive from './archive.mjs'
import { buildCompactionStats, countSummarizedSteps, measureSummaryTokens, pickTokensBefore, pickTokensAfter } from './compaction-stats.mjs'
import { buildManualCompactionLifecycleData } from './compaction.mjs'
import { busyReason, confirmRewind } from './gate.mjs'
import { isLastRealUserMessage, planDelete, planDeleteTurn, planRewindAfterMessage, planRewindBeforeMessage, seqsForStorage, computeUiHiddenSeqsForPlan, computeUiHiddenSeqsForRange } from './truncation-plan.mjs'
import { extractUserMessageText, formatCheckpointList } from './checkpoints.mjs'
import { messageOf } from './errors.mjs'
import { planUndoReplay } from './replay.mjs'
import { randomUUID } from 'node:crypto'

export function createHostRewind(deps) {
  const { ctx, dataDirOf, drain, getLive, precompact, readContextUsage, recordsFor, schedule, setUndoReplay, warn } = deps
  /** @param {any} session */
  async function handleList(session) {
    try {
      await drain()
      const rows = await recordsFor(session)
      const surface = new Set(surfaceNodesOf(session))
      const formatted = rows.map(record => ({ ...record, rewound: !surface.has(record.seq) }))
      return { kind: 'success', text: formatCheckpointList(formatted, { sessionId: String(session.id) }) }
    } catch (error) {
      return { kind: 'error', text: `kt-rewind: 无法读取检查点：${messageOf(error)}` }
    }
  }

  /**
   * 归档被遮蔽的 surface 节点并追加 replace 标记事件（核心原语）。
   * @param {any} session - 会话。
   * @param {any} plan - 成功的截断规划（含 startSeq/endSeq/shadowedSeqs/affected）。
   * @param {{checkpointShort?: number}} [meta] - 归档元数据。
   * @returns {Promise<{ok: true, affected: number, startSeq: number, endSeq: number, markerSeq: number, archiveId: string, warning: string} | {ok: false, error: string}>} 结果。
   */
  /** 给手动压缩 replace 套上官方 compaction/start -> summary -> replace -> end 日志生命周期，触发系统提示按当前预设重建。 */
  async function runManualCompactionWithLifecycle(session, fresh, opts, summaryMeta) {
    const compactionId = randomUUID()
    session.append('compaction/start', buildManualCompactionLifecycleData({ phase: 'start', compactionId }), {})
    const tokenCount = Array.isArray(fresh.shadowedSeqs)
      ? fresh.shadowedSeqs.reduce((sum, seq) => {
          const e = sessionEvents(session).find(item => item.seq === seq)
          const text = JSON.stringify(e?.data?.message?.content ?? e?.data?.content ?? '')
          return sum + Math.ceil(text.length / 3)
        }, 0)
      : 0
    session.append('compaction/summary', buildManualCompactionLifecycleData({
      phase: 'summary',
      compactionId,
      plan: fresh,
      summaryText: opts.replacementText,
      provider: summaryMeta?.provider,
      model: summaryMeta?.model,
      tokenCount,
    }), {})
    let closed = false
    const closeEnd = (errorText) => {
      if (closed) return
      closed = true
      try {
        session.append('compaction/end', buildManualCompactionLifecycleData({ phase: 'end', compactionId, error: errorText }), {})
      } catch (endError) {
        warn(`kt-rewind: compaction/end append failed: ${messageOf(endError)}`)
      }
    }
    try {
      const replaced = await archiveAndReplace(session, fresh, opts)
      if (!replaced.ok) closeEnd(replaced.error)
      else closeEnd()
      return replaced
    } catch (error) {
      closeEnd(messageOf(error))
      throw error
    }
  }

  async function archiveAndReplace(session, plan, meta = {}) {
    const sessionId = String(session.id)
    const events = sessionEvents(session)
    const shadowedEvents = plan.shadowedSeqs
      .map(seq => events.find(event => event.seq === seq))
      .filter(event => event !== undefined)
      .map(event => JSON.parse(JSON.stringify(event)))
    const dataDir = dataDirOf()
    const archiveId = randomUUID()
    const createdAt = Date.now()
    let tokensBefore
    if (meta.stats) {
      try { tokensBefore = pickTokensBefore(await readContextUsage(sessionId)) } catch { /* 计量失败不阻塞 */ }
    }
    let blob
    try {
      blob = await archive.writeArchiveBlob(dataDir, {
        id: archiveId,
        sessionId,
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        checkpointShort: meta.checkpointShort,
        createdAt,
        events: shadowedEvents,
      })
    } catch (error) {
      return { ok: false, error: `归档失败，未执行操作：${messageOf(error)}` }
    }
    const markerData = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: typeof meta.replacementText === 'string' && meta.replacementText !== '' ? meta.replacementText : REWIND_MARKER_TEXT }],
      source: { kind: typeof meta.sourceKind === 'string' && meta.sourceKind !== '' ? meta.sourceKind : MARKER_SOURCE_KIND },
    }
    let marker
    try {
      marker = session.append('user/message', markerData, {
        surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
        sourceEventSeqs: seqsForStorage(plan.shadowedSeqs),
      })
    } catch (error) {
      await archive.removeArchiveFile(dataDir, blob.file).catch(() => {})
      return { ok: false, error: `追加回退标记失败，未修改会话：${messageOf(error)}` }
    }
    let warning = ''
    if (meta.stats) {
      try {
        const summaryText = markerData.content.map(part => part?.text || '').join('')
        let tokensAfter
        try { tokensAfter = pickTokensAfter(await readContextUsage(sessionId)) } catch { /* 计量失败不阻塞 */ }
        const stats = buildCompactionStats({
          mode: meta.stats.mode ?? 'manual',
          stepsSummarized: countSummarizedSteps(events, plan.shadowedSeqs),
          tokensBefore,
          tokensAfter,
          summaryTokens: measureSummaryTokens(ctx.get('tokenMeter'), summaryText),
          durationMs: Date.now() - (Number.isFinite(meta.stats.startedAt) ? meta.stats.startedAt : createdAt),
        })
        if (stats) {
          appendPluginRecord(session, COMPACT_STATS_RECORD_TYPE, {
            markerSeq: marker.seq, startSeq: plan.startSeq, endSeq: plan.endSeq, stats,
          })
        }
      } catch (error) {
        warn(`kt-rewind: 压缩账目写入降级: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
      }
    }
    try {
      await archive.appendArchiveEntry(dataDir, {
        id: archiveId,
        sessionId,
        checkpointShort: meta.checkpointShort ?? null,
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        affected: plan.affected,
        markerSeq: marker.seq,
        createdAt,
        file: blob.file,
        bytes: blob.bytes,
        ...(typeof meta.archiveKind === 'string' && meta.archiveKind !== '' ? { kind: meta.archiveKind } : {}),
        undone: false,
      })
      await archive.enforceArchiveLimits(dataDir, {
        maxArchives: getLive().maxArchives,
        maxArchiveBytes: getLive().maxArchiveBytes,
      })
    } catch (error) {
      warning = `（注意：归档索引写入失败，undo 可能不可用：${messageOf(error)}）`
      warn(`archive index update failed: ${messageOf(error)}`)
    }
    return {
      ok: true,
      affected: plan.affected,
      startSeq: plan.startSeq,
      endSeq: plan.endSeq,
      markerSeq: marker.seq,
      archiveId,
      warning,
    }
  }

  /**
   * 按操作类型选截断规划函数（performTruncation 首次规划与串行重校验共用）。
   * @param {'rewind' | 'rewind-to' | 'delete' | 'delete-turn' | 'withdraw'} kind - 操作类型。
   * @param {readonly any[]} events - 会话事件。
   * @param {readonly number[]} surface - surface 节点 seq。
   * @param {number} targetSeq - 目标 seq。
   * @returns {any} 规划结果。
   */
  function planForKind(kind, events, surface, targetSeq) {
    if (kind === 'delete') return planDelete(events, surface, targetSeq)
    if (kind === 'delete-turn') return planDeleteTurn(events, surface, targetSeq)
    if (kind === 'rewind-to') return planRewindAfterMessage(events, surface, targetSeq)
    return planRewindBeforeMessage(events, surface, targetSeq)
  }

  /**
   * 追加 hide-range 记录：把本次 replace 区间内（含该回合收尾）的非 surface 生命周期事件
   * 一并交给界面隐藏，保证 turn/end 上的「本轮运行失败」报错卡随回退/删除/重试一起消失。
   * 删除类沿用 computeUiHiddenSeqsForPlan 的既有口径；回退/重试/撤回按区间所属回合计算。
   * @param {any} session - 会话。
   * @param {any} plan - 成功的截断规划（含 startSeq/endSeq/shadowedSeqs）。
   * @param {number} markerSeq - replace 标记事件 seq（投影按它合并区间）。
   * @param {'rewind' | 'rewind-to' | 'delete' | 'delete-turn' | 'withdraw' | 'retry'} kind - 操作类型。
   */
  function appendHideRangeRecord(session, plan, markerSeq, kind) {
    try {
      const uiSeqs = kind === 'delete' || kind === 'delete-turn'
        ? computeUiHiddenSeqsForPlan(sessionEvents(session), plan, kind, surfaceNodesOf(session))
        : computeUiHiddenSeqsForRange(sessionEvents(session), plan, surfaceNodesOf(session))
      appendPluginRecord(session, HIDE_RANGE_RECORD_TYPE, {
        startSeq: plan.startSeq,
        endSeq: plan.endSeq,
        markerSeq,
        seqs: uiSeqs,
      })
    } catch (error) {
      warn(`kt-rewind: hide-range record append failed: ${messageOf(error)}`)
    }
  }

  /**
   * 通用截断操作（rewind / rewind-to / delete / delete-turn / withdraw）：空闲检查 → 规划 → 可选确认门 →
   * 串行重校验 → 归档 + replace 标记追加。
   * - rewind：命令回退到检查点之前（从目标到末尾）；
   * - rewind-to：消息行「回退到此」（保留目标消息，只移除其后的对话）；
   * - delete：只删目标一条（assistant 连同其工具结果组）；
   * - delete-turn：从目标用户消息删到下一轮用户消息之前（整轮）；
   * - withdraw：仅最后一条真实用户消息；删除该轮到末尾并把原文回填输入框。
   * @param {any} session - 会话。
   * @param {any} agent - agent（确认门用）。
   * @param {{targetSeq: number, kind?: 'rewind' | 'rewind-to' | 'delete' | 'delete-turn' | 'withdraw', requireConfirm?: boolean, signal?: AbortSignal, checkpointShort?: number}} opts - 选项。
   * @returns {Promise<{ok: true, affected: number, startSeq: number, endSeq: number, markerSeq: number, archiveId: string, warning: string, text?: string} | {ok: false, error: string}>} 结果。
   */
  async function performTruncation(session, agent, opts) {
    const { targetSeq, kind = 'rewind', requireConfirm = false, signal } = opts
    if (!Number.isInteger(targetSeq) || targetSeq < 0) {
      return { ok: false, error: `目标 seq 必须是非负整数（收到 ${String(targetSeq)}）` }
    }
    const busy = busyReason(sessionEvents(session))
    if (busy !== null) {
      return { ok: false, error: `会话正忙（${busy}），无法执行；请等待当前生成/工具调用结束并处于空闲状态后再试` }
    }
    const events = sessionEvents(session)
    const surface = surfaceNodesOf(session)
    const targetEvent = events.find(event => event.seq === targetSeq)
    if (kind === 'withdraw' && targetEvent?.type !== 'user/message') {
      return { ok: false, error: `只能撤回用户消息（seq ${targetSeq} 不是 user/message）` }
    }
    // 只允许对真实用户消息（source.kind='user'）做回退/删除/撤回；宿主注入的上下文消息不是用户消息。
    if (targetEvent?.type === 'user/message' && targetEvent?.data?.source?.kind !== 'user') {
      const injectedKind = String(targetEvent?.data?.source?.kind ?? 'unknown')
      return { ok: false, error: `只能对真实用户消息执行该操作（seq ${targetSeq} 是宿主注入的 ${injectedKind} 消息）` }
    }
    // 撤回并重发只针对最后一条用户轮；中间轮用「删除整轮」保留后续对话。
    if (kind === 'withdraw' && targetEvent?.type === 'user/message'
      && targetEvent?.data?.source?.kind === 'user'
      && !isLastRealUserMessage(events, surface, targetSeq)) {
      return { ok: false, error: '撤回并重发只能用于最后一条用户消息；要删掉中间某一轮并保留后面的对话，请用「删除整轮」' }
    }
    const plan = planForKind(kind, events, surface, targetSeq)
    if (!plan.ok) return { ok: false, error: `${plan.error.message}（${plan.error.code}）` }
    const withdrawText = kind === 'withdraw' ? extractUserMessageText(targetEvent?.data) : undefined
    let checkpointShort = opts.checkpointShort
    if (checkpointShort === undefined) {
      try {
        const rows = await recordsFor(session)
        const match = rows.find(row => row.seq === targetSeq) ?? [...rows].reverse().find(row => row.seq <= targetSeq)
        checkpointShort = match?.short
      } catch {
        checkpointShort = undefined
      }
    }
    if (requireConfirm) {
      const action = kind === 'delete'
        ? '删除该消息'
        : kind === 'delete-turn'
          ? '删除整轮（该用户消息及本轮的助手回复/工具调用与结果，后续轮保留）'
          : kind === 'rewind-to'
            ? '回退到此消息（保留该消息，移除其后的对话）'
            : kind === 'withdraw'
              ? '撤回该消息并回填原文'
              : `回退到检查点 #${checkpointShort ?? '?'} 之前`
      const summary = `将${action}：遮蔽当前 surface 的 ${plan.affected} 个节点（seq ${plan.startSeq}..${plan.endSeq}）。被遮蔽内容会先归档，可用 /kt-rewind undo 撤销。`
      const verdict = await confirmRewind({ ctx, confirmVia: getLive().confirmVia, summary }, agent, signal)
      if (!verdict.allowed) {
        const verb = kind === 'delete' ? '删除' : kind === 'delete-turn' ? '删除整轮' : kind === 'withdraw' ? '撤回' : '回退'
        return { ok: false, error: `未执行${verb}（${verdict.reason ?? 'confirmation denied'}）` }
      }
    }
    return schedule(async () => {
      const busyAgain = busyReason(sessionEvents(session))
      if (busyAgain !== null) return { ok: false, error: `会话正忙（${busyAgain}），未执行操作` }
      const fresh = planForKind(kind, sessionEvents(session), surfaceNodesOf(session), targetSeq)
      if (!fresh.ok) return { ok: false, error: `${fresh.error.message}（${fresh.error.code}）` }
      const replaceMeta = { checkpointShort }
      if (kind === 'delete-turn') {
        replaceMeta.replacementText = '此处的一轮对话（含提问、助手回复与工具过程）已被删除，不再进入当前上下文。'
      } else if (kind === 'delete') {
        replaceMeta.replacementText = '此处的一条消息已被删除，不再进入当前上下文。'
      }
      const replaced = await archiveAndReplace(session, fresh, replaceMeta)
      if (!replaced.ok) return replaced
      appendHideRangeRecord(session, fresh, replaced.markerSeq, kind)
      return { ...replaced, text: withdrawText }
    })
  }

  /**
   * 撤销本会话最近一条未撤销归档：空闲检查 → 读取归档 → 重新追加归档事件
   * （surfaceOp append，新 seq）→ 标记归档已撤销。
   * @param {any} session - 会话。
   * @returns {Promise<{ok: true, affected: number, restoredSeqs: number[], entryId: string, text: string} | {ok: false, error: string}>} 结果。
   */
  async function performUndo(session) {
    precompact.invalidate(String(session.id), { rewind: true, reason: 'undo' })
    return schedule(async () => {
      const busy = busyReason(sessionEvents(session))
      if (busy !== null) {
        return { ok: false, error: `会话正忙（${busy}），无法撤销；请等待当前生成/工具调用结束并处于空闲状态后再试` }
      }
      const sessionId = String(session.id)
      const dataDir = dataDirOf()
      let entry
      try {
        const entries = await archive.listSessionArchives(dataDir, sessionId)
        entry = entries.filter(item => item.undone !== true).at(-1)
      } catch (error) {
        return { ok: false, error: `无法读取归档索引：${messageOf(error)}` }
      }
      if (entry === undefined) {
        return { ok: false, error: '当前会话没有可撤销的回退' }
      }
      // 顺序约束：只能撤销日志里最后一个 surface replace，避免连续 undo 顺序颠倒。
      // 回退后继续对话再 undo 是受支持的流程：归档消息会作为新 turn 追加到末尾。
      const logEvents = sessionEvents(session)
      // tool/result 的占位符替换不算结构性回退标记，不能挡住随后立即 undo。
      const lastReplace = [...logEvents].reverse().find(event => event?.surfaceOp?.op === 'replace' && event.type !== 'tool/result')
      if (lastReplace === undefined || lastReplace.seq !== entry.markerSeq) {
        return { ok: false, error: `只能撤销最近一次回退/压缩：归档 ${String(entry.id).slice(0, 8)} 的标记 seq ${String(entry.markerSeq)} 不是当前日志最后一个 surface replace（最新是 ${lastReplace === undefined ? '无' : `seq ${lastReplace.seq}`}）` }
      }
      let blob
      try {
        blob = await archive.readArchiveBlob(dataDir, entry)
      } catch (error) {
        const code = /** @type {{code?: string}} */ (error).code
        if (code === 'ARCHIVE_MISSING') {
          return { ok: false, error: `最近一次回退的归档已被清理，无法撤销（归档 ${entry.id} 不存在）` }
        }
        return { ok: false, error: `读取归档失败，无法撤销：${messageOf(error)}` }
      }
      const archived = blob.events.filter(event => event !== null && typeof event === 'object' && typeof event.type === 'string')
      if (archived.length === 0) {
        return { ok: false, error: `归档 ${entry.id} 为空，无法撤销` }
      }
      // 结构化重放：把归档消息重放进一个完整的新 turn（turn/start → step → … → turn/end），
      // 保持日志的轮次/步骤/工具生命周期不变量，持久化层重载时不会判为 corrupt。
      const plan = planUndoReplay(sessionEvents(session), archived)
      if (!plan.ok) return { ok: false, error: `无法规划撤销重放：${plan.error}` }
      if (plan.restored === 0) return { ok: false, error: `归档 ${entry.id} 没有可重放的消息（跳过 ${plan.skipped} 条）` }
      const restoredSeqs = []
      // undo 重放期间抑制自动检查点：session/event 在 append 内同步触发，故用同步标志位。
      setUndoReplay(session)
      let appendError
      let openTurn
      let openStep
      try {
        for (const item of plan.events) {
          const out = session.append(item.type, item.data, item.opts)
          restoredSeqs.push(out.seq)
          if (item.type === 'turn/start') { openTurn = item.data?.turn; openStep = undefined }
          else if (item.type === 'step/start') { openStep = item.data?.step }
          else if (item.type === 'step/end') { openStep = undefined }
          else if (item.type === 'turn/end') { openStep = undefined; openTurn = undefined }
        }
      } catch (error) {
        appendError = error
      } finally {
        setUndoReplay(undefined)
      }
      if (appendError !== undefined) {
        // 部分 append 失败：尽力补齐未闭合的 step/turn，避免日志留下半开生命周期。
        try {
          if (openStep !== undefined) {
            session.append('step/end', { turn: openTurn ?? plan.turn, step: openStep }, {})
            openStep = undefined
          }
          if (openTurn !== undefined) {
            session.append('turn/end', { turn: openTurn, reason: { kind: 'completed' } }, {})
            openTurn = undefined
          }
        } catch (closeError) {
          warn(`undo partial failure close lifecycle failed: ${messageOf(closeError)}`)
        }
        if (restoredSeqs.length === 0) {
          return {
            ok: false,
            error: `恢复归档事件失败（已重放 0/${plan.events.length} 条，归档保持未撤销）：${messageOf(appendError)}`,
          }
        }
        // 已有消息恢复成功：标记归档为部分撤销，禁止重试导致重复重放。
        try {
          await archive.updateArchiveEntry(dataDir, entry.id, {
            undone: true,
            undoneAt: Date.now(),
            restoredSeqs,
            partial: true,
          })
        } catch (stateError) {
          warn(`archive undo partial state update failed: ${messageOf(stateError)}`)
        }
        return {
          ok: false,
          error: `恢复归档事件中途失败（已重放 ${restoredSeqs.length}/${plan.events.length} 条，已补齐未闭合轮次并标记为部分撤销，不能重试以免重复）：${messageOf(appendError)}`,
          restoredSeqs,
        }
      }
      let undoWarning = ''
      let hiddenDocSeq
      if (entry.kind === 'compact' && Number.isInteger(entry.markerSeq) && surfaceNodesOf(session).includes(entry.markerSeq)) {
        // 撤销手动压缩：重放原始消息后，把当前上下文里的压缩交接文档替换为“已撤销压缩”标记，
        // 避免旧摘要继续留在模型上下文里与原文并存。
        try {
          const hideMarker = session.append('user/message', {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: '已撤销压缩，原始对话已恢复。' }],
            source: { kind: MARKER_SOURCE_KIND },
          }, {
            surfaceOp: { op: 'replace', startSeq: entry.markerSeq, endSeq: entry.markerSeq },
            sourceEventSeqs: [entry.markerSeq],
          })
          hiddenDocSeq = hideMarker.seq
        } catch (error) {
          undoWarning = `（注意：隐藏压缩交接文档失败，旧文档仍留在上下文中：${messageOf(error)}）`
          warn(`archive undo hide compact doc failed: ${messageOf(error)}`)
        }
      }
      try {
        await archive.updateArchiveEntry(dataDir, entry.id, {
          undone: true,
          undoneAt: Date.now(),
          restoredSeqs,
          ...(hiddenDocSeq === undefined ? {} : { hiddenDocSeq }),
        })
      } catch (error) {
        warn(`archive undo state update failed: ${messageOf(error)}`)
        return {
          ok: false,
          error: `内容已恢复到会话（${restoredSeqs.length} 条消息），但撤销状态写入归档索引失败，归档仍显示未撤销；请勿重试 undo，以免重复恢复：${messageOf(error)}`,
          restoredSeqs,
          entryId: entry.id,
          ...(hiddenDocSeq === undefined ? {} : { hiddenDocSeq }),
        }
      }
      const firstSeq = restoredSeqs[0]
      const lastSeq = restoredSeqs[restoredSeqs.length - 1]
      const actionLabel = entry.kind === 'compact' ? '已撤销最近一次压缩' : '已撤销最近一次回退'
      return {
        ok: true,
        affected: plan.restored,
        restoredSeqs,
        entryId: entry.id,
        ...(hiddenDocSeq === undefined ? {} : { hiddenDocSeq }),
        text: `${actionLabel}（归档 ${String(entry.id).slice(0, 8)}）：在新 turn ${plan.turn} 中重放 ${plan.restored} 条消息（新 seq ${firstSeq}..${lastSeq}），模型重新可见。${entry.kind === 'compact' ? '原压缩交接文档已移出上下文。' : ''}${plan.degraded > 0 ? `（${plan.degraded} 条缺少工具结果的助手消息已降级为文本）` : ''}${undoWarning}`,
      }
    })
  }
  return { handleList, runManualCompactionWithLifecycle, archiveAndReplace, planForKind, appendHideRangeRecord, performTruncation, performUndo }
}
