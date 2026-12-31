// test/squad-mode.test.mjs — 小队模式模块（预设定义、队长硬门禁、Host 叶子约束与注册生命周期）。
//
// 包含真实 Cordis waterfall + dsh-scope scopeTarget 集成测试：不绕过作用域过滤，防止「mock 直调假绿」。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { SETTINGS_NS } from '../lib/constants.mjs'
import { buildSquadPresetDefinition, SQUAD_PRESET_ID } from '../lib/squad-preset.mjs'
import { apply as applyLeadGate, SQUAD_LEAD_DENY_TOOLS } from '../lib/squad-lead-gate.mjs'
import { createSquadMode, isSquadDescendant } from '../lib/squad-mode.mjs'

const tick = () => new Promise((resolve) => setImmediate(resolve))

function makeAgent({ preset = 'squad', depth = 0, parentSession, withSystemPrompt = false, systemPrompt, agentPresetHeader } = {}) {
  const sections = []
  const agentCtx = { presetTag: preset }
  const spService = systemPrompt || (withSystemPrompt
    ? { section: (s) => sections.push(s), getSectionOrder: () => 50 }
    : undefined)
  if (spService) {
    agentCtx.get = (svc) => (svc === 'systemPrompt' ? spService : undefined)
  }
  return {
    ctx: agentCtx,
    options: { subagentDepth: depth },
    session: {
      header: {
        id: 's-' + Math.random().toString(36).slice(2),
        delegationDepth: depth,
        ...(agentPresetHeader || (depth === 0 ? { agentPreset: preset } : {}) ? { agentPreset: agentPresetHeader || preset } : {}),
        ...(parentSession ? { parentSession } : {}),
      },
    },
    _sections: sections,
  }
}

function makeHostCtx({ presetMap, agentsList = [], listeners = new Map(), services = {} } = {}) {
  const agentsSvc = { list: () => agentsList }
  const presetsSvc = { composedPreset: (agentCtx) => presetMap.get(agentCtx) }
  const ctx = {
    get(service) {
      if (service === 'agentPresets') return presetsSvc
      if (service === 'agents') return agentsSvc
      if (Object.prototype.hasOwnProperty.call(services, service)) return services[service]
      return undefined
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const arr = listeners.get(event) || []
        const i = arr.indexOf(fn)
        if (i >= 0) arr.splice(i, 1)
      }
    },
    inject(services, fn) {
      assert.deepEqual(services, ['agentPresets'])
      const cleanup = fn({ agentPresets: hostCtxState.service })
      if (typeof cleanup === 'function') hostCtxState.cleanups.push(cleanup)
    },
    logger: { warn() {} },
  }
  const hostCtxState = { service: undefined, cleanups: [] }
  const callLeaf = async (name, agent, args) => {
    const next = async () => ({ kind: 'allow' })
    for (const fn of (listeners.get('tools/pre-execute') || [])) {
      const res = await fn({ name, agent, arguments: args }, next)
      if (res && res.kind !== 'allow') return res
    }
    return { kind: 'allow' }
  }
  const emitCreated = (agent) => {
    for (const fn of (listeners.get('agent/created') || [])) fn({ agent })
  }
  const emitSettings = (ns) => {
    for (const fn of (listeners.get('settings/document-updated') || [])) fn(ns)
  }
  const runInjectCleanups = () => {
    for (const c of hostCtxState.cleanups.splice(0)) c()
  }
  return {
    ctx,
    callLeaf,
    emitCreated,
    emitSettings,
    runInjectCleanups,
    setService: (s) => { hostCtxState.service = s },
  }
}

// 真注册表口径的 systemPrompt：同名段按注册顺序存活，section() 返回的 disposer 才会摘除它
// （宿主「最近/最新同名注册生效、只有 dispose 才露出下一份」的语义，见 dsh-system-prompt 的 section()）。
function makeRegistrySystemPrompt() {
  const live = new Map()
  const service = {
    section(def) {
      if (!live.has(def.name)) live.set(def.name, [])
      live.get(def.name).push(def)
      return () => {
        const rows = live.get(def.name) || []
        const at = rows.indexOf(def)
        if (at >= 0) rows.splice(at, 1)
        if (rows.length === 0) live.delete(def.name)
      }
    },
    getSectionOrder: () => 50,
  }
  return { service, live }
}

