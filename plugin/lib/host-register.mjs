// host-register.mjs — 从 index.mjs apply 闭包机械下沉的宿主模块（行为不变）。
import { sessionEvents, surfaceNodesOf } from './host-core.mjs'
import { COMMAND_NAME, HANDOFF_COMMAND_NAME, HANDOFF_TOOL_NAME, RECALL_TOOL_NAME, RETRY_MARKER_TEXT } from './constants.mjs'
import { COMPACT_HINT } from './compact-flow.mjs'
import { KtRewindRemoteService } from './remote.mjs'
import { SessionId } from '@deepseek-ai/dsh-session'
import { busyReason } from './gate.mjs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { messageOf } from './errors.mjs'
import { mountScopedPlugin } from './context-guard.mjs'
import { planRetryTurn } from './truncation-plan.mjs'
import { randomUUID } from 'node:crypto'
import { searchEvidence } from './compaction.mjs'

export async function registerHostSurface(deps) {
  const { appendHideRangeRecord, archiveAndReplace, cancelManualCompaction, compactionSettingsInfo, contextGuardAction, contextGuardGet, contextPanelInfo, contextUsageInfo, ctx, drain, handleCommand, handleHandoff, handoffHost, performTruncation, performUndo, recordsFor, renderRecallHits, schedule, setCompactionSettings, setPreserveDocument, squadBoardHost, squadDirectSend, tidyHost, toolStatus, warn } = deps
  ctx.commands.register({
    name: COMMAND_NAME,
    description: '对话上下文工具：原地回退、撤销回退、归档、压缩交接文档、证据检索、整理老对话、交接为新对话与兼容自检。',
    input: { hint: `[list | <short> | undo | archive clear [--all] | archive list | tidy … | handoff [下一段重点] | ${COMPACT_HINT} | recall <seq|关键词> | selfcheck]` },
    handler: handleCommand,
  })

  // --- /kt-handoff 命令：把当前会话交接为同 workspace 的新对话（摘要失败降级节选）。 ---
  ctx.commands.register({
    name: HANDOFF_COMMAND_NAME,
    description: '把当前对话交接为一个新对话：生成交接摘要并新建会话、自动发送首条交接消息（界面自动跳转）。',
    input: { hint: '[下一段重点]' },
    handler: async (invocation) => handleHandoff(invocation?.agent?.session, typeof invocation.rawInput === 'string' ? invocation.rawInput : ''),
  })

  // --- kt_handoff 工具：LLM 自带交接正文直接开新对话（tools 服务可选；缺失时不注册）。 ---
  ctx.inject(['tools'], (scope) => {
    try {
      scope.tools.register(defineTool({
        name: HANDOFF_TOOL_NAME,
        host: 'independent',
        description: 'Create a new conversation in the same workspace and hand off work to it. Write the handoff document yourself (goal, current state, decisions, key file paths, next steps, suggested skills; redact secrets) and pass it as handoff; optionally pass task for what the new conversation should do next. The new conversation receives handoff + task as its first user message, is auto-sent, and the UI switches to it. Use when context is getting long or work should continue in a fresh conversation.',
        parameters: {
          handoff: { type: 'string', description: 'Handoff document body written by you (follow the /handoff format). May be omitted when task is provided.' },
          task: { type: 'string', description: 'Optional next-step task or focus for the new conversation.' },
          title: { type: 'string', description: 'Optional title for the new conversation (default: 交接 · <current title>).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              session_id: { type: 'string', required: true },
              title: { type: 'string' },
              started: { type: 'boolean' },
              warning: { type: 'string' },
            },
          },
          render: (_args, value) => [{
            type: 'text',
            text: `已创建交接对话：「${value.title || '(未命名)'}」 session_id=${value.session_id}；首条交接消息已发送${value.warning ? `；注意：${value.warning}` : ''}`,
          }],
        },
        presentCall: (args) => ({
          card: 'generic',
          kind: 'other',
          title: '交接为新对话',
          rawInput: typeof args?.title === 'string' && args.title !== '' ? args.title : 'kt_handoff',
          content: [{
            type: 'text',
            text: String(args?.task ?? args?.handoff ?? ''),
          }],
        }),
        async execute(args, exec) {
          const result = await handoffHost.toolHandoff(args, exec)
          if (!result.ok) throw new Error(result.error ?? 'kt_handoff failed')
          return {
            session_id: result.session_id,
            title: result.title ?? '',
            started: result.started === true,
            ...(typeof result.warning === 'string' && result.warning !== '' ? { warning: result.warning } : {}),
          }
        },
      }))
    } catch (error) {
      warn(`kt_handoff tool registration failed: ${messageOf(error)}`)
    }
    try {
      scope.tools.register(defineTool({
        name: RECALL_TOOL_NAME,
        host: 'independent',
        description: 'Read-only evidence retrieval for this conversation or the original conversation named by a handoff source session id. Search original user/assistant messages, tool calls and tool results by exact event seq or keyword terms, including messages hidden by /kt-rewind compact or rewind (they stay in the append-only log). After context compaction or handoff, use this when the document cites 〔seq:N〕 or when you need to verify an exact file path, command, error, number, identifier or user constraint; pass session_id from the handoff header to search the original conversation. Results are redacted and truncated; at least one of seq or query is required.',
        parameters: {
          session_id: { type: 'string', description: 'Optional source conversation id, e.g. the "来源会话 ID" printed in a handoff document. Omit to search the current conversation.' },
          seq: { type: 'integer', description: 'Exact original event seq, e.g. the N from 〔seq:N〕 in a compaction handoff document.' },
          query: { type: 'string', description: 'Keyword text to search; whitespace-separated terms must all match (case-insensitive).' },
          limit: { type: 'integer', description: 'Max hits for query (1-8, default 3).' },
          offset: { type: 'integer', description: 'Character offset for paging through one seq hit (>=0, default 0).' },
          maxChars: { type: 'integer', description: 'Max characters to return per hit (100-8000, default 1400).' },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              total: { type: 'number', required: true },
              text: { type: 'string', required: true },
            },
          },
          render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        presentCall: (args) => ({
          card: 'generic',
          kind: 'other',
          title: '取回原始证据',
          rawInput: Number.isInteger(args?.seq) ? `seq ${args.seq}` : String(args?.query ?? ''),
          content: [],
        }),
        async execute(args, exec) {
          const session = exec?.agent?.session
          if (session === undefined || session === null) throw new Error('kt_recall 需要一个活动会话')
          const requestedId = typeof args?.session_id === 'string' ? args.session_id.trim() : ''
          const currentId = String(session.id ?? exec?.agent?.id ?? '')
          let events
          let surfaceSeqs
          let scopePrefix = ''
          if (requestedId !== '' && requestedId !== currentId) {
            let source
            try {
              source = await handoffHost.resolveSource(requestedId)
            } catch (error) {
              throw new Error(`无法读取原会话 ${requestedId}：${messageOf(error)}`)
            }
            events = source.events
            scopePrefix = `原会话 ${requestedId}：\n`
          } else {
            events = sessionEvents(session)
            surfaceSeqs = surfaceNodesOf(session)
          }
          const query = {}
          if (surfaceSeqs !== undefined) query.surfaceSeqs = surfaceSeqs
          if (Number.isInteger(args?.seq)) query.seq = args.seq
          if (typeof args?.query === 'string' && args.query.trim() !== '') query.query = args.query
          if (Number.isInteger(args?.limit)) query.limit = args.limit
          if (Number.isInteger(args?.offset) && args.offset >= 0) query.offset = args.offset
          if (Number.isInteger(args?.maxChars)) query.maxChars = Math.min(8000, Math.max(100, args.maxChars))
          const result = searchEvidence(events, query)
          if (!result.ok) throw new Error(result.error)
          return { total: result.total, text: `${scopePrefix}${renderRecallHits(result)}` }
        },
      }))
    } catch (error) {
      warn(`kt_recall tool registration failed: ${messageOf(error)}`)
    }
  })

  // --- ktRewind Typert Remote 服务（client 消息级动作调用；内层返回 {ok, affected?, text?} | {ok:false, error}）。
  const resolveSession = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    try {
      return ctx.sessions.get(SessionId(sessionId))
    } catch {
      return undefined
    }
  }
  const withRemoteSession = async (sessionId, fn) => {
    const session = resolveSession(sessionId)
    if (session === undefined) return { ok: false, error: `找不到会话 ${String(sessionId)}` }
    try {
      return await fn(session)
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
  const remoteDeps = {
    async listCheckpoints(sessionId) {
      const session = resolveSession(sessionId)
      if (session === undefined) return { ok: false, error: `找不到会话 ${String(sessionId)}`, rows: [] }
      try {
        await drain()
        const rows = await recordsFor(session)
        return {
          ok: true,
          rows: rows.map(row => ({ short: row.short, seq: row.seq, time: row.time, preview: row.preview })),
        }
      } catch (error) {
        return { ok: false, error: messageOf(error), rows: [] }
      }
    },
    async rewindTo(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performTruncation(session, undefined, { targetSeq: seq, kind: 'rewind-to', requireConfirm: false })
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected, text: `已回退到此消息（保留该消息，移除其后 ${result.affected} 条）` }
      })
    },
    async retryTurn(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const controller = ctx.get('sessionController')
        if (!controller || typeof controller.prompt !== 'function') {
          return { ok: false, error: 'sessionController 服务不可用，无法重新提问（未做任何改动）' }
        }
        const busyBefore = busyReason(sessionEvents(session))
        if (busyBefore !== null) return { ok: false, error: `会话正忙（${busyBefore}），请等待当前生成/工具调用结束后再重试` }
        if (!Number.isInteger(seq)) return { ok: false, error: `目标 seq 必须是整数（收到 ${String(seq)}）` }
        const targetEvent = sessionEvents(session).find(e => e.seq === seq)
        if (!targetEvent || targetEvent.type !== 'user/message' || targetEvent.data?.source?.kind !== 'user') {
          return { ok: false, error: '只能对当前可见的真实用户消息执行重试本轮回答' }
        }
        const rawBlocks = Array.isArray(targetEvent.data?.content) ? targetEvent.data.content : []
        const promptContent = [
          ...rawBlocks.filter(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '').map(b => ({ type: 'text', text: b.text })),
          ...rawBlocks.filter(b => b?.type === 'image' && b.attachment).map(b => ({ type: 'image', attachment: b.attachment })),
        ]
        if (promptContent.length === 0) return { ok: false, error: '这条用户消息没有可重发的文本或图片内容（未做任何改动）' }

        let checkpointShort
        try {
          const rows = await recordsFor(session)
          checkpointShort = rows.find(row => row.seq === seq)?.short ?? [...rows].reverse().find(row => row.seq < seq)?.short
        } catch { checkpointShort = undefined }

        const prep = await schedule(async () => {
          const busyAgain = busyReason(sessionEvents(session))
          if (busyAgain !== null) return { ok: false, error: `会话正忙（${busyAgain}），未执行重试` }
          const fresh = planRetryTurn(sessionEvents(session), surfaceNodesOf(session), seq)
          if (!fresh.ok) return { ok: false, error: `${fresh.error.message}（${fresh.error.code}）` }
          const replaced = await archiveAndReplace(session, fresh, { checkpointShort, replacementText: RETRY_MARKER_TEXT })
          if (!replaced.ok) return replaced
          appendHideRangeRecord(session, fresh, replaced.markerSeq, 'retry')
          return replaced
        })
        if (!prep.ok) return { ok: false, error: prep.error }

        try {
          await controller.prompt({
            requestId: randomUUID(),
            sessionId: String(session.id),
            mode: 'queue',
            content: promptContent,
          }, new AbortController().signal)
        } catch (error) {
          return { ok: false, error: `旧回答已移除并归档，但重新提问失败：${messageOf(error)}。可用 /kt-rewind undo 撤销恢复。` }
        }
        return { ok: true, affected: prep.affected, text: `已重试本轮回答（已移除旧回复与过程，共 ${prep.affected} 个上下文节点）` }
      })
    },
    async deleteMessage(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performTruncation(session, undefined, { targetSeq: seq, kind: 'delete', requireConfirm: false })
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected, text: `已删除该消息（影响 ${result.affected} 条）` }
      })
    },
    async withdrawMessage(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performTruncation(session, undefined, { targetSeq: seq, kind: 'withdraw', requireConfirm: false })
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected, text: typeof result.text === 'string' ? result.text : '' }
      })
    },
    async deleteTurn(sessionId, seq) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performTruncation(session, undefined, { targetSeq: seq, kind: 'delete-turn', requireConfirm: false })
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected }
      })
    },
    async undo(sessionId) {
      return withRemoteSession(sessionId, async (session) => {
        const result = await performUndo(session)
        if (!result.ok) return { ok: false, error: result.error }
        return { ok: true, affected: result.affected, text: result.text }
      })
    },
    async handoffSession(sessionId, focus) {
      return handoffHost.handoffFromSource({ sessionId, focus, notifySource: false })
    },
    async handoffOptions(sessionId) {
      return handoffHost.handoffOptions(sessionId)
    },
    async handoffSessionWithOptions(sessionId, focus, optionsJson) {
      let options
      try {
        const parsed = JSON.parse(String(optionsJson ?? ''))
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: '交接选项必须是 JSON 对象' }
        options = parsed
      } catch {
        return { ok: false, error: '交接选项格式错误（需要 JSON 对象）' }
      }
      return handoffHost.handoffFromSource({ sessionId, focus, options, notifySource: false })
    },
    async tidyGet() {
      return tidyHost.snapshot()
    },
    async tidySavePolicy(policyJson) {
      return tidyHost.savePolicy(policyJson)
    },
    async compactCancel(sessionId) {
      return withRemoteSession(sessionId, async (session) => {
        const result = cancelManualCompaction(session)
        return result.ok ? { ok: true, text: result.message } : { ok: false, error: result.message }
      })
    },
    async tidyCall(opJson) {
      try {
        const op = JSON.parse(String(opJson ?? ''))
        if (op !== null && typeof op === 'object') {
          if (op.op === 'compactSettingsGet') return await compactionSettingsInfo(typeof op.sessionId === 'string' ? op.sessionId : undefined)
          if (op.op === 'contextUsageGet') return await contextUsageInfo(typeof op.sessionId === 'string' ? op.sessionId : undefined)
          if (op.op === 'contextPanelGet') return await contextPanelInfo(typeof op.sessionId === 'string' ? op.sessionId : undefined)
          if (op.op === 'contextGuardGet') return contextGuardGet(op)
          if (op.op === 'contextGuardAction') return await contextGuardAction(op)
          if (op.op === 'squadDirectSend') {
            if (typeof squadDirectSend !== 'function') return { ok: false, error: '小队直连服务不可用' }
            return await squadDirectSend(op)
          }
          if (op.op === 'squadBoardGet') {
            if (!squadBoardHost || typeof squadBoardHost.getLiveSnapshot !== 'function') return { ok: false, error: '小队 Live board 服务不可用' }
            try {
              const snapshot = squadBoardHost.getLiveSnapshot(typeof op.sessionId === 'string' ? op.sessionId : undefined)
              // #54：附上可切换的小队根列表（旧 snapshot 字段保持不变）；显式命中的旧只读根也纳入列表。
              const rootId = snapshot && typeof snapshot.rootSessionId === 'string' ? snapshot.rootSessionId : ''
              const roots = typeof squadBoardHost.listRoots === 'function'
                ? squadBoardHost.listRoots(rootId === '' ? [] : [rootId])
                : undefined
              return { ok: true, json: JSON.stringify({ snapshot: snapshot ?? null, roots }) }
            } catch (error) {
              return { ok: false, error: messageOf(error) }
            }
          }
          if (op.op === 'toolStatusGet') return { ok: true, json: JSON.stringify(toolStatus.getOverview(typeof op.sessionId === 'string' ? op.sessionId : '')) }
          if (op.op === 'toolStatusSetServer') {
            const out = await toolStatus.setServerEnabled(typeof op.sessionId === 'string' ? op.sessionId : '', typeof op.server === 'string' ? op.server : '', op.enabled === true)
            return out.ok ? { ok: true, json: JSON.stringify(out.data) } : { ok: false, error: out.error || '工具状态操作失败' }
          }
          if (op.op === 'toolStatusSetTool') {
            const out = await toolStatus.setToolEnabled(typeof op.sessionId === 'string' ? op.sessionId : '', typeof op.tool === 'string' ? op.tool : '', op.enabled === true)
            return out.ok ? { ok: true, json: JSON.stringify(out.data) } : { ok: false, error: out.error || '工具开关操作失败' }
          }
          if (op.op === 'compactSettingsSet') return await setCompactionSettings(op)
          if (op.op === 'preserveDocSet') return await setPreserveDocument(op)
          if (op.op === 'handoffDraftStatus') {
            return { ok: true, json: JSON.stringify(handoffHost.handoffDraftStatus(typeof op.sessionId === 'string' ? op.sessionId : '')) }
          }
          if (op.op === 'compactCancel') {
            const session = resolveSession(typeof op.sessionId === 'string' ? op.sessionId : '')
            if (session === undefined) return { ok: false, error: `找不到会话 ${String(op.sessionId)}` }
            const result = cancelManualCompaction(session)
            return result.ok ? { ok: true, json: JSON.stringify(result) } : { ok: false, error: result.message }
          }
        }
      } catch {
        // 非 JSON / 其他 op 交给 tidyHost 处理并返回其错误
      }
      return tidyHost.callOp(opJson, 'ui')
    },
  }
  await mountScopedPlugin(ctx, KtRewindRemoteService, remoteDeps)

  // 可选自动整理：启动 5 秒后一次 + 按 checkIntervalMinutes 定时（timer unref，不阻塞退出）。
  try {
    tidyHost.startAutoCheck()
  } catch (error) {
    warn(`auto tidy scheduler failed: ${messageOf(error)}`)
  }
}
