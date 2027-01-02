// lib/squad-mode.mjs — 小队模式（Squad Mode）注入与 Host 层约束控制器。
//
// 职责：
// 1. 预设注册：通过 ctx.inject(['agentPresets']) 调官方 agentPresets.register 注入 squad 预设，
//    卸载/关闭 squadModeEnabled（支持 settings/document-updated 热改）时注销；
//    注册前按名册可用预设裁剪子代理 allowedAgentPresets，注册后延迟做 broken 诊断（防「假注册成功」）。
// 2. Host 层叶子约束与人设兜底（必须挂在 Host 层，不能挂在 squad preset 插件里）：
//    tools/pre-execute 用 scopeTarget(this.tools, exec.agent) 按作用域祖先链过滤监听器；
//    指定 agentPreset: engineer 的子代理挂在 engineer 作用域下，收不到 squad 预设插件里的监听，
//    而 Host 层监听器无 scope 标签（scopeOf(ctx) === undefined），会收到全部 agent 调用。
//    因此在这里拦截「小队家族子代理再派 subagent」并兜底替换意外继承 squad persona 的子代理。

import os from 'node:os'
import path from 'node:path'
import { SETTINGS_NS } from './constants.mjs'
import {
  EXECUTOR_PERSONA,
  SQUAD_DEFAULT_SUBAGENT_PRESET,
  SQUAD_PRESET_ID,
  SQUAD_WRITER_PRESET,
  VERIFIER_PRESET_ID,
  buildEngineerPresetDefinition,
  buildSquadPresetDefinition,
  buildWriterPresetDefinition,
} from './squad-preset.mjs'
import { buildVerifierPresetDefinition, verifierContractText } from './squad-verifier.mjs'
import { buildSquadModelScenariosText, checkSquadSubagentModelArgs, readAllowedModelRoutes } from './squad-models.mjs'
import {
  ensureSquadStateDir,
  squadLedgerCliPath,
  squadStateDir,
} from './squad-state.mjs'
import { pruneSquadWorktrees } from './squad-worktree.mjs'
import { ackSteer } from './squad-steer-ledger.mjs'
import { currentPresetOfSession } from './session-preset.mjs'

const LEAF_TOOLS = new Set(['subagent', 'subagent_fork'])
const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'
const SQUAD_MEMBER_SECTION = 'squad:member'
const SQUAD_CONTEXT_SECTION = 'squad:context'
const VERIFIER_CONTRACT_SECTION = 'squad:verifier'
const TEAM_WARNING_SECTION = 'squad:team-warning'
const DEFAULT_VERIFY_DELAY_MS = 1500

const TEAM_TOOL_NAMES = Object.freeze(['team_task_list', 'team_task_get', 'team_task_create', 'team_task_update'])
const TEAM_DISPATCH_TOOLS = new Set(['subagent', 'subagent_fork'])
const HELPER_PRESET_IDS = Object.freeze([SQUAD_DEFAULT_SUBAGENT_PRESET, SQUAD_WRITER_PRESET, VERIFIER_PRESET_ID])

function leadContextText(stateDir, cliPath, modelScenariosText) {
  return [
    '## 小队运行环境（插件注入）',
    `- 状态目录：${stateDir}`,
    `- 共享验证台账：${squadLedgerPathFromDir(stateDir)}（你只读；子代理用 CLI 读写）`,
    `- 台账 CLI：${cliPath}`,
    '- Worktree 隔离：写任务（write_scopes 非空）在 team_task_create 时自动建独立 worktree，返回结果里附 worktree 路径与分支；只要小队存在活跃写任务 worktree，所有派生工具（subagent / subagent_fork / subagent_codex / subagent_claude_code）都必须显式传 `cwd` 指向某个活跃 worktree（或其子目录），否则插件拒绝派单（主工作区不被成员改动污染；不再按提示词是否提到任务号判断，只读任务不建 worktree）。无活跃写任务时按普通规则放行；只读任务（write_scopes 为空）不建 worktree，共享工作区只读。',
    '- 写任务完成流程：成员回报后调用 `squad_worktree` 工具（action="diffstat"）看相对派单 base 的完整 diffstat → action="merge" 合并，或 action="rework" 退回同一 worktree/成员会话返工，或 action="discard" 丢弃。合并冲突时主工作区保留冲突现场（MERGE_HEAD），worktree 与分支保留：可让人在 main 解决并 git add 后再 action="merge" 继续，或 action="abort" 中止合并（保留成员改动），或 rework / discard。合并或丢弃后插件自动清理 worktree 与分支。',
    '- 非 git 工作区：team_task_create 返回里会明示降级为 write_scopes 软约束（没有隔离 worktree），派单时按互不重叠的写范围分工。',
    ...(typeof modelScenariosText === 'string' && modelScenariosText ? ['', modelScenariosText] : []),
  ].join('\n')
}

