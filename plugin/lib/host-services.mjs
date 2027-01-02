// host-services.mjs — 从 index.mjs apply 闭包机械下沉的宿主模块（行为不变）。
import { createContextGuard } from './context-guard.mjs'
import { createHandoffHost } from './handoff-host.mjs'
import { createSquadMode } from './squad-mode.mjs'
import { createSquadBoardHost } from './squad-board-host.mjs'
import { createSquadMonitor } from './squad-monitor.mjs'
import { deliverUserDirectMessage } from './squad-direct.mjs'
import { createSubagentModelSync } from './subagent-model-sync.mjs'
import { createTidyHost } from './tidy-host.mjs'
import { createToolStatusController } from './tool-status.mjs'
import { installDirectorRecovery } from './director-recovery.mjs'
import { installSquadWorktrees } from './squad-worktree.mjs'
import { messageOf } from './errors.mjs'
import { currentPresetOfSession } from './session-preset.mjs'

export function createHostServices(deps) {
  const { ctx, dataDirOf, getLive, getPrecompact, logger, warn } = deps
  const handoffHost = createHandoffHost({ ctx, getLive, warn, dataDirOf, getPrecompact })
  try { ctx.effect(() => () => handoffHost.dispose?.(), 'kt-rewind.handoff-draft.dispose') } catch { /* noop */ }
  const tidyHost = createTidyHost({ ctx, getLive, warn, dataDirOf })
  // 上下文守护（Context Guard）：重型全局 MCP 按需挂载/卸载（非遮罩）；独立落盘 context-guard.json，不走 volatile Config。
  // createContextGuard 内部通过 ctx.effect 注册 dispose，插件 fiber 卸载时会自动 dispose 所有按需句柄并关闭 watcher/timer。
  let contextGuard = null
  try {
    contextGuard = createContextGuard({ ctx, dataDir: dataDirOf(), logger, warn })
    ctx.effect(() => () => contextGuard?.dispose(), 'kt-rewind.context-guard.plugin-dispose')
  } catch (error) {
    warn(`context-guard init failed: ${messageOf(error)}`)
  }
  // 小队模式（Squad Mode）：由本插件向 agentPresets 注入 squad 预设与执行门禁，卸载/关闭时自动注销。
  // 失败隔离：注入异常仅告警，不影响回退、交接与整理主功能。
  let squadMode = null
  try {
    squadMode = createSquadMode({ ctx, getLive, warn, dataDirOf })
    ctx.effect(() => () => squadMode?.dispose(), 'kt-rewind.squad-mode.dispose')
  } catch (error) {
    warn(`squad-mode init failed: ${messageOf(error)}`)
  }
  // 小队 Live board（#7）：采集成员/任务板/台账快照为 ignorable 记录，projection.squad 折叠可重启恢复。
  let squadBoardHost = null
  let squadMonitor = null
  try {
    squadBoardHost = createSquadBoardHost({
      ctx,
      dataDirOf,
      warn,
      getMonitorStates: () => {
        try { return squadMonitor?.getMemberStates?.() ?? {} } catch { return {} }
      },
    })
    ctx.effect(() => () => squadBoardHost?.dispose(), 'kt-rewind.squad-board.dispose')
  } catch (error) {
    warn(`squad-board init failed: ${messageOf(error)}`)
  }
  // 小队写任务 Worktree 隔离（issue #9）：派单建 worktree、派单 cwd 门禁、diffstat/merge/返工/丢弃工具。
  let squadWorktrees = null
  try {
    squadWorktrees = installSquadWorktrees({ ctx, getLive, warn, dataDirOf })
    ctx.effect(() => () => squadWorktrees?.dispose(), 'kt-rewind.squad-worktree.dispose')
  } catch (error) {
    warn(`squad-worktree init failed: ${messageOf(error)}`)
  }
  // 小队 Monitor：周期扫描任务板与会话活动，标记 stalled / 配额 paused 并通知队长。
  // 失败隔离：初始化异常仅告警，不影响回退、交接与整理主功能。
  try {
    squadMonitor = createSquadMonitor({ ctx, getLive, warn, dataDirOf })
    squadMonitor.start()
    ctx.effect(() => () => squadMonitor.dispose(), 'kt-rewind.squad-monitor.dispose')
  } catch (error) {
    warn(`squad-monitor init failed: ${messageOf(error)}`)
  }
  // 导演模式现场恢复（director-v2）：回退/压缩后从项目磁盘重建现场卡；
  // 只对当前活跃的导演项目生效，未绑定项目的会话完全不注入。
  // 与其它 host 一致：返回的 dispose 交给 ctx.effect，disable/卸载时释放
  // systemPrompt 段与 ctx.on 监听，避免热重载后旧段残留、同 name 双注册。
  try {
    const directorRecovery = installDirectorRecovery({ ctx, getLive, dataDirOf, warn })
    ctx.effect(() => () => directorRecovery.dispose(), 'kt-rewind.director-recovery.dispose')
  } catch (error) {
    warn(`director recovery init failed: ${messageOf(error)}`)
  }
  // 子 agent 模型白名单实时同步：跟随 DSH 模型目录写回 Host 平面 volatile allowedModels。
  // 失败隔离：服务缺失/目录异常仅告警，不影响回退、交接与整理主功能。
  try {
    const subagentModelSync = createSubagentModelSync({
      ctx,
      getMode: () => getLive().subagentModelSync,
      warn,
    })
    ctx.effect(() => () => subagentModelSync.dispose(), 'kt-rewind.subagent-model-sync.dispose')
  } catch (error) {
    warn(`subagent-model-sync init failed: ${messageOf(error)}`)
  }
  const toolStatus = createToolStatusController({ ctx, getContextGuard: () => contextGuard })
  ctx.effect(() => () => toolStatus.dispose(), 'kt-rewind.tool-status.dispose')
  /**
   * @param {{sessionId?: unknown}} [op] - contextGuardGet 入参。
   * @returns {{ok: true, json: string} | {ok: false, error: string}}
   */
  const contextGuardGet = (op = {}) => {
    try {
      if (!contextGuard) return { ok: false, error: '上下文守护未初始化' }
      const sessionId = typeof op?.sessionId === 'string' && op.sessionId !== '' ? op.sessionId : undefined
      return { ok: true, json: JSON.stringify(contextGuard.getSnapshot(sessionId)) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
  /**
   * @param {Record<string, any>} op - contextGuardAction 入参。
   * @returns {Promise<{ok: true, json: string} | {ok: false, error: string}>}
   */
  const contextGuardAction = async (op) => {
    try {
      if (!contextGuard) return { ok: false, error: '上下文守护未初始化' }
      const data = await contextGuard.applyAction(op)
      return { ok: true, json: JSON.stringify(data) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
  /** 按 session id 查 live agent（含 session），全部防御式。 */
  function findLiveAgent(id) {
    if (typeof id !== 'string' || id === '') return undefined
    try {
      const direct = ctx?.get?.('agents')?.get?.(id)
      if (direct?.session) return direct
    } catch { /* fall through */ }
    try {
      const session = ctx?.get?.('sessions')?.get?.(id)
      if (session) return { id, session }
    } catch { /* fall through */ }
    try {
      const list = ctx?.get?.('agents')?.list?.()
      if (Array.isArray(list)) {
        return list.find(item => String(item?.id ?? '') === id || String(item?.session?.header?.id ?? '') === id)
      }
    } catch { /* ignore */ }
    return undefined
  }
  /**
   * 用户直连小队成员（#10）：只允许从 squad 根会话发给自己的直接子成员；投递成功且留痕后刷新 board。
   * @param {Record<string, any>} op - squadDirectSend 入参。
   * @returns {Promise<{ok: true, json: string} | {ok: false, error: string}>}
   */
  const squadDirectSend = async (op = {}) => {
    try {
      const rootSessionId = typeof op?.rootSessionId === 'string' ? op.rootSessionId.trim() : ''
      const targetAgentId = typeof op?.targetAgentId === 'string' ? op.targetAgentId.trim() : ''
      if (rootSessionId === '') return { ok: false, error: '缺少小队会话标识' }
      const rootAgent = findLiveAgent(rootSessionId)
      const rootHeader = rootAgent?.session?.header
      if (!rootAgent || !rootHeader) return { ok: false, error: '找不到小队队长会话' }
      if (currentPresetOfSession(rootAgent.session) !== 'squad' || rootHeader.parentSession) {
        return { ok: false, error: '只有小队根会话可以向成员发送直连消息' }
      }
      if (targetAgentId === '') return { ok: false, error: '缺少成员目标' }
      if (targetAgentId === rootSessionId) return { ok: false, error: '不能向队长自身发送直连消息' }
      const target = findLiveAgent(targetAgentId)
      if (!target?.session?.header) return { ok: false, error: '找不到目标成员，或该成员不属于当前小队' }
      const parentId = String(target.session.header.parentSession ?? target.session.header.parentId ?? '')
      if (parentId !== rootSessionId) return { ok: false, error: '目标成员不属于当前小队' }
      const result = await deliverUserDirectMessage({
        ctx,
        rootAgent,
        targetAgentId,
        text: op?.text,
        ...(typeof op?.source === 'string' && op.source ? { source: op.source } : {}),
        ...(typeof dataDirOf === 'function' ? { dataDir: dataDirOf() } : {}),
        ...(typeof op?.requestId === 'string' && op.requestId !== '' ? { requestId: op.requestId } : {}),
        ...(typeof op?.now === 'number' && Number.isFinite(op.now) ? { now: op.now } : {}),
      })
      if (!result.ok) return { ok: false, error: result.error || '发送失败' }
      let refreshed = false
      if (result.trace?.recorded) {
        try {
          refreshed = Boolean(squadBoardHost?.refreshRoot?.(rootSessionId))
        } catch (error) {
          warn(`squad direct board refresh failed: ${messageOf(error)}`)
        }
      }
      return { ok: true, json: JSON.stringify({ ...result, refreshed }) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
  return { handoffHost, tidyHost, contextGuardGet, contextGuardAction, toolStatus, squadBoardHost, squadMonitor, squadDirectSend }
}