describe('buildSquadPresetDefinition', () => {
  it('产出可 structuredClone 的 squad 定义，门禁文件真实存在，子代理默认 engineer，工具黑名单单源一致', () => {
    const def = structuredClone(buildSquadPresetDefinition())
    assert.equal(def.id, SQUAD_PRESET_ID)

    const gate = def.plugins.find((p) => p.id === 'lead-gate')
    assert.equal(fs.existsSync(fileURLToPath(gate.name)), true)
    assert.deepEqual(gate.config.denyTools, [...SQUAD_LEAD_DENY_TOOLS])

    const subagent = def.plugins.find((p) => p.id === 'tool-subagent')
    assert.equal(subagent.config.agentPreset, 'engineer')
    assert.deepEqual(subagent.config.allowedAgentPresets, ['engineer', 'writer', 'verifier'])
    assert.equal(subagent.config.maxDepth, 1)
    // 从宿主 standard 预设派生：新宿主插件保留、fork 受控开启、插件管理被禁、!!js 表达式节点原样保留
    const ids = def.plugins.map((p) => p.id)
    for (const id of ['progress-updates', 'tool-schedule', 'tool-cordis', 'tool-document', 'skill-filesystem', 'tool-subagent-control']) {
      assert.ok(ids.includes(id), `derived preset must keep host standard row: ${id}`)
    }
    // 受控 fork：只给队长（squad 预设）提供 subagent_fork，maxDepth=1 防 fork 再 fork，不带预设选择参数
    const fork = def.plugins.find((p) => p.id === 'tool-subagent-fork')
    assert.ok(fork, 'fork row must be present (controlled) in squad preset')
    assert.equal(fork.config.provider, 'fork')
    assert.equal(fork.config.toolName, 'subagent_fork')
    assert.equal(fork.config.maxDepth, 1)
    assert.equal(fork.config.agentPreset, undefined)
    assert.equal(fork.config.allowedAgentPresets, undefined)
    assert.equal(fork.config.modelSelection, false)
    assert.equal(subagent.config.modelSelection, true, 'lead subagent tool must expose model args for scenario table')
    assert.equal(def.plugins.find((p) => p.id === 'tool-plugin-manager').disabled, true)
    assert.equal(def.plugins.find((p) => p.id === 'tool-subagent-control').config.interrupt, false)
    const skillDirs = def.plugins.find((p) => p.id === 'skill-filesystem').config.customSkillDirs
    assert.equal(typeof skillDirs[0].__jsExpr, 'string', '!!js expression node must stay for host loader evaluation')
    assert.equal(def.plugins.find((p) => p.id === 'tool-bash').disabled.__jsExpr.includes('win32'), true)

    const prefix = def.plugins.find((p) => p.id === 'persona').config.prefix
    assert.ok(prefix.includes('共享任务板'))
    assert.ok(prefix.includes('team_task_create'))
    assert.ok(prefix.includes('验证复用'))
    assert.equal(prefix.includes('## Output Discipline'), false, 'persona must not duplicate global AGENTS.md sections')
    assert.equal(prefix.includes('## 界面文案纪律'), false)
  })

  it('名册不含可用 writer 时自动裁剪 writer 选项与文案', () => {
    const def = buildSquadPresetDefinition({ availableSubagentPresets: ['engineer'] })
    const subagent = def.plugins.find((p) => p.id === 'tool-subagent')
    assert.deepEqual(subagent.config.allowedAgentPresets, ['engineer'])
    assert.equal(def.plugins.find((p) => p.id === 'persona').config.prefix.includes("'writer'"), false)
    assert.equal(def.plugins.find((p) => p.id === 'persona').config.prefix.includes('`agent_preset` 选 `verifier`'), false)
  })

  it('优先从宿主 readDocument("standard") 的 YAML 派生，只叠加小队差异', () => {
    const hostDoc = [
      '- id: persona',
      '  name: "@deepseek-ai/dsh-persona"',
      '  config:',
      '    prefix: "HOST PERSONA"',
      '- id: progress-updates',
      '  name: "@deepseek-ai/dsh-progress-updates"',
      '- id: tool-subagent',
      '  name: "@deepseek-ai/dsh-tool-subagent"',
      '  config:',
      '    provider: spawn',
      '    toolName: subagent',
      '- id: tool-subagent-fork',
      '  name: "@deepseek-ai/dsh-tool-subagent"',
      '  config:',
      '    provider: fork',
      '    toolName: subagent_fork',
      '- id: tool-plugin-manager',
      '  name: "@deepseek-ai/dsh-plugin-manager/tools"',
      '  disabled: !!js "!ctx.get(\'profileContext\')"',
      '- id: host-only-row',
      '  name: "@deepseek-ai/dsh-host-only"',
      '',
    ].join('\n')
    const def = buildSquadPresetDefinition({ standardDocument: hostDoc })
    const ids = def.plugins.map((p) => p.id)
    assert.ok(ids.includes('host-only-row'), 'must derive from the live host standard document')
    const hostFork = def.plugins.find((p) => p.id === 'tool-subagent-fork')
    assert.ok(hostFork, 'controlled fork row derived from live host standard document')
    assert.equal(hostFork.config.provider, 'fork')
    assert.equal(hostFork.config.maxDepth, 1)
    assert.ok(ids.includes('lead-gate'))
    assert.equal(def.plugins.find((p) => p.id === 'persona').config.prefix.includes('HOST PERSONA'), false)
    assert.equal(def.plugins.find((p) => p.id === 'tool-plugin-manager').disabled, true)
    assert.equal(def.plugins.find((p) => p.id === 'tool-subagent').config.maxDepth, 1)
    // 解析失败的 standardDocument 回退快照
    const fallback = buildSquadPresetDefinition({ standardDocument: 'not: [valid' })
    assert.ok(fallback.plugins.some((p) => p.id === 'tool-schedule'))
  })
})