/** 读取活配置里的模型场景表并附带 Host 白名单渲染成队长提示段；失败时返回空串。 */
function modelScenariosPromptFor(ctx, getLive) {
  try {
    const raw = typeof getLive === 'function' ? getLive()?.squadModelScenarios : undefined
    return buildSquadModelScenariosText(raw, { allowedRoutes: readAllowedModelRoutes(ctx) })
  } catch {
    return ''
  }
}

function squadLedgerPathFromDir(stateDir) {
  return path.join(stateDir, 'ledger.jsonl')
}

export function memberContractText(stateDir, cliPath) {
  const ledger = squadLedgerPathFromDir(stateDir)
  return [
    '## 小队共享协作契约（你是小队成员，不是队长）',
    '- 开工前先 `team_task_list` / `team_task_get` 读任务（task id 在给你的派单消息里），用 `team_task_update` action="claim"（带 expected_revision）认领自己的任务；只做自己认领的任务，禁止再派子代理。',
    '- 任务描述的「目标 / 验收标准 / write_scopes / blocked_by」是唯一契约；只在 write_scopes 范围内改动，越界先消息队长。',
    '- 板上其他任务与证据都可读；接口/事实问题可直接 `send_message` 给 `list_agents` 里的同伴。发现拆分遗漏可在板上 `team_task_create` 建跟进任务（带 blocked_by）并消息队长，派单权在队长。',
    '- 共享事实、进度、证据写回任务板（`team_task_update` action="edit" 追加到任务描述），不要只留在最终回报里。',
    '- 回报格式：结论打头（先给结论与证据位置）；队长只看前 4KiB 内联，长报告写报告文件（超过 4KiB 的回答会由回执落盘为 `<task>-<unique>-report.md` 并附路径）。',
    '- 最终回报首行写状态行：`[done] <reason>` / `[partial] <reason>` / `[blocked] <reason>`；partial/blocked 不会关闭任务（恢复为 pending）。',
    '- 若你的派单 cwd 是独立 worktree：只在当前 worktree 内改动与提交，不要切回主工作区写；台账核对以当前 worktree 目录为 --cwd 运行，记录带 worktree 标记，主工作区不会复用这里的绿记录。若队长明示非 git 降级，则按 write_scopes 软约束在共享工作区互不重叠地写。',
    `- 验证复用：跑验证前先查台账 \`${cliPath} check --cmd "<验证命令>" --cwd <工作区> --scope <范围> --ledger ${ledger}\`；reusable=true 才直接引用绿记录、不重跑。真正跑了就 \`${cliPath} record --task <id> --cmd "<命令>" --exit <退出码> --cwd <工作区> --scope <范围> --ledger ${ledger}\` 记账，check 与 record 的 --scope 用同一范围。覆盖规则（验证覆盖范围不得小于原记录）：记录带 --scope 的，只有当前 check 的 --scope 归一后与记录完全一致才可能复用；当前 check 不带 --scope 或 scope 不同一律不复用、必须真跑（scope 外改动后更不能拿窄记录当全仓绿）。记录不带 --scope（全仓）的可被无 scope 或带 scope 的 check 复用（全仓指纹未变才命中）。指纹变了只重跑与改动文件相交的命令；最终交付前跑一次全量（不带 --scope 记账）。`,
    '- 完成前：把「证据」块（改动文件、验证命令+退出码+指纹/台账记录、遗留风险）追加进任务描述，再 `team_task_update` action="complete"（带当前 revision），最后 `send_message` 通知队长（一行：task id + 结论 + 证据位置）。',
    '- 阻塞或需要决策：在任务描述写明阻塞原因并 `send_message` 队长，不要向用户提问。',
    `- 状态目录：${stateDir}`,
  ].join('\n')
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function depthOf(agent, header) {
  const h = Number.isSafeInteger(header?.delegationDepth) ? header.delegationDepth : 0
  const r = Number.isSafeInteger(agent?.options?.subagentDepth) ? agent.options.subagentDepth : 0
  return Math.max(h, r)
}

function currentPresetId(ctx, agent) {
  try {
    const presets = ctx.get('agentPresets')
    return presets && typeof presets.composedPreset === 'function'
      ? presets.composedPreset(agent.ctx)
      : undefined
  } catch {
    return undefined
  }
}

/** 按 session id 查 session header（优先 live agents，其次 sessions 服务兜底，全部防御式）。 */
function makeHeaderLookup(ctx) {
  return (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return undefined
    try {
      const agents = ctx.get('agents')
      const direct = agents?.get?.(sessionId)
      if (direct?.session?.header) return direct.session
      if (typeof agents?.list === 'function') {
        for (const a of agents.list()) {
          if (a?.session?.header?.id === sessionId) return a.session
        }
      }
    } catch { /* try sessions fallback */ }
    try {
      const sessions = ctx.get('sessions')
      const s = sessions?.get?.(sessionId)
      if (s?.header) return s
    } catch { /* ignore */ }
    return undefined
  }
}

/**
 * 判断一个调用者是否属于「小队家族子代理」（不可再派 subagent 的叶子节点）：
 * - 非根代理本身继承了 squad；或
 * - 沿 parentSession 向上追溯，祖先 session 当前预设（选择事件优先，#26）=== 'squad'。
 * 注意：普通 engineer 根会话派出的子代理（父 session 预设为 engineer）不属于小队家族，不拦截。
 */
export function isSquadDescendant(ctx, agent, lookupHeader = makeHeaderLookup(ctx)) {
  const header = agent?.session?.header
  if (!agent || !header) return false
  const isNonRoot = depthOf(agent, header) > 0 || Boolean(header.parentSession)
  if (!isNonRoot) return false
  if (currentPresetId(ctx, agent) === SQUAD_PRESET_ID) return true

  let pid = header.parentSession
  const seen = new Set()
  for (let hop = 0; pid && !seen.has(pid) && hop < 16; hop++) {
    seen.add(pid)
    const ancestor = lookupHeader(pid)
    if (!ancestor) break
    // lookupHeader 现返回 session；兼容注入的旧式 header-only 返回。
    const ph = ancestor.header ?? ancestor
    if (currentPresetOfSession(ancestor.header ? ancestor : { header: ancestor }) === SQUAD_PRESET_ID) return true
    pid = ph.parentSession
  }
  return false
}

/**
 * @param {object} deps
 * @param {import('@deepseek-ai/cordis').Context} deps.ctx - Cordis 上下文。
 * @param {() => Record<string, any>} [deps.getLive] - 读取活配置（读取 squadModeEnabled）。
 * @param {(message: string) => void} [deps.warn] - 告警回调。
 * @param {(service: any, definition: object) => Promise<() => Promise<void>|void>} [deps.registerOverride] - 测试用注入点。
 * @param {number} [deps.verifyDelayMs] - 注册后 broken 诊断延迟毫秒数（默认 1500，避开插件自身 activation 帧）。
 */
export function createSquadMode({ ctx, getLive, warn, registerOverride, verifyDelayMs = DEFAULT_VERIFY_DELAY_MS, dataDirOf, dataDir } = {}) {
  const logWarn = typeof warn === 'function' ? warn : () => {}
  const activeSquadDirs = new Set()
  const lookupHeader = makeHeaderLookup(ctx)
  const hasExplicitDataDir = typeof dataDirOf === 'function' || (typeof dataDir === 'string' && dataDir.length > 0)
  const resolveDataDir = () => {
    try {
      if (typeof dataDirOf === 'function') {
        const d = dataDirOf()
        if (typeof d === 'string' && d) return d
      }
      if (typeof dataDir === 'string' && dataDir) return dataDir
    } catch { /* fallthrough */ }
    return path.join(os.tmpdir(), 'kt-rewind-squad')
  }

  let disposed = false
  let mountSeq = 0
  let activeMount = null // { seq, registrations: [{ id, unregister }], ready, closed, verifyTimer }
  let currentScopeService = null
  const brokenBySeq = new Map()
  const handledAgents = new WeakSet()
  // 子代理 systemPrompt 段注册句柄：宿主只保留「最近注册的同名段」，
  // 不 dispose 的话插件热重载/关闭后旧段会一直压住新段（同 name 双注册）。
  const sectionDisposers = new Set()

  function isEnabledByConfig() {
    try {
      if (typeof getLive === 'function') return getLive()?.squadModeEnabled !== false
    } catch { /* 保持默认开启 */ }
    return true
  }

  // ---- Host 层全局叶子约束与去队长化人设兜底 ----
  const removePreExecute = ctx.on('tools/pre-execute', (exec, next) => {
    try {
      // #48 成员步边界：成员开始下一步工具调用即确认已投递的 steer 账本条目。
      if (exec?.agent && isSquadDescendant(ctx, exec.agent)) {
        try {
          const rootId = rootSessionIdOf(exec.agent)
          if (rootId) ackSteer({ dataDir: resolveDataDir(), rootSessionId: rootId, targetAgentId: exec.agent.id })
        } catch { /* ack 失败不挡工具执行 */ }
      }
      if (!leafGuardAllowedCall(exec)) {
        return {
          kind: 'deny',
          reason: '小队叶子节点约束：小队派出的执行子代理不得再调用 subagent 往下派活。请你自己直接读码、改码、跑验证完成当前工单。',
        }
      }
      // Team 未就绪时禁止队长用 subagent / subagent_fork 绕过（不会静默让 fork 顶替团队任务板）。
      const teamDenial = teamDispatchDenial(exec)
      if (teamDenial) return { kind: 'deny', reason: teamDenial }
      // 模型场景表白名单校验：仅约束小队根（队长）的 subagent 派单，白名单外明确降级为继承主对话。
      const routeDenial = subagentModelRouteDenial(exec)
      if (routeDenial) return { kind: 'deny', reason: routeDenial }
      return next()
    } catch (error) {
      ctx.logger?.warn?.(`squad-mode: leaf guard failed: ${messageOf(error)}`)
      return next()
    }
  })

  function subagentModelRouteDenial(exec) {
    if (!exec || exec.name !== 'subagent') return ''
    const agent = exec.agent
    const header = agent?.session?.header
    if (!agent || !header) return ''
    if (depthOf(agent, header) !== 0 || header.parentSession) return ''
    if (currentPresetId(ctx, agent) !== SQUAD_PRESET_ID) return ''
    let allowedRoutes
    try {
      allowedRoutes = readAllowedModelRoutes(ctx)
    } catch {
      allowedRoutes = undefined
    }
    let parentSelection
    try {
      const current = typeof agent.model?.current === 'function' ? agent.model.current() : undefined
      if (current && typeof current.provider === 'string' && typeof current.model === 'string') {
        parentSelection = { provider: current.provider, model: current.model }
      }
    } catch { /* 父路由未知时按白名单未启用处理 */ }
    const decision = checkSquadSubagentModelArgs(exec.arguments, { allowedRoutes, parentSelection })
    return decision.ok ? '' : decision.reason
  }

  function leafGuardAllowedCall(exec) {
    if (!exec || !LEAF_TOOLS.has(exec.name)) return true
    const agent = exec.agent
    if (!agent || !agent.session || !agent.session.header) return true
    return !isSquadDescendant(ctx, agent)
  }

  function rootSessionIdOf(agent) {
    const header = agent?.session?.header
    if (!header) return undefined
    let id = header.id
    let pid = header.parentSession
    const seen = new Set()
    while (pid && !seen.has(pid) && seen.size < 32) {
      seen.add(pid)
      id = pid
      const ancestor = lookupHeader(pid)
      if (!ancestor) break
      pid = (ancestor.header ?? ancestor).parentSession
    }
    return id
  }

  function addSection(agent, def) {
    const systemPrompt = agent.ctx?.get?.('systemPrompt')
    if (!systemPrompt || typeof systemPrompt.section !== 'function') return
    const removeSection = systemPrompt.section(def)
    if (typeof removeSection === 'function') sectionDisposers.add(removeSection)
  }

  function teamWarningText(reason) {
    return [
      '## ⚠ 小队 Team 模式未开启（自动开启失败）',
      `- 原因：${reason}`,
      '- 影响：当前会话没有 team_task_* 团队工具，无法使用共享任务板派单；已禁止队长用 subagent / subagent_fork 绕过（fork 不继承团队任务板、验证台账与叶子约束，不能冒充小队派单）。',
      '- 请立即告知用户：在当前 profile 启用 agent-team（Agent teamwork）插件或手动开启 Team 模式后重试 / 新建会话；不要静默降级或改用 fork 派单。',
    ].join('\n')
  }

  /** 开启 Team 模式并等待生效；失败时 logWarn + 在根会话系统提示里注入可见警告段。 */
  async function enableTeamModeFor(agent) {
    let failure = ''
    let teams
    try {
      teams = ctx.get('agentTeams')
    } catch (error) {
      failure = `读取 agentTeams 服务失败：${messageOf(error)}`
    }
    if (!failure && (!teams || typeof teams.setEnabled !== 'function')) {
      failure = '当前宿主没有可用的 agentTeams 服务（agent-team / Agent teamwork 插件未加载或被禁用）'
    }
    if (!failure) {
      try {
        const already = typeof teams.isEnabled === 'function' ? teams.isEnabled(agent) : false
        if (already !== true) await teams.setEnabled(agent, true)
        if (typeof teams.isEnabled === 'function' && teams.isEnabled(agent) !== true) {
          failure = 'teams.setEnabled(agent, true) 返回后 isEnabled(agent) 仍不为 true（Team 模式未生效）'
        }
      } catch (error) {
        failure = `调用 teams.setEnabled(agent, true) 失败：${messageOf(error)}`
      }
    }
    if (!failure) return true
    logWarn(`squad-mode: 小队 Team 模式自动开启失败：${failure}。当前会话缺少 team_task_* 工具，已禁止队长用 subagent/subagent_fork 绕过；请告知用户在当前 profile 启用 agent-team（Agent teamwork）或手动开启 Team 模式后重试。`)
    try {
      const baseOrder = agent.ctx?.get?.('systemPrompt')?.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 0
      addSection(agent, { name: TEAM_WARNING_SECTION, order: baseOrder + 2, text: teamWarningText(failure) })
    } catch (error) {
      logWarn(`squad-mode: 注入 Team 警告段失败：${messageOf(error)}`)
    }
    return false
  }

  /** 队长派生（subagent / subagent_fork）前的 Team 就绪门禁：缺 agentTeams / 未启用 / team_task_* 不可见一律拒绝。 */
  function teamDispatchDenial(exec) {
    if (!exec || !TEAM_DISPATCH_TOOLS.has(exec.name)) return ''
    const agent = exec.agent
    const header = agent?.session?.header
    if (!agent || !header) return ''
    const isRoot = depthOf(agent, header) === 0 && !header.parentSession
    if (!isRoot || currentPresetId(ctx, agent) !== SQUAD_PRESET_ID) return ''
    let teams
    try {
      teams = ctx.get('agentTeams')
    } catch {
      teams = null
    }
    if (!teams || typeof teams.isEnabled !== 'function') {
      return '小队需要 Agent teamwork 开启：当前宿主缺少可用的 agentTeams 服务，team_task_* 团队工具不可用，已禁止用 subagent/subagent_fork 派单（fork 不继承任务板/台账/叶子约束，不能冒充小队派单）。请告知用户在当前 profile 启用 agent-team（Agent teamwork）或手动开启 Team 模式后重试。'
    }
    let enabled = false
    try {
      enabled = teams.isEnabled(agent) === true
    } catch (error) {
      return `小队需要 Agent teamwork 开启：读取 Team 模式状态失败（${messageOf(error)}），已禁止用 subagent/subagent_fork 派单。请告知用户在当前 profile 启用 agent-team（Agent teamwork）或手动开启 Team 模式后重试。`
    }
    if (!enabled) {
      return '小队需要 Agent teamwork 开启：当前队长会话的 Team 模式未启用，team_task_* 团队工具不可用，已禁止用 subagent/subagent_fork 派单（fork 不继承团队任务板、验证台账与叶子约束，不能绕过）。请告知用户在当前 profile 启用 agent-team（Agent teamwork）或手动开启 Team 模式后重试。'
    }
    try {
      const tools = ctx.get('tools')
      if (tools && typeof tools.get === 'function') {
        const missing = TEAM_TOOL_NAMES.filter((name) => tools.get(name, agent) === undefined)
        if (missing.length > 0) {
          return `小队需要 Agent teamwork 工具就绪：Team 模式已开启但缺少 ${missing.join('/')}（tool-agent-team 未加载或工具尚未同步），已禁止用 subagent/subagent_fork 派单。请告知用户在当前 profile 启用 agent-team（Agent teamwork）或手动开启 Team 模式后重试。`
        }
      }
    } catch {
      // 工具可用性查询不可用时至少保留 isEnabled 检查
    }
    return ''
  }

  const removeAgentCreated = ctx.on('agent/created', async ({ agent }) => {
    try {
      if (disposed || !agent || handledAgents.has(agent)) return
      const header = agent.session?.header
      if (!header) return
      const isRoot = depthOf(agent, header) === 0 && !header.parentSession
      const presetId = currentPresetId(ctx, agent)

      if (isRoot) {
        if (presetId === VERIFIER_PRESET_ID) {
          handledAgents.add(agent)
          let stateDir = null
          try {
            stateDir = ensureSquadStateDir(resolveDataDir(), header.id)
            activeSquadDirs.add(path.basename(stateDir))
            while (activeSquadDirs.size > 30) activeSquadDirs.delete(activeSquadDirs.values().next().value)
            if (hasExplicitDataDir) pruneSquadStateDirs(resolveDataDir(), { exclude: [...activeSquadDirs] })
          } catch (error) {
            logWarn(`squad-mode: 创建验证员状态目录失败：${messageOf(error)}`)
          }
          if (stateDir) {
            try {
              const baseOrder = agent.ctx?.get?.('systemPrompt')?.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 0
              addSection(agent, {
                name: VERIFIER_CONTRACT_SECTION,
                order: baseOrder,
                text: verifierContractText(stateDir, squadLedgerCliPath(resolveDataDir())),
              })
            } catch (error) {
              logWarn(`squad-mode: 注入验证员契约失败：${messageOf(error)}`)
            }
          }
          await enableTeamModeFor(agent)
          return
        }
        if (presetId !== SQUAD_PRESET_ID) return
        handledAgents.add(agent)
        // 先同步注册环境段与状态目录，再异步开启 Team 模式，避免首轮系统提示组装抢跑。
        let stateDir = null
        try {
          stateDir = ensureSquadStateDir(resolveDataDir(), header.id)
          activeSquadDirs.add(path.basename(stateDir))
          while (activeSquadDirs.size > 30) activeSquadDirs.delete(activeSquadDirs.values().next().value)
          if (hasExplicitDataDir) pruneSquadWorktrees({ dataDir: resolveDataDir(), exclude: [...activeSquadDirs] })
        } catch (error) {
          logWarn(`squad-mode: 创建小队状态目录失败：${messageOf(error)}`)
        }
        if (stateDir) {
          try {
            const cliPath = squadLedgerCliPath(resolveDataDir())
            addSection(agent, {
              name: SQUAD_CONTEXT_SECTION,
              order: agent.ctx?.get?.('systemPrompt')?.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 0,
              text: leadContextText(stateDir, cliPath, modelScenariosPromptFor(ctx, getLive)),
            })
          } catch (error) {
            logWarn(`squad-mode: 注入小队环境段失败：${messageOf(error)}`)
          }
        }
        await enableTeamModeFor(agent)
        return
      }

      if (!isSquadDescendant(ctx, agent, lookupHeader)) return
      handledAgents.add(agent)
      try {
        const systemPrompt = agent.ctx?.get?.('systemPrompt')
        if (!systemPrompt || typeof systemPrompt.section !== 'function') return
        const baseOrder = typeof systemPrompt.getSectionOrder === 'function'
          ? systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
          : 0
        if (presetId === SQUAD_PRESET_ID) {
          // 兜底：意外继承 squad 人设的非根子代理覆写执行者人设。
          addSection(agent, { name: PERSONA_PREFIX_SECTION, order: baseOrder, text: EXECUTOR_PERSONA })
        }
        let stateDir = null
        try {
          const rootId = rootSessionIdOf(agent)
          stateDir = ensureSquadStateDir(resolveDataDir(), rootId)
        } catch (error) {
          logWarn(`squad-mode: 准备小队成员状态目录失败：${messageOf(error)}`)
          try { stateDir = squadStateDir(resolveDataDir(), rootSessionIdOf(agent)) } catch { stateDir = path.join(os.tmpdir(), 'kt-rewind-squad', 'default') }
        }
        if (presetId === VERIFIER_PRESET_ID) {
          addSection(agent, {
            name: VERIFIER_CONTRACT_SECTION,
            order: baseOrder + 1,
            text: verifierContractText(stateDir, squadLedgerCliPath(resolveDataDir())),
          })
        } else {
          addSection(agent, {
            name: SQUAD_MEMBER_SECTION,
            order: baseOrder + 1,
            text: memberContractText(stateDir, squadLedgerCliPath(resolveDataDir())),
          })
        }
      } catch (error) {
        logWarn(`squad-mode: 注入小队成员/验证员契约失败：${messageOf(error)}`)
      }
    } catch (error) {
      logWarn(`squad-mode: 处理 agent/created 失败：${messageOf(error)}`)
    }
  })

  function scheduleVerify(mount, service) {
    const timer = setTimeout(async () => {
      if (mount.closed || disposed || activeMount !== mount) return
      try {
        let firstBroken
        for (const { id } of mount.registrations) {
          if (mount.closed || disposed || activeMount !== mount) return
          let broken
          if (typeof service.resolve === 'function') {
            const resolved = await service.resolve(id)
            broken = resolved?.broken
          } else if (typeof service.list === 'function') {
            const rows = await service.list()
            broken = (rows || []).find((r) => r?.id === id)?.broken
          }
          if (broken) {
            firstBroken = firstBroken || broken
            logWarn(`squad-mode: ${id} 预设已注册但挂载诊断失败（预设列表可见但选中会报 invalid）：\n${broken}`)
          }
        }
        if (firstBroken) {
          brokenBySeq.set(mount.seq, firstBroken)
        } else {
          brokenBySeq.delete(mount.seq)
        }
      } catch (error) {
        logWarn(`squad-mode: 预设健康诊断异常：${messageOf(error)}`)
      }
    }, Math.max(0, verifyDelayMs))
    timer.unref?.()
    mount.verifyTimer = timer
  }

  async function closeMount(mount) {
    if (!mount || mount.closed) return
    mount.closed = true
    if (mount.verifyTimer) clearTimeout(mount.verifyTimer)
    if (mount.ready) await mount.ready
    const registrations = mount.registrations.splice(0)
    for (const { id, unregister } of registrations) {
      if (typeof unregister !== 'function') continue
      try {
        await unregister()
      } catch (error) {
        logWarn(`squad-mode: 注销预设 ${id} 失败：${messageOf(error)}`)
      }
    }
  }

  function startMount(service) {
    const hasRegister = typeof registerOverride === 'function' || (service && typeof service.register === 'function')
    if (!service || !hasRegister) {
      logWarn('squad-mode: 当前宿主缺少 agentPresets.register 服务接口，跳过小队模式注入')
      return null
    }
    const seq = ++mountSeq
    const mount = { seq, registrations: [], ready: null, closed: false, verifyTimer: null }

    mount.ready = (async () => {
      // 1) 读取宿主名册：已有同名非 broken 预设一律沿用，不覆盖（register 本身也会以重名拒绝）。
      const hostRows = new Map()
      try {
        if (typeof service.list === 'function') {
          const rows = await service.list()
          for (const row of rows || []) {
            if (row && typeof row.id === 'string') hostRows.set(row.id, row)
          }
        }
      } catch (error) {
        logWarn(`squad-mode: 读取宿主预设名册失败，继续尝试派生注册缺失子预设：${messageOf(error)}`)
      }

      // 2) 读取宿主 standard 文档（缺失/失败回退内置快照并告警），作为派生 engineer/writer/verifier/squad 的共同来源。
      let standardDocument
      try {
        if (typeof service.readDocument === 'function') {
          const doc = await service.readDocument('standard')
          if (doc && typeof doc.content === 'string') standardDocument = doc.content
        }
      } catch (error) {
        logWarn(`squad-mode: 读取宿主 standard 预设失败，回退内置快照：${messageOf(error)}`)
      }

      const helperBuilders = new Map([
        [SQUAD_DEFAULT_SUBAGENT_PRESET, () => buildEngineerPresetDefinition({ standardDocument })],
        [SQUAD_WRITER_PRESET, () => buildWriterPresetDefinition({ standardDocument })],
        [VERIFIER_PRESET_ID, () => buildVerifierPresetDefinition({ standardDocument })],
      ])
      const helperAvailable = new Set()
      const pendingHelpers = []
      for (const id of HELPER_PRESET_IDS) {
        const existing = hostRows.get(id)
        if (existing) {
          if (existing.broken) {
            logWarn(`squad-mode: 宿主已有同名预设 ${id} 但处于 broken 状态，不覆盖且不列入小队可用名单：${String(existing.broken)}`)
          } else {
            helperAvailable.add(id) // 沿用宿主已有预设
          }
          continue
        }
        pendingHelpers.push(id)
      }

      const registerOne = async (definition, kindLabel) => {
        if (mount.closed || disposed || activeMount !== mount) return false
        let unregister
        try {
          unregister = await (typeof registerOverride === 'function'
            ? registerOverride(service, definition)
            : service.register(definition))
        } catch (error) {
          logWarn(`squad-mode: 注入 ${kindLabel} 预设 ${definition.id} 失败（若存在同名静态 preset-${definition.id} 或其他插件的 ${definition.id} 请先移除），不列入可用名单：${messageOf(error)}`)
          return false
        }
        if (mount.closed || disposed || activeMount !== mount) {
          if (typeof unregister === 'function') {
            try { await unregister() } catch { /* 迟到注销尽力清理 */ }
          }
          return false
        }
        if (typeof unregister === 'function') mount.registrations.push({ id: definition.id, unregister })
        else mount.registrations.push({ id: definition.id, unregister: null })
        return true
      }

      // 3) 先注册缺失的辅助子预设（engineer / writer / verifier），只把注册成功的加入可用集合。
      for (const id of pendingHelpers) {
        if (mount.closed || disposed || activeMount !== mount) break
        const builder = helperBuilders.get(id)
        let definition
        try {
          definition = builder()
        } catch (error) {
          logWarn(`squad-mode: 构造辅助子预设 ${id} 失败，不列入可用名单：${messageOf(error)}`)
          continue
        }
        const ok = await registerOne(definition, '辅助子预设')
        if (ok) helperAvailable.add(id)
      }
      if (mount.closed || disposed || activeMount !== mount) return

      // 4) 用「实际可用」的辅助子预设集合构建并最后注册 squad：白名单/默认只指向可用项。
      const availableHelperIds = HELPER_PRESET_IDS.filter((id) => helperAvailable.has(id))
      if (availableHelperIds.length === 0) {
        logWarn('squad-mode: 没有任何可用的子代理预设（engineer / writer / verifier 均不可用），跳过注册 squad 预设；请检查宿主 standard 文档与 agentPresets 服务')
        return
      }
      if (!helperAvailable.has(SQUAD_DEFAULT_SUBAGENT_PRESET)) {
        logWarn(`squad-mode: engineer 子预设不可用，squad 默认子代理将回退为 ${availableHelperIds[0]}（allowedAgentPresets=${availableHelperIds.join(',')}）`)
      }
      let squadDefinition
      try {
        squadDefinition = buildSquadPresetDefinition({ availableSubagentPresets: availableHelperIds, standardDocument })
      } catch (error) {
        logWarn(`squad-mode: 构造 squad 预设失败：${messageOf(error)}`)
        return
      }
      await registerOne(squadDefinition, '小队主')
      if (mount.registrations.length > 0) scheduleVerify(mount, service)
    })().catch((error) => {
      if (!mount.closed && !disposed) logWarn(`squad-mode: 注入小队/辅助子预设异常：${messageOf(error)}`)
    })

    return mount
  }

  function unmountActive() {
    const prev = activeMount
    activeMount = null
    return prev ? closeMount(prev) : Promise.resolve()
  }

  function reconcile() {
    if (disposed) return
    if (!isEnabledByConfig()) {
      void unmountActive()
      return
    }
    if (activeMount || !currentScopeService) return
    activeMount = startMount(currentScopeService)
  }

  if (ctx && typeof ctx.inject === 'function') {
    ctx.inject(['agentPresets'], (scope) => {
      const service = scope?.agentPresets ?? (typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined)
      currentScopeService = service
      reconcile()
      return () => {
        if (currentScopeService === service) currentScopeService = null
        void unmountActive()
      }
    })
  } else {
    logWarn('squad-mode: ctx.inject 不可用，未注册小队模式预设')
  }

  // 设置面板热改 squadModeEnabled 时立即收敛（settings/document-updated 第一个参数为命名空间）。
  const removeSettingsWatch = typeof ctx.on === 'function'
    ? ctx.on('settings/document-updated', (namespace) => {
      if (namespace === SETTINGS_NS || namespace === undefined) reconcile()
    })
    : null

  return {
    get isRegistered() {
      return Boolean(activeMount && !activeMount.closed && activeMount.registrations.length > 0)
    },
    get broken() {
      return activeMount ? brokenBySeq.get(activeMount.seq) : undefined
    },
    refresh() {
      reconcile()
    },
    async dispose() {
      disposed = true
      if (typeof removePreExecute === 'function') removePreExecute()
      if (typeof removeAgentCreated === 'function') removeAgentCreated()
      if (typeof removeSettingsWatch === 'function') removeSettingsWatch()
      for (const removeSection of sectionDisposers) {
        sectionDisposers.delete(removeSection)
        try {
          removeSection()
        } catch { /* 释放尽力而为，单个失败不挡其余 */ }
      }
      await unmountActive()
    },
  }
}
