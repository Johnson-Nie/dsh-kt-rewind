// host-commands.mjs — 从 index.mjs apply 闭包机械下沉的宿主模块（行为不变）。
import { readContextWindowTokens, sessionEvents, surfaceNodesOf } from './host-core.mjs'
import { COMMAND_NAME, COMPACT_SOURCE_KIND } from './constants.mjs'
import { COMPACT_ALREADY_RUNNING_TEXT, COMPACT_CANCELLED_TEXT, COMPACT_HINT, createManualCompactionRegistry, formatCompactFollowUpFailure, formatCompactThenSent, normalizeThenText, parseCompactArgs, withThenRetryEcho } from './compact-flow.mjs'
import * as archive from './archive.mjs'
import { busyReason } from './gate.mjs'
import { checkHostCompatibility, readHostDshVersion } from './compat.mjs'
import { composeCompactReplacement, planCompact, searchEvidence } from './compaction.mjs'
import { createRequire } from 'node:module'
import fs from 'node:fs/promises'
import { isShortNumber } from './checkpoints.mjs'
import { messageOf } from './errors.mjs'
import { pruneOldToolResultsWithDigest } from './tool-prune.mjs'
import { randomUUID } from 'node:crypto'
import { sameSeqList } from './precompact.mjs'

export function createHostCommands(deps) {
  const { buildCompactDocument, compactionOverride, ctx, dataDirOf, drain, getLive, getTablePromise, handleList, handoffHost, performTruncation, performUndo, precompact, projectionStatus, recordsFor, runManualCompactionWithLifecycle, schedule, tidyHost, warn } = deps
  /** @param {any} session @param {any} agent @param {number} short @param {AbortSignal} signal */
  async function handleRewind(session, agent, short, signal) {
    await drain()
    let record
    try {
      const rows = await recordsFor(session)
      record = rows.find(item => item.short === short)
    } catch (error) {
      return { kind: 'error', text: `kt-rewind: 无法读取检查点：${messageOf(error)}` }
    }
    if (record === undefined) {
      return { kind: 'error', text: `kt-rewind: 找不到检查点 #${short}（用 /kt-rewind 查看当前会话检查点）` }
    }
    const result = await performTruncation(session, agent, {
      targetSeq: record.seq,
      kind: 'rewind',
      requireConfirm: true,
      signal,
      checkpointShort: record.short,
    })
    if (!result.ok) return { kind: 'error', text: `kt-rewind: ${result.error}` }
    return {
      kind: 'success',
      text: `kt-rewind: 已回退到检查点 #${record.short} 之前：影响 ${result.affected} 条消息（区间 seq ${result.startSeq}..${result.endSeq}，marker seq ${result.markerSeq}）。被遮蔽内容已归档，可用 /kt-rewind undo 撤销。${result.warning}`,
    }
  }

  /** @param {any} session */
  async function handleUndo(session) {
    const result = await performUndo(session)
    if (!result.ok) return { kind: 'error', text: `kt-rewind: ${result.error}` }
    return { kind: 'success', text: `kt-rewind: ${result.text}` }
  }

  /** @param {any} session @param {string[]} tokens */
  async function handleArchive(session, tokens) {
    const sub = tokens[1]
    if (sub === 'clear') {
      return schedule(async () => {
        const dataDir = dataDirOf()
        const all = tokens.includes('--all') || tokens.includes('all')
        try {
          const count = await archive.clearArchives(dataDir, all ? undefined : String(session.id))
          return {
            kind: 'success',
            text: all
              ? `kt-rewind: 已清空全部归档（${count} 条）；对应回退之后无法 undo。`
              : `kt-rewind: 已清空本会话归档（${count} 条）；对应回退之后无法 undo。`,
          }
        } catch (error) {
          return { kind: 'error', text: `kt-rewind: 清空归档失败：${messageOf(error)}` }
        }
      })
    }
    if (sub === 'list') {
      try {
        const entries = await archive.listSessionArchives(dataDirOf(), String(session.id))
        if (entries.length === 0) return { kind: 'success', text: 'kt-rewind: 当前会话没有归档。' }
        const lines = entries.map(entry => `  ${String(entry.id).slice(0, 8)}  marker seq ${entry.markerSeq}  区间 ${entry.startSeq}..${entry.endSeq}  ${entry.undone ? '[已撤销]' : '[可撤销]'}`)
        return { kind: 'success', text: ['当前会话归档：', ...lines].join('\n') }
      } catch (error) {
        return { kind: 'error', text: `kt-rewind: 读取归档失败：${messageOf(error)}` }
      }
    }
    return { kind: 'error', text: 'kt-rewind: 用法：/kt-rewind archive clear [--all] | archive list' }
  }

  /** @param {any} session @param {any} agent */
  async function handleSelfcheck(session, agent) {
    const lines = []
    let ok = true
    /** @param {boolean} condition @param {string} label @param {string} detail */
    const item = (condition, label, detail) => {
      if (!condition) ok = false
      lines.push(`[${condition ? 'ok' : 'FAIL'}] ${label}${detail ? `: ${detail}` : ''}`)
    }

    // 1) DSH 包版本
    const require = createRequire(import.meta.url)
    const versions = []
    for (const pkg of ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-storage-domain', '@deepseek-ai/dsh-commands']) {
      try {
        const info = require(`${pkg}/package.json`)
        versions.push(`${pkg.replace('@deepseek-ai/', '')}@${info.version}`)
      } catch {
        versions.push(`${pkg.replace('@deepseek-ai/', '')}@unknown`)
      }
    }
    item(versions.every(entry => !entry.endsWith('@unknown')), 'DSH packages', versions.join(', '))
    const hostCheck = checkHostCompatibility(readHostDshVersion())
    item(hostCheck.ok, 'host version', hostCheck.detail)

    // 2) 会话关键 API
    const apiChecks = {
      snapshotEvents: typeof session?.snapshotEvents === 'function',
      deriveMessages: typeof session?.deriveMessages === 'function',
      surface: Array.isArray(session?.surface?.nodes),
      append: typeof session?.append === 'function',
    }
    const missingApi = Object.entries(apiChecks).filter(([, present]) => !present).map(([key]) => key)
    item(missingApi.length === 0, 'session API', missingApi.length === 0 ? 'snapshotEvents/deriveMessages/surface/append' : `missing ${missingApi.join(', ')}`)

    // 3) 存储领域
    let storageOk = false
    let storageDetail = ''
    try {
      if (ctx.get('storageDomain') === undefined) {
        storageDetail = 'storageDomain service is not composed'
      } else {
        const table = await getTablePromise()
        storageOk = typeof table?.get === 'function' && typeof table?.put === 'function' && typeof table?.entries === 'function'
        storageDetail = storageOk ? "domain 'kt_rewind' (logical kt-rewind) table 'checkpoints' open" : 'table handle shape unexpected'
      }
    } catch (error) {
      storageDetail = messageOf(error)
    }
    item(storageOk, 'storageDomain', storageDetail)

    // 4) session projection 注册
    await new Promise(resolve => setImmediate(resolve))
    try { await projectionStatus.ready } catch {}
    let projectionOk = false
    let projectionDetail = ''
    if (ctx.get('sessionProjections') === undefined) {
      projectionDetail = 'sessionProjections service is not composed'
    } else if (!projectionStatus.registered) {
      projectionDetail = projectionStatus.error ? messageOf(projectionStatus.error) : 'registration pending or failed'
    } else {
      projectionOk = true
      projectionDetail = "key 'kt-rewind' registered"
      try {
        const registry = ctx.get('sessionProjections')
        if (typeof registry?.snapshot === 'function' && session) {
          const snapshot = registry.snapshot(session)
          if (snapshot?.values !== undefined && Object.hasOwn(snapshot.values, 'kt-rewind')) {
            projectionDetail = "key 'kt-rewind' registered (snapshot served)"
          }
        }
      } catch (error) {
        projectionDetail = `registered but snapshot failed: ${messageOf(error)}`
      }
    }
    item(projectionOk, 'sessionProjections', projectionDetail)

    // 5) 命令注册
    let commandOk = false
    let commandDetail = ''
    try {
      const listed = typeof ctx.commands?.list === 'function' ? ctx.commands.list(agent) : []
      commandOk = Array.isArray(listed) && listed.some(entry => entry?.name === COMMAND_NAME)
      if (!commandOk && typeof ctx.commands?.find === 'function') {
        commandOk = ctx.commands.find(agent, COMMAND_NAME) !== undefined
      }
      commandDetail = commandOk ? `/${COMMAND_NAME} registered` : `/${COMMAND_NAME} not found`
    } catch (error) {
      commandDetail = messageOf(error)
    }
    item(commandOk, 'command', commandDetail)

    // 5b) Typert Remote 服务
    const remoteOk = ctx.get('ktRewind') !== undefined
    item(remoteOk, 'remote service', remoteOk ? 'ktRewind (14 methods: listCheckpoints/rewindTo/retryTurn/deleteMessage/deleteTurn/withdrawMessage/undo/handoffSession/handoffOptions/handoffSessionWithOptions/tidyGet/tidySavePolicy/tidyCall/compactCancel)' : 'ktRewind service missing')

    // 6) 归档目录可写
    let archiveOk = false
    let archiveDetail = ''
    try {
      const dir = archive.archiveRoot(dataDirOf())
      await fs.mkdir(dir, { recursive: true })
      await fs.access(dir)
      archiveOk = true
      archiveDetail = dir
    } catch (error) {
      archiveDetail = messageOf(error)
    }
    item(archiveOk, 'archive dir', archiveDetail)

    return {
      kind: ok ? 'success' : 'error',
      text: [`kt-rewind selfcheck: ${ok ? 'PASS' : 'FAIL'}`, ...lines].join('\n'),
    }
  }

  /** 把当前会话交接为新对话（`/kt-rewind handoff` 与 `/kt-handoff` 共用）。 */
  async function handleHandoff(session, focusRaw) {
    if (session === undefined || session === null) {
      return { kind: 'error', text: 'kt-handoff: 当前没有活动会话' }
    }
    try {
      const focus = typeof focusRaw === 'string' ? focusRaw.trim() : ''
      const result = await handoffHost.handoffFromSource({ sessionId: String(session.id), focus, notifySource: true })
      if (!result.ok) return { kind: 'error', text: `kt-handoff: ${result.error}` }
      return {
        kind: 'success',
        text: `kt-handoff: 已创建交接对话「${result.title}」（session ${result.sessionId}），首条交接消息已发送。${result.warning ? `（${result.warning}）` : ''}`,
      }
    } catch (error) {
      return { kind: 'error', text: `kt-handoff: ${messageOf(error)}` }
    }
  }

  /**
   * 压缩交接文档格式的结果文本（命令与 kt_recall 工具共用）。
   * @param {{total: number, hits: Array<{seq: number, role: string, text: string, inContext?: boolean}>}} result - 检索结果。
   * @returns {string} 文本。
   */
  function renderRecallHits(result) {
    if (result.hits.length === 0) return '没有找到匹配的原始证据；可换关键词或按 seq 查询（只能查本会话的对话/工具事件）。'
    const lines = [`命中 ${result.total} 条（显示 ${result.hits.length} 条）：`]
    for (const hit of result.hits) {
      const where = hit.inContext === false ? '（已不在当前上下文，来自归档日志）' : hit.inContext === true ? '（当前上下文可见）' : ''
      const page = typeof hit.totalChars === 'number'
        ? (typeof hit.offset === 'number'
          ? `\n[本页 offset=${hit.offset} / totalChars=${hit.totalChars}${hit.nextOffset === null ? '，已到末尾' : typeof hit.nextOffset === 'number' ? `，可翻页 offset=${hit.nextOffset}` : ''}]`
          : `\n[全文已返回 totalChars=${hit.totalChars}]`)
        : ''
      lines.push(`〔seq:${hit.seq}〕 ${hit.role}${where}\n${hit.text}${page}`)
    }
    return lines.join('\n\n')
  }

  const manualCompactions = createManualCompactionRegistry()

  /** 取消当前会话进行中的手动压缩（提交前 abort，提交阶段拒绝）。 */
  function cancelManualCompaction(session) {
    return manualCompactions.cancel(String(session?.id ?? ''))
  }

  /** /kt-rewind compact cancel：与 Remote compactCancel 共用同一登记表。 */
  function handleCompactCancel(session) {
    const result = cancelManualCompaction(session)
    return { kind: result.ok ? 'success' : 'error', text: `kt-rewind compact: ${result.message}` }
  }

  /**
   * 压缩提交成功后，经宿主正常 prompt 路径把接续消息作为真实用户消息写入会话并触发一轮；
   * 不直接 append、不伪造 source（source.kind='user' 由宿主 prompt 路径写入）。
   * @param {any} session - 会话。
   * @param {string} thenText - 接续消息。
   * @returns {Promise<{ok: boolean, error?: string, persisted?: boolean}>} 结果；失败时 persisted 表示消息是否已进入会话。
   */
  async function promptCompactFollowUp(session, thenText) {
    const controller = ctx.get('sessionController')
    if (!controller || typeof controller.prompt !== 'function') {
      return { ok: false, error: 'sessionController 服务不可用', persisted: false }
    }
    const textOf = (event) => {
      const content = event?.data?.content
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.map(block => typeof block === 'string' ? block : block?.text ?? '').join('')
    }
    const beforeUserSeqs = new Set(sessionEvents(session).filter(event => event.type === 'user/message').map(event => event.seq))
    try {
      await controller.prompt({
        requestId: randomUUID(),
        sessionId: String(session.id),
        mode: 'queue',
        content: [{ type: 'text', text: thenText }],
      }, new AbortController().signal)
      return { ok: true, persisted: true }
    } catch (error) {
      const persisted = sessionEvents(session).some(event => event.type === 'user/message'
        && !beforeUserSeqs.has(event.seq)
        && event.data?.source?.kind === 'user'
        && textOf(event).includes(thenText))
      return { ok: false, error: messageOf(error), persisted }
    }
  }

  /**
   * /kt-rewind compact [重点] [--then <接续消息>]：按指南文档生成结构化压缩交接文档，替换较早历史（保留最近 2 轮原文），归档旧消息可 undo。
   * 带 --then 时仅在提交成功后经宿主正常 prompt 路径发送接续消息（不进摘要）；压缩失败/取消不发送并回显原文。
   * 运行期间登记 in-flight：提交前可用 /kt-rewind compact cancel 或 Remote compactCancel 取消（零副作用），提交阶段拒绝取消。
   * @param {any} session - 会话。
   * @param {any} agent - agent。
   * @param {string} focus - 用户指定的压缩重点。
   * @param {{followUp?: string | null}} [options] - followUp 为接续消息。
   * @returns {Promise<{kind: string, text: string}>} 命令结果。
   */
  async function handleCompact(session, agent, focus, options = {}) {
    const thenText = normalizeThenText(options.followUp)
    const outcome = await runManualCompact(session, agent, focus)
    if (outcome.kind !== 'success' || thenText === '') {
      return { kind: outcome.kind, text: withThenRetryEcho(outcome.text, thenText) }
    }
    const follow = await promptCompactFollowUp(session, thenText)
    if (follow.ok) return { kind: 'success', text: formatCompactThenSent(outcome.text, thenText) }
    return { kind: 'error', text: formatCompactFollowUpFailure(outcome.text, thenText, follow.error, follow.persisted) }
  }
  /**
   * 手动压缩主体：摘要模型调用可被 in-flight AbortController 取消；提交前取消零副作用。
   * 运行期间登记 in-flight：提交前可用 /kt-rewind compact cancel 或 Remote compactCancel 取消（零副作用），提交阶段拒绝取消。
   * @param {any} session - 会话。
   * @param {any} agent - agent。
   * @param {string} focus - 用户指定的压缩重点。
   * @returns {Promise<{kind: string, text: string}>} 命令结果。
   */
  async function runManualCompact(session, agent, focus) {
    const sessionId = String(session.id)
    const compactStartedAt = Date.now()
    await drain()
    const busy = busyReason(sessionEvents(session))
    if (busy !== null) return { kind: 'error', text: `kt-rewind compact: 会话正忙（${busy}），无法压缩；请等待当前生成/工具调用结束后再试` }
    const events = sessionEvents(session)
    const surface = surfaceNodesOf(session)
    const plan = planCompact(events, surface, { keepTokens: getLive().compactKeepTokens, manual: true })
    if (!plan.ok) return { kind: 'error', text: `kt-rewind compact: ${plan.error.message}（${plan.error.code}）` }
    if (plan.warning) warn(`kt-rewind: ${plan.warning}`)
    const record = manualCompactions.begin(sessionId)
    if (record === null) return { kind: 'error', text: `kt-rewind compact: ${COMPACT_ALREADY_RUNNING_TEXT}` }
    const signal = record.controller.signal
    const cancelled = () => ({ kind: 'error', text: `kt-rewind compact: ${COMPACT_CANCELLED_TEXT}（未修改会话）` })
    try {
      const { runProgressSummary } = await import('./compaction-host.mjs')
      const summary = await runProgressSummary({
        ctx, dataDir: dataDirOf(), sessionId, session, agent, events, plan,
        focus, timeoutMs: 180_000, batchTokens: getLive().compactSummaryBatchTokens,
        modelContextWindow: readContextWindowTokens(ctx, session), warn, signal,
      })
      if (!summary.ok) {
        if (signal.aborted) return cancelled()
        return { kind: 'error', text: `kt-rewind compact: ${summary.error}（未修改会话）` }
      }
      if (signal.aborted) return cancelled()
      const docBody = await buildCompactDocument({ session, progressMarkdown: summary.markdown, focus, agent, manual: true, turnState: plan.turnState })
      if (signal.aborted) return cancelled()
      const replacementText = composeCompactReplacement(docBody, { state: plan.turnState })
      const commitWork = async () => {
        const busyAgain = busyReason(sessionEvents(session))
        if (busyAgain !== null) return { kind: 'error', text: `kt-rewind compact: 会话正忙（${busyAgain}），未执行压缩` }
        const fresh = planCompact(sessionEvents(session), surfaceNodesOf(session), { keepTokens: getLive().compactKeepTokens, manual: true })
        if (!fresh.ok) return { kind: 'error', text: `kt-rewind compact: ${fresh.error.message}（${fresh.error.code}）` }
        if (fresh.startSeq !== plan.startSeq || fresh.endSeq !== plan.endSeq || !sameSeqList(fresh.shadowedSeqs, plan.shadowedSeqs) || fresh.turnState !== plan.turnState) {
          return { kind: 'error', text: 'kt-rewind compact: 生成交接文档期间会话可见区间有变化，未修改会话；请重新执行 /kt-rewind compact' }
        }
        if (signal.aborted) return cancelled()
        // 提交临界区（同步）：置 committing 后才写第一条会话事件；此后取消一律拒绝「已提交，不可取消」，避免半提交。
        if (!manualCompactions.markCommitting(sessionId, record)) return cancelled()
        precompact.noteCompactionStarted(sessionId)
        const replaced = await runManualCompactionWithLifecycle(session, fresh, { replacementText, sourceKind: COMPACT_SOURCE_KIND, archiveKind: 'compact', stats: { mode: 'manual', startedAt: compactStartedAt } }, { provider: summary.provider, model: summary.model })
        if (!replaced.ok) return { kind: 'error', text: `kt-rewind compact: ${replaced.error}` }
        precompact.noteCompactionSucceeded(sessionId)
        try {
          const live = getLive()
          const prune = await pruneOldToolResultsWithDigest({
            session, tokenMeter: compactionOverride.getTokenMeter(), warn,
            keepRecent: live.toolPruneKeepRecent, keepTokens: live.toolPruneKeepTokens,
            minPruneTokens: live.toolPruneMinPruneTokens, modelContextWindow: readContextWindowTokens(ctx, session),
            condenseToolText: async ({ seq, text, signal, timeoutMs }) => (await import('./compaction-host.mjs')).condenseToolOutputForCtx(ctx, { seq, text, sessionId: String(session.id ?? ''), session, agent, signal, timeoutMs: timeoutMs ?? 30_000, modelContextWindow: readContextWindowTokens(ctx, session) }),
            totalTimeoutMs: 30_000,
            maxCandidates: 8,
          })
          if (prune.pruned > 0) warn(`kt-rewind: cleared ${prune.pruned} old tool outputs (${prune.charsRemoved} chars) after manual compact`)
        } catch (error) {
          warn(`kt-rewind: manual compact tool prune failed: ${messageOf(error)}`)
        }
        const docLength = Array.from(replacementText).length
        const keptNote = fresh.keptTurns === 0 ? '未保留尾部原文' : `含最近 ${fresh.keptTurns} 轮用户对话`
        return {
          kind: 'success',
          text: `kt-rewind compact: 已压缩 ${replaced.affected} 个节点（seq ${replaced.startSeq}..${replaced.endSeq}），保留尾部约 ${fresh.keptTokens ?? getLive().compactKeepTokens} token 原文（${keptNote}）；交接文档 ${docLength} 字已写入上下文。可用 /kt-rewind undo 撤销；文档中的〔seq:N〕可用 kt_recall 或 /kt-rewind recall <seq|关键词> 取回原始证据。${fresh.warning ? `${fresh.warning}。` : ''}${replaced.warning}`,
        }
      }
      return await schedule(async () => {
        if (agent && typeof agent.runMaintenance === 'function') {
          try { return await agent.runMaintenance(commitWork) } catch (error) {
            if (/already has active work/.test(messageOf(error))) return { kind: 'error', text: 'kt-rewind compact: 会话正忙，未执行压缩' }
            return { kind: 'error', text: `kt-rewind compact: 维护锁内压缩未执行（未修改会话）：${messageOf(error)}` }
          }
        }
        return commitWork()
      })
    } finally {
      manualCompactions.finish(sessionId, record)
    }
  }

  /**
   * /kt-rewind recall <seq|关键词>：人工查看被隐藏/归档的原始证据。
   * @param {any} session - 会话。
   * @param {{seq?: number, query?: string}} args - 查询。
   * @returns {{kind: string, text: string}} 命令结果。
   */
  function handleRecall(session, args) {
    const result = searchEvidence(sessionEvents(session), { ...args, surfaceSeqs: surfaceNodesOf(session) })
    if (!result.ok) return { kind: 'error', text: `kt-rewind recall: ${result.error}` }
    return { kind: 'success', text: `kt-rewind recall: ${renderRecallHits(result)}` }
  }

  /**
   * /kt-rewind 命令处理器。
   * @param {import('@deepseek-ai/dsh-commands').CommandInvocation} invocation - 命令调用。
   * @returns {Promise<{kind: 'success' | 'error', text: string}>} 命令结果。
   */
  async function handleCommand(invocation) {
    const agent = invocation?.agent
    const session = agent?.session
    if (session === undefined || session === null) {
      return { kind: 'error', text: 'kt-rewind: 当前没有活动会话' }
    }
    const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
    const tokens = raw === '' ? [] : raw.split(/\s+/u).filter(Boolean)
    try {
      if (tokens.length === 0 || tokens[0] === 'list') return await handleList(session)
      if (tokens[0] === 'undo') return await handleUndo(session)
      if (tokens[0] === 'selfcheck') return await handleSelfcheck(session, agent)
      if (tokens[0] === 'archive') return await handleArchive(session, tokens)
      if (tokens[0] === 'tidy') return await tidyHost.handleCommand(session, agent, tokens.slice(1), invocation.signal ?? new AbortController().signal)
      if (tokens[0] === 'handoff') return await handleHandoff(session, tokens.slice(1).join(' '))
      if (tokens[0] === 'compact') {
        const parsed = parseCompactArgs(raw.slice('compact'.length))
        if (!parsed.ok) return { kind: 'error', text: `kt-rewind compact: ${parsed.error}` }
        if (parsed.kind === 'cancel') return handleCompactCancel(session)
        return await handleCompact(session, agent, parsed.focus, { followUp: parsed.followUp })
      }
      if (tokens[0] === 'recall') {
        const rest = tokens.slice(1)
        if (rest.length === 0) return { kind: 'error', text: 'kt-rewind recall: 用法：/kt-rewind recall <seq|关键词>' }
        if (/^\d+$/u.test(rest[0])) {
          const offsetToken = rest.slice(1).find(token => token.startsWith('offset='))
          const offset = offsetToken !== undefined && /^\d+$/u.test(offsetToken.slice(7)) ? Number(offsetToken.slice(7)) : undefined
          return handleRecall(session, { seq: Number(rest[0]), ...(offset !== undefined ? { offset } : {}) })
        }
        return handleRecall(session, { query: rest.join(' ') })
      }
      if (tokens.length === 1 && /^\d+$/u.test(tokens[0])) {
        const short = Number(tokens[0])
        if (!isShortNumber(short)) return { kind: 'error', text: 'kt-rewind: 短号必须是正整数' }
        return await handleRewind(session, agent, short, invocation.signal ?? new AbortController().signal)
      }
      return { kind: 'error', text: `kt-rewind: 用法：/kt-rewind [list | <short> | undo | archive clear [--all] | archive list | tidy … | handoff [下一段重点] | ${COMPACT_HINT} | recall <seq|关键词> | selfcheck]` }
    } catch (error) {
      return { kind: 'error', text: `kt-rewind: 命令失败：${messageOf(error)}` }
    }
  }
  return { handleRewind, handleUndo, handleArchive, handleSelfcheck, handleHandoff, renderRecallHits, handleCompact, runManualCompact, handleCompactCancel, cancelManualCompaction, handleRecall, handleCommand }
}