describe('Host 层叶子约束与人设兜底（createSquadMode）', () => {
  it('拦截小队派出的 engineer 子代理再派 subagent，但放行普通 engineer 会话的子代理', async () => {
    const presetMap = new Map()
    const h = makeHostCtx({ presetMap })
    const squad = createSquadMode({ ctx: h.ctx })
    h.setService(undefined) // 叶子门禁独立于预设注册，先验证不依赖注册

    // 队长根会话（squad）-> engineer 子代理 -> 孙代理
    const lead = makeAgent({ preset: 'squad', depth: 0, agentPresetHeader: 'squad' })
    const child = makeAgent({ preset: 'engineer', depth: 1, parentSession: lead.session.header.id, agentPresetHeader: 'engineer' })
    const grand = makeAgent({ preset: 'engineer', depth: 2, parentSession: child.session.header.id, agentPresetHeader: 'engineer' })
    h.ctx.get('agents').list = () => [lead, child, grand]

    // 普通 engineer 根会话派出的子代理
    const normalRoot = makeAgent({ preset: 'engineer', depth: 0, agentPresetHeader: 'engineer' })
    const normalChild = makeAgent({ preset: 'engineer', depth: 1, parentSession: normalRoot.session.header.id, agentPresetHeader: 'engineer' })
    h.ctx.get('agents').list = () => [lead, child, grand, normalRoot, normalChild]

    assert.equal(isSquadDescendant(h.ctx, child), true)
    assert.equal(isSquadDescendant(h.ctx, grand), true)
    assert.equal(isSquadDescendant(h.ctx, normalChild), false)
    assert.equal(isSquadDescendant(h.ctx, lead), false)

    assert.equal((await h.callLeaf('subagent', child)).kind, 'deny')
    assert.equal((await h.callLeaf('subagent', grand)).kind, 'deny')
    assert.equal((await h.callLeaf('bash', child)).kind, 'allow')
    assert.equal((await h.callLeaf('subagent', normalChild)).kind, 'allow', 'non-squad family child must not be blocked')
    assert.equal((await h.callLeaf('subagent', lead)).kind, 'allow', 'squad root lead itself can spawn subagents')

    await squad.dispose()
  })

  it('继承 squad persona 的非根子代理被覆写执行者人设，根队长不被覆写', async () => {
    const presetMap = new Map()
    const h = makeHostCtx({ presetMap })
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-test-'))
    const squad = createSquadMode({ ctx: h.ctx, dataDir })

    const child = makeAgent({ preset: 'squad', depth: 1, parentSession: 'root', withSystemPrompt: true })
    presetMap.set(child.ctx, 'squad')
    h.emitCreated(child)
    await new Promise((resolve) => queueMicrotask(resolve))
    assert.deepEqual(child._sections.map((s) => s.name).sort(), ['deployment:persona-prefix', 'squad:member'])
    const memberSection = child._sections.find((s) => s.name === 'squad:member')
    assert.ok(memberSection.text.includes('team_task_update'))
    assert.ok(memberSection.text.includes('kt-squad'))
    assert.ok(memberSection.text.includes(path.join(dataDir, 'squad')))
    assert.ok(memberSection.text.includes('覆盖范围不得小于原记录'))
    assert.ok(memberSection.text.includes('check 与 record 的 --scope 用同一范围'))
    assert.ok(memberSection.text.includes('当前 check 不带 --scope 或 scope 不同一律不复用'))

    const lead = makeAgent({ preset: 'squad', depth: 0, withSystemPrompt: true })
    presetMap.set(lead.ctx, 'squad')
    h.emitCreated(lead)
    await new Promise((resolve) => queueMicrotask(resolve))
    assert.deepEqual(lead._sections.map((s) => s.name), ['squad:context'])
    assert.equal(lead._sections.some((s) => s.name === 'deployment:persona-prefix'), false)
    assert.equal(fs.existsSync(path.join(dataDir, 'squad', lead.session.header.id)), true)

    await squad.dispose()
  })

  it('受控 fork：fork 子代理（继承 squad 预设）被覆写执行者人设，并受叶子约束禁止再派 subagent/subagent_fork', async () => {
    const presetMap = new Map()
    const h = makeHostCtx({ presetMap })
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-fork-test-'))
    const squad = createSquadMode({ ctx: h.ctx, dataDir })

    const lead = makeAgent({ preset: 'squad', depth: 0, agentPresetHeader: 'squad' })
    const forkChild = makeAgent({ preset: 'squad', depth: 1, parentSession: lead.session.header.id, agentPresetHeader: 'squad', withSystemPrompt: true })
    presetMap.set(lead.ctx, 'squad')
    presetMap.set(forkChild.ctx, 'squad')
    h.ctx.get('agents').list = () => [lead, forkChild]

    assert.equal(isSquadDescendant(h.ctx, forkChild), true, 'fork child inherits squad lineage')
    h.emitCreated(forkChild)
    await new Promise((resolve) => queueMicrotask(resolve))
    const persona = forkChild._sections.find((s) => s.name === 'deployment:persona-prefix')
    assert.ok(persona, 'Host persona fallback must override inherited squad persona for fork child')
    assert.ok(persona.text.includes('leaf execution subagent'))
    assert.equal(persona.text.includes('队长模式'), false)
    assert.ok(forkChild._sections.some((s) => s.name === 'squad:member'))

    assert.equal((await h.callLeaf('subagent', forkChild, {})).kind, 'deny', 'fork child cannot spawn')
    assert.equal((await h.callLeaf('subagent_fork', forkChild, {})).kind, 'deny', 'fork child cannot fork again')
    assert.equal((await h.callLeaf('bash', forkChild, {})).kind, 'allow')
    // 队长根会话（非叶子）可以 fork，且 fork 工具不暴露模型参数
    assert.equal((await h.callLeaf('subagent_fork', lead, {})).kind, 'allow')

    await squad.dispose()
  })

  it('队长上下文注入模型场景表，白名单内路由放行、白名单外被门禁拒绝并明示自动降级为继承主对话', async () => {
    const presetMap = new Map()
    const selection = { allowedRoutes: () => [{ provider: 'strong-p', model: 'strong-m' }], defaultRoute: () => undefined }
    const h = makeHostCtx({ presetMap, services: { subagentModelSelection: selection } })
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-model-test-'))
    const squad = createSquadMode({
      ctx: h.ctx,
      dataDir,
      getLive: () => ({ squadModeEnabled: true, squadModelScenarios: JSON.stringify({
        verify: { provider: 'strong-p', model: 'strong-m', reasoning_effort: 'high', description: '验证用强模型' },
        batch: { provider: 'cheap-p', model: 'cheap-m', reasoning_effort: 'low', description: '批量用便宜模型' },
      }) }),
    })
    const lead = makeAgent({ preset: 'squad', depth: 0, withSystemPrompt: true })
    lead.model = { current: () => ({ provider: 'strong-p', model: 'strong-m' }) }
    presetMap.set(lead.ctx, 'squad')
    h.emitCreated(lead)
    await new Promise((resolve) => queueMicrotask(resolve))
    const contextText = lead._sections.find((s) => s.name === 'squad:context')?.text || ''
    assert.ok(contextText.includes('模型场景表'))
    assert.ok(contextText.includes('verify（验证用强模型）'))
    assert.ok(contextText.includes('provider=strong-p，model=strong-m，reasoning_effort=high'))
    assert.ok(contextText.includes('batch（批量用便宜模型）'))
    assert.ok(contextText.includes('已降级为继承主对话'))

    const allowed = await h.callLeaf('subagent', lead, { provider: 'strong-p', model: 'strong-m', reasoning_effort: 'high' })
    assert.equal(allowed.kind, 'allow', 'whitelisted scenario route passes')
    const denied = await h.callLeaf('subagent', lead, { provider: 'cheap-p', model: 'cheap-m', reasoning_effort: 'low' })
    assert.equal(denied.kind, 'deny')
    assert.ok(denied.reason.includes('已自动降级为继承主对话'))
    assert.ok(denied.reason.includes('strong-p/strong-m'))
    const inherit = await h.callLeaf('subagent', lead, {})
    assert.equal(inherit.kind, 'allow', 'omitting model args always inherited')

    await squad.dispose()
  })

  it('engineer 子代理同样注入 squad:member 契约（不依赖继承 squad 预设）', async () => {
    const presetMap = new Map()
    const h = makeHostCtx({ presetMap })
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-test-'))
    const squad = createSquadMode({ ctx: h.ctx, dataDir })
    const lead = makeAgent({ preset: 'squad', depth: 0, withSystemPrompt: true })
    presetMap.set(lead.ctx, 'squad')
    const child = makeAgent({ preset: 'engineer', depth: 1, parentSession: lead.session.header.id, agentPresetHeader: 'engineer', withSystemPrompt: true })
    presetMap.set(child.ctx, 'engineer')
    h.ctx.get('agents').list = () => [lead, child]
    h.emitCreated(lead)
    h.emitCreated(child)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(child._sections.map((s) => s.name), ['squad:member'])
    assert.equal(child._sections[0].text.includes(path.join(dataDir, 'squad', lead.session.header.id, 'ledger.jsonl')), true)
    await squad.dispose()
  })

  it('小队根会话创建时自动开启 Team 模式', async () => {
    const presetMap = new Map()
    const calls = []
    const h = makeHostCtx({ presetMap })
    h.ctx.get = ((orig) => (svc) => {
      if (svc === 'agentTeams') return { isEnabled: () => false, setEnabled: async (agent, enabled) => { calls.push([agent, enabled]) } }
      return orig(svc)
    })(h.ctx.get)
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-test-'))
    const squad = createSquadMode({ ctx: h.ctx, dataDir })
    const lead = makeAgent({ preset: 'squad', depth: 0, withSystemPrompt: true })
    presetMap.set(lead.ctx, 'squad')
    h.emitCreated(lead)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(calls, [[lead, true]])
    await squad.dispose()
  })
})

describe('真实 Cordis waterfall + dsh-scope 作用域集成（不绕过 scope 路由）', () => {
  it('证明 Host 叶子门禁跨子代理预设生效，preset 门禁只作用队长根会话', async () => {
    const root = new Context()
    const presetMap = new Map()
    root.provide('agentPresets', { composedPreset: (c) => presetMap.get(c) })
    const liveAgentsRef = []
    root.provide('agents', { list: () => liveAgentsRef })
    const hostCtx = {
      get: (svc) => svc === 'agentPresets' ? { composedPreset: (c) => presetMap.get(c) } : (svc === 'agents' ? { list: () => liveAgentsRef } : undefined),
      on: (ev, fn) => root.on(ev, fn), // 挂到真实 root Context 上参与 waterfall
      inject() {},
      logger: { warn() {} },
    }
    const hostCtrl = createSquadMode({ ctx: hostCtx })

    // squad generation scope 与 lead agent scope（父=squad generation）
    const squadKey = {}
    const squadScope = createScope(root, squadKey)
    applyLeadGate(squadScope.ctx, {})

    const leadAgentKey = {}
    const leadAgentScope = createScope(root, leadAgentKey, { parent: squadKey })
    const lead = makeAgent({ preset: 'squad', depth: 0, agentPresetHeader: 'squad' })
    lead.ctx = leadAgentScope.ctx
    presetMap.set(leadAgentScope.ctx, 'squad')

    // engineer generation scope 直接挂 root（父不是 squad generation），子代理 agent scope 挂其下
    const engPresetKey = {}
    const engPresetScope = createScope(root, engPresetKey)
    const engAgentKey = {}
    const engAgentScope = createScope(root, engAgentKey, { parent: engPresetKey })
    const child = makeAgent({ preset: 'engineer', depth: 1, parentSession: lead.session.header.id, agentPresetHeader: 'engineer' })
    child.ctx = engAgentScope.ctx
    presetMap.set(engAgentScope.ctx, 'engineer')
    liveAgentsRef.push(lead, child)

    const toolsService = {}
    const runTool = async (key, toolName, agent) => {
      const carrier = scopeTarget(toolsService, key)
      return root.waterfall(carrier, 'tools/pre-execute', { name: toolName, agent }, () => Promise.resolve({ kind: 'allow' }))
    }

    // 1. 队长根会话：squad preset 门禁真实拦截 bash；派 subagent 放行
    assert.equal((await runTool(leadAgentKey, 'bash', lead)).kind, 'deny')
    assert.equal((await runTool(leadAgentKey, 'subagent', lead)).kind, 'allow')

    // 2. engineer 子代理：squad preset 里的监听器确实收不到它（允许 bash），但 Host 层叶子门禁真实拦截它再派 subagent
    assert.equal((await runTool(engAgentKey, 'bash', child)).kind, 'allow')
    const leafRes = await runTool(engAgentKey, 'subagent', child)
    assert.equal(leafRes.kind, 'deny', 'Host-level leaf gate must deny engineer child subagent in REAL scope routing')

    await hostCtrl.dispose()
    await squadScope.dispose()
    await leadAgentScope.dispose()
    await engPresetScope.dispose()
    await engAgentScope.dispose()
    await root.stop?.()
  })
})

describe('createSquadMode 释放子代理 systemPrompt 段（热重载不留旧段）', () => {
  it('安装 → dispose → 再安装后 squad 人设段同 name 只有一份', async () => {
    const presetMap = new Map()
    const h = makeHostCtx({ presetMap })
    const { service, live } = makeRegistrySystemPrompt()
    const child = makeAgent({ preset: 'squad', depth: 1, parentSession: 'root', systemPrompt: service })
    presetMap.set(child.ctx, 'squad')

    const first = createSquadMode({ ctx: h.ctx })
    h.emitCreated(child)
    await new Promise((resolve) => queueMicrotask(resolve))
    assert.equal(live.get('deployment:persona-prefix')?.length, 1, '安装后注册一份人设段')
    assert.equal(live.get('squad:member')?.length, 1, '安装后注册一份成员契约段')

    await first.dispose()
    assert.equal(live.get('deployment:persona-prefix'), undefined, 'dispose 必须摘掉已注册的人设段')
    assert.equal(live.get('squad:member'), undefined, 'dispose 必须摘掉已注册的成员契约段')

    const second = createSquadMode({ ctx: h.ctx })
    h.emitCreated(child)
    await new Promise((resolve) => queueMicrotask(resolve))
    assert.equal(live.get('deployment:persona-prefix')?.length, 1, '再安装后同 name 仍只有一份')

    await second.dispose()
    assert.equal(live.get('deployment:persona-prefix'), undefined, '第二次 dispose 也要摘干净')
  })
})

describe('createSquadMode 预设注册生命周期', () => {
  async function waitFor(predicate, timeoutMs = 1000) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    throw new Error('waitFor timeout')
  }

  function registerCtx(service) {
    const listeners = new Map()
    let cleanup = null
    const ctx = {
      get: () => undefined,
      on: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, [])
        listeners.get(ev).push(fn)
        return () => {}
      },
      inject: (services, fn) => { cleanup = fn({ agentPresets: service }) },
      logger: { warn() {} },
    }
    const fireSettings = (ns) => { for (const f of listeners.get('settings/document-updated') || []) f(ns) }
    return { ctx, fireSettings, runCleanup: () => cleanup && cleanup() }
  }

  it('注册前按 list() 裁剪 writer，注册后异步 broken 诊断写 warn 并暴露 broken 状态', async () => {
    const warnings = []
    const seenDefs = []
    const service = {
      list: async () => [{ id: 'engineer' }, { id: 'writer', broken: 'writer disabled' }],
      register: async (def) => { seenDefs.push(def); return async () => {} },
      resolve: async () => ({ id: 'squad', broken: 'tool-subagent failed to load' }),
    }
    const { ctx } = registerCtx(service)
    const squad = createSquadMode({ ctx, warn: (m) => warnings.push(m), verifyDelayMs: 5 })
    await waitFor(() => squad.broken !== undefined)

    const subagent = seenDefs[0].plugins.find((p) => p.id === 'tool-subagent')
    assert.deepEqual(subagent.config.allowedAgentPresets, ['engineer', 'verifier'])
    assert.equal(squad.broken, 'tool-subagent failed to load')
    assert.ok(warnings.some((m) => m.includes('tool-subagent failed to load')))

    await squad.dispose()
  })

  it('注册时优先读取宿主 standard 文档；readDocument 失败时告警并回退快照', async () => {
    const seenDefs = []
    let reads = 0
    const service = {
      list: async () => [{ id: 'engineer' }],
      register: async (def) => { seenDefs.push(def); return async () => {} },
      readDocument: async (id) => {
        reads++
        assert.equal(id, 'standard')
        return { agentPreset: 'standard', content: ['- id: persona', '  name: "@deepseek-ai/dsh-persona"', '  config: { prefix: "HOST" }', '- id: live-host-row', '  name: "@deepseek-ai/dsh-live-host-row"', ''].join('\n') }
      },
    }
    const { ctx } = registerCtx(service)
    const squad = createSquadMode({ ctx, verifyDelayMs: 50 })
    await waitFor(() => seenDefs.length > 0)
    assert.equal(reads, 1)
    assert.ok(seenDefs[0].plugins.some((p) => p.id === 'live-host-row'), 'must derive from live standard document')
    await squad.dispose()

    const warnings = []
    const seenDefs2 = []
    const failing = {
      list: async () => [{ id: 'engineer' }],
      register: async (def) => { seenDefs2.push(def); return async () => {} },
      readDocument: async () => { throw new Error('readDocument unavailable') },
    }
    const { ctx: ctx2 } = registerCtx(failing)
    const squad2 = createSquadMode({ ctx: ctx2, warn: (m) => warnings.push(m), verifyDelayMs: 50 })
    await waitFor(() => warnings.some((m) => m.includes('回退内置快照')) && seenDefs2.length > 0)
    assert.ok(warnings.some((m) => m.includes('回退内置快照')))
    assert.ok(seenDefs2[0].plugins.some((p) => p.id === 'tool-schedule'), 'fallback snapshot must provide host standard rows')
    await squad2.dispose()
  })

  it('settings/document-updated 热改 squadModeEnabled 立即挂载与注销；迟到注册自动回收', async () => {
    let enabled = false
    const events = []
    let resolveReg
    const service = { list: async () => [{ id: 'engineer' }] }
    const { ctx, fireSettings } = registerCtx(service)
    const squad = createSquadMode({
      ctx,
      getLive: () => ({ squadModeEnabled: enabled }),
      registerOverride: async () => {
        await new Promise((r) => { resolveReg = r })
        return async () => { events.push('unregistered') }
      },
    })
    await tick()
    assert.equal(events.length, 0, 'disabled -> no register call yet')

    // 开启开关并触发 document-updated -> 触发异步 register
    enabled = true
    fireSettings(SETTINGS_NS)
    await tick()
    assert.ok(resolveReg, 'register invoked after hot enable')

    // 未 resolve 前立即关掉 -> 迟到 register 完成后自动 unregister
    enabled = false
    fireSettings(SETTINGS_NS)
    resolveReg()
    await tick()
    await tick()
    assert.deepEqual(events, ['unregistered'], 'late register must be rolled back on immediate disable')
    await squad.dispose()
  })

  it('register 重名异常只 warn 不抛出', async () => {
    const warnings = []
    const service = { list: async () => [] }
    const { ctx } = registerCtx(service)
    const squad = createSquadMode({
      ctx,
      registerOverride: async () => { throw new Error('Duplicate agent preset: squad') },
      warn: (m) => warnings.push(m),
      verifyDelayMs: 1,
    })
    await waitFor(() => warnings.length >= 2)
    assert.equal(warnings.length, 2, 'squad 与 verifier 两次注册各自独立告警，不互相吞掉')
    assert.match(warnings[0], /Duplicate agent preset: squad/)
    assert.match(warnings[1], /verifier/)
    await squad.dispose()
  })
})
