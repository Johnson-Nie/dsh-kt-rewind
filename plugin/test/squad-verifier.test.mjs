// test/squad-verifier.test.mjs — 小队独立验证员（verifier）：预设与工具执行层禁写、队长派单规则、
// 台账指纹复用不重跑、成员自验漏报由 verifier 独立发现并写回任务板（夹具端到端）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import {
  SQUAD_PRESET_ID,
  VERIFIER_PRESET_ID,
  buildSquadPersonaPrefix,
  buildSquadPresetDefinition,
} from '../lib/squad-preset.mjs'
import {
  VERIFIER_VERDICT_MARKER,
  buildTaskVerdictUpdate,
  buildVerifierPersonaPrefix,
  buildVerifierPresetDefinition,
  buildVerifierVerdict,
  executeShellCommand,
  planVerification,
  runVerification,
  upsertVerifierVerdict,
} from '../lib/squad-verifier.mjs'
import { apply as applyVerifierGate, SQUAD_VERIFIER_DENY_TOOLS } from '../lib/squad-verifier-gate.mjs'
import { readLedger, recordEntry } from '../lib/squad-ledger.mjs'
import { createSquadMode } from '../lib/squad-mode.mjs'

function tmpDir(prefix = 'squad-verifier-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function makeGitRepo() {
  const dir = tmpDir('squad-verifier-git-')
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 't@example.com'])
  git(dir, ['config', 'user.name', 't'])
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n')
  git(dir, ['add', 'README.md'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

function makeAgent({ preset = 'verifier', depth = 0, parentSession, withSystemPrompt = false, agentPresetHeader } = {}) {
  const sections = []
  const agentCtx = { presetTag: preset }
  const spService = withSystemPrompt ? { section: (s) => sections.push(s), getSectionOrder: () => 50 } : undefined
  if (spService) agentCtx.get = (svc) => (svc === 'systemPrompt' ? spService : undefined)
  return {
    ctx: agentCtx,
    options: { subagentDepth: depth },
    session: {
      header: {
        id: 's-' + Math.random().toString(36).slice(2),
        delegationDepth: depth,
        ...(agentPresetHeader ? { agentPreset: agentPresetHeader } : {}),
        ...(parentSession ? { parentSession } : {}),
      },
    },
    _sections: sections,
  }
}

// ---- 文档内的最小任务板夹具：CAS revision / blocked_by 就绪 / 消息 ----
function createBoard() {
  const tasks = new Map()
  const messages = []
  let seq = 0
  const state = (id) => {
    const t = tasks.get(id)
    if (!t) throw new Error(`unknown task: ${id}`)
    return t
  }
  const cas = (id, expected) => {
    const t = state(id)
    if (expected !== t.revision) throw new Error(`revision mismatch for ${id}: ${expected} != ${t.revision}`)
    t.revision += 1
    return t
  }
  return {
    messages,
    create({ subject, description = '', write_scopes = [], blocked_by = [] }) {
      const id = `task-${++seq}`
      tasks.set(id, { id, revision: 1, subject, description, write_scopes, blocked_by, status: 'pending', owner: null })
      return structuredClone(tasks.get(id))
    },
    get(id) {
      return structuredClone(state(id))
    },
    ready(id) {
      const t = state(id)
      return t.status === 'pending' && t.blocked_by.every((bid) => tasks.get(bid)?.status === 'completed')
    },
    claim(id, expected_revision, owner) {
      const t = cas(id, expected_revision)
      t.status = 'in_progress'
      t.owner = owner
      return structuredClone(t)
    },
    // 对应宿主 team_task_update 工具参数：{ task_id, action, expected_revision, description }
    update({ task_id, action, expected_revision, description }) {
      const t = cas(task_id, expected_revision)
      if (action === 'edit') t.description = description
      else if (action === 'complete') t.status = 'completed'
      else if (action === 'reopen') t.status = 'pending'
      else throw new Error(`unsupported action: ${action}`)
      return structuredClone(t)
    },
    send(message) {
      messages.push(message)
      return messages.length
    },
  }
}

describe('verifier 预设：只读工具面 + 执行层禁写', () => {
  it('从宿主 standard 预设派生只读验证员：tool-fs 禁 write/edit、去掉子代理、挂 verifier-gate', () => {
    const def = structuredClone(buildVerifierPresetDefinition())
    assert.equal(def.id, VERIFIER_PRESET_ID)
    assert.equal(def.id, 'verifier')
    assert.ok(def.name.includes('验证'))
    assert.ok(def.description.includes('只读'))

    const gate = def.plugins.find((p) => p.id === 'verifier-gate')
    assert.ok(gate, 'verifier 预设必须挂 verifier-gate 执行门禁')
    assert.equal(fs.existsSync(fileURLToPath(gate.name)), true)
    assert.deepEqual(gate.config.denyTools, [...SQUAD_VERIFIER_DENY_TOOLS])
    for (const tool of ['write', 'edit', 'apply_patch']) assert.ok(gate.config.denyTools.includes(tool))
    assert.equal(fs.readFileSync(new URL('../lib/squad-verifier-gate.mjs', import.meta.url), 'utf8').includes('tools/pre-execute'), true)
    assert.equal(fileURLToPath(gate.name), fileURLToPath(new URL('../lib/squad-verifier-gate.mjs', import.meta.url)))

    // 第一道防线：预设层让 tool-fs 不注册 write/edit（read / read_image 保留）
    const fsRow = def.plugins.find((p) => p.id === 'tool-fs')
    assert.deepEqual(fsRow.config, { ...fsRow.config, read: true, readImage: true, write: false, edit: false })
    assert.equal(fsRow.config.write, false)
    assert.equal(fsRow.config.edit, false)

    // 只读工具 + bash/pwsh 保留；派单/改配置/装插件/交付物等旁路禁用
    const ids = def.plugins.map((p) => p.id)
    for (const id of ['tool-bash', 'tool-pwsh', 'tool-fs-search', 'tool-skill', 'tool-web', 'progress-updates', 'skill-filesystem']) {
      const row = def.plugins.find((p) => p.id === id)
      assert.ok(row, `verifier must keep host standard row: ${id}`)
      assert.notEqual(row.disabled, true)
    }
    assert.equal(ids.includes('tool-subagent-fork'), false, 'fork row must be removed from verifier preset')
    for (const id of ['tool-subagent', 'tool-subagent-control', 'tool-cordis', 'tool-plugin-manager', 'tool-plugin-market', 'present', 'tool-document']) {
      assert.equal(def.plugins.find((p) => p.id === id)?.disabled, true, `verifier must disable side-door row: ${id}`)
    }

    const prefix = def.plugins.find((p) => p.id === 'persona').config.prefix
    assert.equal(prefix, buildVerifierPersonaPrefix())
    assert.ok(prefix.includes('独立验证员'))
    assert.ok(prefix.includes('工具执行层被拒绝'))
    assert.ok(prefix.includes('reusable=true'))
    assert.ok(prefix.includes('不重跑'))
    assert.ok(prefix.includes('--actor verifier'))
    assert.ok(prefix.includes('覆盖范围不得小于原记录'))
    assert.ok(prefix.includes('当前 check 不带 --scope（全仓）或 scope 不同一律不复用'))
    assert.ok(prefix.includes('记录不带 --scope（全仓）的可被无 scope 或带 scope 的 check 复用'))
    assert.ok(prefix.includes('team_task_update'))
    assert.ok(prefix.includes('send_message'))
    assert.ok(prefix.includes('由队长转派原实现成员返工'))
    assert.equal(prefix.includes('HOST PERSONA'), false)

    // 宿主新增的 standard 行被保留（从活文档派生）
    const hostDoc = [
      '- id: persona',
      '  name: "@deepseek-ai/dsh-persona"',
      '  config:',
      '    prefix: "HOST PERSONA"',
      '- id: tool-fs',
      '  name: "@deepseek-ai/dsh-tool-fs"',
      '- id: tool-bash',
      '  name: "@deepseek-ai/dsh-tool-bash"',
      '- id: tool-subagent',
      '  name: "@deepseek-ai/dsh-tool-subagent"',
      '- id: verifier-live-host-row',
      '  name: "@deepseek-ai/dsh-live-host-row"',
      '',
    ].join('\n')
    const derived = buildVerifierPresetDefinition({ standardDocument: hostDoc })
    assert.ok(derived.plugins.some((p) => p.id === 'verifier-live-host-row'))
    assert.equal(derived.plugins.find((p) => p.id === 'tool-fs').config.write, false)
    assert.equal(derived.plugins.find((p) => p.id === 'persona').config.prefix.includes('HOST PERSONA'), false)
  })

  it('真实 Cordis waterfall + dsh-scope：verifier 作用域内 write/edit/apply_patch 在执行层被拒绝，bash/read/任务板放行', async () => {
    const root = new Context()
    const presetMap = new Map()
    root.provide('agentPresets', { composedPreset: (c) => presetMap.get(c) })
    root.provide('agents', { list: () => [] })

    const verifierKey = {}
    const verifierScope = createScope(root, verifierKey)
    applyVerifierGate(verifierScope.ctx, {})

    const agentKey = {}
    const agentScope = createScope(root, agentKey, { parent: verifierKey })
    const verifier = makeAgent({ preset: 'verifier', depth: 1, agentPresetHeader: 'verifier' })
    verifier.ctx = agentScope.ctx
    presetMap.set(agentScope.ctx, 'verifier')

    // 普通 engineer 子代理的作用域与 verifier 无关：门禁不得误伤
    const engKey = {}
    const engScope = createScope(root, engKey)
    const engAgentKey = {}
    const engAgentScope = createScope(root, engAgentKey, { parent: engKey })
    const engineer = makeAgent({ preset: 'engineer', depth: 1, agentPresetHeader: 'engineer' })
    engineer.ctx = engAgentScope.ctx
    presetMap.set(engAgentScope.ctx, 'engineer')

    const toolsService = {}
    const runTool = async (key, toolName, agent) => {
      const carrier = scopeTarget(toolsService, key)
      return root.waterfall(carrier, 'tools/pre-execute', { name: toolName, agent }, () => Promise.resolve({ kind: 'allow' }))
    }

    for (const tool of ['write', 'edit', 'apply_patch', 'subagent', 'subagent_fork']) {
      const res = await runTool(agentKey, tool, verifier)
      assert.equal(res.kind, 'deny', `${tool} must be denied for verifier at tools/pre-execute`)
      assert.match(res.reason, /Verifier 只读门禁/)
    }
    for (const tool of ['read', 'read_image', 'grep', 'glob', 'bash', 'pwsh', 'team_task_get', 'team_task_update', 'team_task_list', 'send_message']) {
      assert.equal((await runTool(agentKey, tool, verifier)).kind, 'allow', `${tool} must be allowed for verifier`)
    }
    assert.equal((await runTool(engAgentKey, 'write', engineer)).kind, 'allow', 'non-verifier agent must not be blocked by verifier gate')

    await verifierScope.dispose()
    await agentScope.dispose()
    await engScope.dispose()
    await engAgentScope.dispose()
    await root.stop?.()
  })
})

describe('队长 persona：每 2–4 个写任务配一个 blocked_by 写任务的 verifier 任务', () => {
  it('squad persona 写明 verifier 派单规则、结论写回与返工转派，allowedAgentPresets 含 verifier', () => {
    const prefix = buildSquadPersonaPrefix()
    assert.ok(prefix.includes('每 2–4 个写任务配一个 verifier 任务'))
    assert.ok(prefix.includes('`blocked_by` 填对应写任务 id'))
    assert.ok(prefix.includes('`agent_preset` 选 `verifier`'))
    assert.ok(prefix.includes('工具执行层禁写'))
    assert.ok(prefix.includes('先查台账'))
    assert.ok(prefix.includes('同指纹绿记录直接引用不重跑'))
    assert.ok(prefix.includes('「Verifier 结论」'))
    assert.ok(prefix.includes('`reopen` 原写任务'))
    assert.ok(prefix.includes('转派原实现成员返工'))
    assert.ok(prefix.includes('verifier 只报问题、不改代码'))

    const def = buildSquadPresetDefinition()
    const subagent = def.plugins.find((p) => p.id === 'tool-subagent')
    assert.deepEqual(subagent.config.allowedAgentPresets, ['engineer', 'writer', 'verifier'])
    assert.ok(def.plugins.find((p) => p.id === 'persona').config.prefix.includes('`agent_preset` 选 `verifier`'))

    const trimmed = buildSquadPresetDefinition({ availableSubagentPresets: ['engineer'] })
    assert.deepEqual(trimmed.plugins.find((p) => p.id === 'tool-subagent').config.allowedAgentPresets, ['engineer'])
    assert.equal(trimmed.plugins.find((p) => p.id === 'persona').config.prefix.includes('`agent_preset` 选 `verifier`'), false)
  })

  it('createSquadMode 同批注册 squad 与 verifier 预设，verifier 名册显式补入 allowedAgentPresets', async () => {
    const seenDefs = []
    const events = []
    const service = {
      list: async () => [{ id: 'engineer' }],
      register: async (def) => { seenDefs.push(def); return async () => { events.push(`unregistered:${def.id}`) } },
    }
    const cleanups = []
    const ctx = {
      get: () => undefined,
      on: () => () => {},
      inject: (services, fn) => { cleanups.push(fn({ agentPresets: service })) },
      logger: { warn() {} },
    }
    const squad = createSquadMode({ ctx, verifyDelayMs: 50 })
    await tick()
    await tick()
    assert.deepEqual(seenDefs.map((d) => d.id), ['writer', VERIFIER_PRESET_ID, SQUAD_PRESET_ID], '宿主已有 engineer 沿用；缺失的 writer/verifier 先注册，最后 squad')
    const squadDef = seenDefs.find((d) => d.id === SQUAD_PRESET_ID)
    assert.deepEqual(squadDef.plugins.find((p) => p.id === 'tool-subagent').config.allowedAgentPresets, ['engineer', 'writer', 'verifier'])
    assert.equal(squad.isRegistered, true)

    await squad.dispose()
    assert.deepEqual(events.sort(), ['unregistered:squad', 'unregistered:verifier', 'unregistered:writer'])
    for (const cleanup of cleanups) cleanup()
  })

  it('Host 注入：squad 下的 verifier 子代理只拿验证员契约；独立 verifier 根会话同样注入并开启 Team 模式', async () => {
    const presetMap = new Map()
    const dataDir = tmpDir('squad-verifier-state-')
    const teamCalls = []
    const enabledTeams = new WeakSet()
    const agentsRef = []
    const events = new Map()
    const hostCtx = {
      get: (svc) => {
        if (svc === 'agentPresets') return { composedPreset: (c) => presetMap.get(c) }
        if (svc === 'agents') return { list: () => agentsRef }
        if (svc === 'agentTeams') {
          return {
            isEnabled: (agent) => enabledTeams.has(agent),
            setEnabled: async (agent, enabled) => { teamCalls.push([agent, enabled]); if (enabled) enabledTeams.add(agent) },
          }
        }
        return undefined
      },
      on: (event, fn) => {
        if (!events.has(event)) events.set(event, [])
        events.get(event).push(fn)
        return () => {}
      },
      inject() {},
      logger: { warn() {} },
    }
    const mode = createSquadMode({ ctx: hostCtx, dataDir })
    const emitCreated = (agent) => { for (const fn of events.get('agent/created') || []) fn({ agent }) }

    const lead = makeAgent({ preset: 'squad', depth: 0, withSystemPrompt: true, agentPresetHeader: 'squad' })
    presetMap.set(lead.ctx, 'squad')
    const verifierChild = makeAgent({ preset: 'verifier', depth: 1, parentSession: lead.session.header.id, withSystemPrompt: true, agentPresetHeader: 'verifier' })
    presetMap.set(verifierChild.ctx, 'verifier')
    agentsRef.push(lead, verifierChild)
    emitCreated(lead)
    emitCreated(verifierChild)
    await new Promise((resolve) => setTimeout(resolve, 0))

    assert.deepEqual(verifierChild._sections.map((s) => s.name), ['squad:verifier'], 'verifier 只拿验证员契约，不覆写人设、不注入成员契约')
    const contract = verifierChild._sections[0].text
    assert.ok(contract.includes(path.join(dataDir, 'squad', lead.session.header.id, 'ledger.jsonl')))
    assert.ok(contract.includes('--actor verifier'))
    assert.ok(contract.includes('reusable=true'))
    assert.ok(contract.includes('覆盖范围不得小于原记录'))
    assert.ok(contract.includes('同一 canonical scope 的 check 复用'))
    assert.ok(contract.includes('当前 check 不带 --scope 或 scope 不同一律不复用'))
    assert.ok(contract.includes('write/edit/apply_patch'))
    assert.ok(contract.includes('team_task_update'))
    assert.ok(contract.includes('send_message'))

    const rootVerifier = makeAgent({ preset: 'verifier', depth: 0, withSystemPrompt: true, agentPresetHeader: 'verifier' })
    presetMap.set(rootVerifier.ctx, 'verifier')
    emitCreated(rootVerifier)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(rootVerifier._sections.map((s) => s.name), ['squad:verifier'])
    assert.equal(fs.existsSync(path.join(dataDir, 'squad', rootVerifier.session.header.id)), true)
    assert.ok(teamCalls.some(([agent, enabled]) => agent === rootVerifier && enabled === true), '独立 verifier 根会话开启 Team 模式以使用任务板')
    await mode.dispose()
  })

  it('verifier 预设注册冲突只告警，不影响已注册的 squad', async () => {
    const warnings = []
    const registered = []
    const service = {
      list: async () => [{ id: 'engineer' }],
      register: async (def) => {
        if (def.id === VERIFIER_PRESET_ID) throw new Error('Duplicate agent preset: verifier')
        registered.push(def.id)
        return async () => {}
      },
    }
    let cleanup
    const ctx = {
      get: () => undefined,
      on: () => () => {},
      inject: (services, fn) => { cleanup = fn({ agentPresets: service }) },
      logger: { warn() {} },
    }
    const squad = createSquadMode({ ctx, warn: (m) => warnings.push(m), verifyDelayMs: 50 })
    await tick()
    await tick()
    assert.deepEqual(registered, ['writer', 'squad'], 'verifier 注册失败被排除，writer 与 squad 仍成功注册')
    assert.ok(warnings.some((m) => m.includes('verifier') && m.includes('Duplicate agent preset: verifier')))
    assert.equal(squad.isRegistered, true)
    await squad.dispose()
    cleanup?.()
  })

  it('upsertVerifierVerdict 幂等替换旧结论块（复验不累积多份）', () => {
    const base = '## 目标\n实现 average\n\n## 验收标准\n空数组返回 0'
    const first = upsertVerifierVerdict(base, `${VERIFIER_VERDICT_MARKER}：不通过（发现 1 个问题）\n- 问题清单：\n  1. [P1] 空数组`)
    assert.equal(first.split(VERIFIER_VERDICT_MARKER).length - 1, 1)
    assert.ok(first.startsWith(base))
    const second = upsertVerifierVerdict(first, `${VERIFIER_VERDICT_MARKER}：通过\n- 问题清单：无`)
    assert.equal(second.split(VERIFIER_VERDICT_MARKER).length - 1, 1)
    assert.ok(second.includes('：通过'))
    assert.equal(second.includes('不通过'), false)
    assert.ok(second.startsWith(base))
  })
})

describe('台账指纹命中不重跑，引用绿记录；指纹变化才真跑', () => {
  it('runVerification：同指纹绿记录只引用（execute 不被调用），无绿记录的命令真跑并记 actor=verifier', async () => {
    const repo = makeGitRepo()
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const memberCmd = 'node --test member.test.mjs'
    const independentCmd = 'node -e "process.stdout.write(\'edge ok\')"'
    const green = recordEntry({ ledger, cwd: repo, task: 'task-w', command: memberCmd, exitCode: 0, actor: 'engineer-alice' })

    const executed = []
    const execute = async (command) => {
      executed.push(command)
      if (command === independentCmd) return { exitCode: 0, stdout: 'edge ok', stderr: '' }
      throw new Error(`green record command must not be executed: ${command}`)
    }
    const { results } = await runVerification({ ledger, cwd: repo, task: 'task-v', commands: [memberCmd, independentCmd], execute })
    assert.equal(results.length, 2)

    assert.equal(results[0].action, 'cite')
    assert.equal(results[0].ran, false)
    assert.equal(results[0].entry.id, green.id)
    assert.equal(results[0].entry.fingerprint, green.fingerprint)

    assert.equal(results[1].action, 'run')
    assert.equal(results[1].ran, true)
    assert.equal(results[1].exitCode, 0)
    assert.equal(results[1].entry.actor, 'verifier')
    assert.equal(results[1].entry.task, 'task-v')
    assert.deepEqual(executed, [independentCmd], '台账命中的命令不得重跑，只真跑无绿记录的命令')
    assert.equal(readLedger(ledger).length, 2)

    const verdict = buildVerifierVerdict({ taskId: 'task-v', results })
    assert.ok(verdict.includes(`${VERIFIER_VERDICT_MARKER}：通过`))
    assert.ok(verdict.includes('引用绿记录（台账指纹命中，未重跑）：1 条'))
    assert.ok(verdict.includes(`台账 \`${green.id}\``))
    assert.ok(verdict.includes(green.fingerprint))
    assert.ok(verdict.includes('原执行者：engineer-alice'))
    assert.ok(verdict.includes(`台账 \`${results[1].entry.id}\``))

    // 代码变了（未跟踪文件内容变化）→ 指纹变化 → 同命令必须真跑
    fs.writeFileSync(path.join(repo, 'calc.mjs'), 'export const x = 1\n')
    const plan = planVerification({ ledger, cwd: repo, commands: [memberCmd, independentCmd] })
    assert.equal(plan[0].action, 'run')
    assert.equal(plan[0].reusable, false)
    assert.equal(plan[0].cited, null)
    assert.notEqual(plan[0].currentFingerprint, green.fingerprint)
    assert.equal(plan[1].action, 'run', '无绿记录的命令即使指纹变化也仍是真跑')

    const executed2 = []
    const { results: rerun } = await runVerification({
      ledger,
      cwd: repo,
      task: 'task-v2',
      commands: [memberCmd],
      execute: async (command) => { executed2.push(command); return { exitCode: 0, stdout: 'ok', stderr: '' } },
    })
    assert.deepEqual(executed2, [memberCmd], '指纹变化后同命令必须真跑，不能复用旧绿记录')
    assert.equal(rerun[0].ran, true)
    assert.notEqual(rerun[0].entry.fingerprint, green.fingerprint)
    assert.equal(rerun[0].entry.actor, 'verifier')

    // 红记录不复用：失败命令不会被当作绿记录引用
    recordEntry({ ledger, cwd: repo, task: 'task-v2', command: 'node --test red.test.mjs', exitCode: 1, actor: 'verifier' })
    assert.equal(planVerification({ ledger, cwd: repo, commands: ['node --test red.test.mjs'] })[0].action, 'run')
  })

  it('verifier 台账复用按 scope 覆盖：窄记录只在同 scope 命中，无 scope 检查不复用；scope 外改动后无 scope 必须真跑；全仓记录可被窄检查引用', async () => {
    const repo = makeGitRepo()
    fs.mkdirSync(path.join(repo, 'src'))
    fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1\n')
    fs.writeFileSync(path.join(repo, 'outside.js'), 'export const outside = 1\n')
    git(repo, ['add', 'src/a.js', 'outside.js'])
    git(repo, ['commit', '-qm', 'add scoped fixture'])
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const cmd = 'node --test member.test.mjs'
    const narrow = recordEntry({ ledger, cwd: repo, task: 'task-w', command: cmd, exitCode: 0, scope: ['src'], actor: 'engineer-alice' })
    assert.deepEqual(narrow.scope, ['src'])

    // 同 scope 的 verifier 检查：直接引用窄绿记录，不重跑
    const sameScope = planVerification({ ledger, cwd: repo, commands: [{ command: cmd, scope: ['src'] }] })
    assert.equal(sameScope[0].action, 'cite')
    assert.equal(sameScope[0].cited.id, narrow.id)
    // 契约写法漏带 --scope（全仓无 scope 检查）：不复用窄记录，必须真跑
    const noScope = planVerification({ ledger, cwd: repo, commands: [cmd] })
    assert.equal(noScope[0].action, 'run', '无 scope 当前检查不复用窄 scope 记录（即使工作区未变）')
    assert.equal(noScope[0].cited, null)

    const executed = []
    const { results } = await runVerification({
      ledger,
      cwd: repo,
      task: 'task-v',
      commands: [{ command: cmd, scope: ['src'] }, cmd],
      execute: async (command) => { executed.push(command); return { exitCode: 0, stdout: 'ok', stderr: '' } },
    })
    assert.deepEqual(executed, [cmd], '同 scope 检查引用窄记录不执行；无 scope 检查必须真跑一次')
    assert.equal(results[0].ran, false)
    assert.equal(results[0].entry.id, narrow.id)
    assert.equal(results[1].ran, true)
    assert.equal(results[1].entry.actor, 'verifier')
    assert.deepEqual(results[1].entry.scope, [])
    const fullGreen = results[1].entry

    // scope 外文件被改坏：同 scope 的窄检查仍可引用窄绿记录；无 scope 检查既不能复用窄记录，也不能复用已失效的全仓记录
    fs.writeFileSync(path.join(repo, 'outside.js'), 'export const outside = BROKEN\n')
    const stillNarrow = planVerification({ ledger, cwd: repo, commands: [{ command: cmd, scope: ['src'] }] })
    assert.equal(stillNarrow[0].action, 'cite')
    assert.equal(stillNarrow[0].cited.id, narrow.id, '窄 scope 内未变，同 scope 检查仍命中窄记录')
    const noScopeAfter = planVerification({ ledger, cwd: repo, commands: [cmd] })
    assert.equal(noScopeAfter[0].action, 'run', 'scope 外改动后无 scope 检查必须真跑，假绿不得进入结论')
    assert.equal(noScopeAfter[0].cited, null)

    // 全仓重新真跑并记绿后：窄 scope 的当前检查可引用覆盖更广的全仓记录
    const { results: fullRerun } = await runVerification({
      ledger,
      cwd: repo,
      task: 'task-v2',
      commands: [cmd],
      execute: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    })
    assert.equal(fullRerun[0].ran, true)
    const freshFull = fullRerun[0].entry
    assert.deepEqual(freshFull.scope, [])
    assert.notEqual(freshFull.id, fullGreen.id)
    const narrowCitesFull = planVerification({ ledger, cwd: repo, commands: [{ command: cmd, scope: ['src'] }] })
    assert.equal(narrowCitesFull[0].action, 'cite', '全仓绿记录覆盖更广，可被带 scope 的当前检查引用')
    assert.equal(narrowCitesFull[0].cited.id, freshFull.id)
    assert.deepEqual(narrowCitesFull[0].cited.scope, [])
  })
})

describe('成员自验漏报缺陷：verifier 独立发现、写回任务板、队长转派原成员返工', () => {
  it('端到端夹具：成员测试绿但空数组边界缺陷被独立检查抓住；verifier 不改代码；修复后复验通过', async () => {
    const repo = makeGitRepo()
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const board = createBoard()
    const memberCmd = 'node --test member.test.mjs'
    const independentCmd = [
      'node --input-type=module -e "',
      "const { average } = await import('./calc.mjs'); ",
      "const v = average([]); ",
      "if (v !== 0) { console.error('average([]) = ' + v + ', expected 0'); process.exit(1) }",
      '"',
    ].join('')

    // 队长建单：写任务 + 绑定 blocked_by 的 verifier 任务
    const writeTask = board.create({
      subject: '实现 average(values)',
      description: '## 目标\n实现 average(values) 求平均\n\n## 验收标准\n- 正常输入返回算术平均\n- 空数组返回 0（边界不得抛错或返回 NaN）\n- 单测通过',
      write_scopes: ['calc.mjs', 'member.test.mjs'],
    })
    const verifyTask = board.create({
      subject: '独立验证：average',
      description: `验证 ${writeTask.id}：验收标准两条边界（正常输入 + 空数组返回 0）；独立检查命令：${independentCmd}`,
      blocked_by: [writeTask.id],
    })
    assert.equal(board.ready(verifyTask.id), false, 'blocked_by 写任务未完成前 verifier 任务不可认领')

    // 成员实现 + 只测正常路径的单测（自验漏报空数组缺陷）
    const calcSource = ['export function average(values) {', '  return values.reduce((a, b) => a + b, 0) / values.length', '}', ''].join('\n')
    fs.writeFileSync(path.join(repo, 'calc.mjs'), calcSource)
    fs.writeFileSync(path.join(repo, 'member.test.mjs'), [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import { average } from './calc.mjs'",
      '',
      "test('average of [1,2,3]', () => {",
      '  assert.equal(average([1, 2, 3]), 2)',
      '})',
      '',
    ].join('\n'))
    const claimedWrite = board.claim(writeTask.id, writeTask.revision, 'engineer-alice')
    const memberRun = await executeShellCommand(memberCmd, { cwd: repo })
    assert.equal(memberRun.exitCode, 0, '成员自验绿：正常路径单测通过')
    const memberGreen = recordEntry({ ledger, cwd: repo, task: writeTask.id, command: memberCmd, exitCode: 0, actor: 'engineer-alice' })
    const memberEvidence = [
      '### 证据',
      `- 改动文件：calc.mjs（新增实现）、member.test.mjs（新增单测）`,
      `- 验证：\`${memberCmd}\` → exit 0，指纹 \`${memberGreen.fingerprint}\`，台账 \`${memberGreen.id}\``,
      '- 遗留风险：无',
    ].join('\n')
    board.update({ task_id: writeTask.id, action: 'edit', expected_revision: claimedWrite.revision, description: `${writeTask.description}\n\n${memberEvidence}` })
    board.update({ task_id: writeTask.id, action: 'complete', expected_revision: claimedWrite.revision + 1 })
    assert.equal(board.get(writeTask.id).status, 'completed')
    assert.equal(board.ready(verifyTask.id), true, '写任务完成后 verifier 任务就绪')

    // verifier 认领（按 verifier 身份），先查台账再决定是否真跑
    const claimedVerify = board.claim(verifyTask.id, verifyTask.revision, 'verifier')
    const plan = planVerification({ ledger, cwd: repo, commands: [memberCmd, independentCmd] })
    assert.equal(plan[0].action, 'cite', '成员已有同指纹绿记录：成员单测直接引用，不重跑')
    assert.equal(plan[0].cited.id, memberGreen.id)
    assert.equal(plan[1].action, 'run', '独立边界检查无绿记录：必须真跑')

    const executed = []
    const { results } = await runVerification({
      ledger,
      cwd: repo,
      task: verifyTask.id,
      commands: [memberCmd, independentCmd],
      execute: async (command) => {
        executed.push(command)
        return executeShellCommand(command, { cwd: repo })
      },
    })
    assert.deepEqual(executed, [independentCmd], 'verifier 不重跑成员已绿的命令，只跑独立检查')
    assert.equal(results[0].ran, false)
    assert.equal(results[0].entry.id, memberGreen.id)
    assert.equal(results[1].ran, true)
    assert.equal(results[1].exitCode, 1, '独立边界检查抓出 average([]) 缺陷')
    assert.match(results[1].stderr, /average\(\[\]\) = NaN, expected 0/)
    const redEntry = results[1].entry
    assert.equal(redEntry.exitCode, 1)
    assert.equal(redEntry.actor, 'verifier')
    assert.equal(redEntry.task, verifyTask.id)

    // 成员自验漏报被独立发现：结论不通过 + 问题清单写回任务板
    const repoBeforeVerdict = fs.readFileSync(path.join(repo, 'calc.mjs'), 'utf8')
    const verdict = buildVerifierVerdict({
      taskId: verifyTask.id,
      results,
      issues: [{
        severity: 'P1',
        summary: '空数组边界漏报：average([]) 返回 NaN，验收标准要求返回 0；成员单测只覆盖正常路径 [1,2,3]',
        expected: '0',
        actual: 'NaN',
        evidence: `独立检查退出码 1：${results[1].stderr.trim()}`,
        command: independentCmd,
      }],
    })
    assert.ok(verdict.includes(`${VERIFIER_VERDICT_MARKER}：不通过（发现 1 个问题`))
    assert.ok(verdict.includes('引用绿记录（台账指纹命中，未重跑）：1 条'))
    assert.ok(verdict.includes(`台账 \`${memberGreen.id}\``))
    assert.ok(verdict.includes('原执行者：engineer-alice'))
    assert.ok(verdict.includes(`台账 \`${redEntry.id}\``))
    assert.ok(verdict.includes('[P1] 空数组边界漏报'))
    assert.ok(verdict.includes('期望 0 / 实际 NaN'))
    assert.ok(verdict.includes('复现命令'))
    assert.ok(verdict.includes(memberCmd) && verdict.includes(independentCmd))

    const editPayload = buildTaskVerdictUpdate(board.get(verifyTask.id), verdict)
    assert.equal(editPayload.task_id, verifyTask.id)
    assert.equal(editPayload.action, 'edit')
    assert.equal(editPayload.expected_revision, claimedVerify.revision)
    assert.equal(editPayload.description.includes(`${VERIFIER_VERDICT_MARKER}：不通过`), true)
    assert.equal(editPayload.description.includes(writeTask.id), true, '写回结论时保留原任务目标/验收标准')
    board.update(editPayload)
    const afterEdit = board.get(verifyTask.id)
    assert.equal(afterEdit.revision, claimedVerify.revision + 1)
    board.update({ task_id: verifyTask.id, action: 'complete', expected_revision: afterEdit.revision })
    assert.equal(board.get(verifyTask.id).status, 'completed')
    board.send({ from: 'verifier', to: 'lead', text: `${verifyTask.id} 独立验证不通过：1 个问题（P1 average([]) 返回 NaN），问题清单与证据见任务描述「${VERIFIER_VERDICT_MARKER}」` })
    assert.equal(board.messages.length, 1)
    assert.equal(board.messages[0].to, 'lead')
    assert.ok(board.messages[0].text.includes('不通过'))

    // verifier 不直接改代码：仓库文件在验证前后完全一致，也没有新增文件
    assert.equal(fs.readFileSync(path.join(repo, 'calc.mjs'), 'utf8'), repoBeforeVerdict)
    const filesAfterVerify = fs.readdirSync(repo).filter((f) => f !== '.git').sort()
    assert.deepEqual(filesAfterVerify, ['README.md', 'calc.mjs', 'member.test.mjs'])
    const ledgerAfterVerify = readLedger(ledger)
    assert.equal(ledgerAfterVerify.length, 2, '台账只有成员绿记录与 verifier 红记录两条')

    // 队长收到不通过：reopen 原写任务并转派原实现成员（verifier 不直接指挥原成员）
    const leadEdit = board.get(writeTask.id)
    board.update({ task_id: writeTask.id, action: 'reopen', expected_revision: leadEdit.revision })
    assert.notEqual(board.get(writeTask.id).status, 'completed')
    assert.equal(board.get(writeTask.id).owner, 'engineer-alice', '返工仍归原实现成员')
    board.send({ from: 'lead', to: 'engineer-alice', text: `${writeTask.id} 返工：${verifyTask.id} 的 Verifier 结论不通过（P1 空数组边界），请修复后重跑并更新证据` })
    assert.equal(board.messages.length, 2)
    assert.equal(board.messages[1].to, 'engineer-alice')
    assert.equal(board.messages.some((m) => m.from === 'verifier' && m.to === 'engineer-alice'), false, 'verifier 只通知队长，问题由队长转派')

    // 修复 → 指纹变化 → 复验只重跑受影响命令并重新记账；旧结论被新结论替换
    const fixedSource = [
      'export function average(values) {',
      '  if (values.length === 0) return 0',
      '  return values.reduce((a, b) => a + b, 0) / values.length',
      '}',
      '',
    ].join('\n')
    fs.writeFileSync(path.join(repo, 'calc.mjs'), fixedSource)
    const fixedClaim = board.claim(writeTask.id, board.get(writeTask.id).revision, 'engineer-alice')
    const memberRerun = await executeShellCommand(memberCmd, { cwd: repo })
    assert.equal(memberRerun.exitCode, 0)
    const memberFixedGreen = recordEntry({ ledger, cwd: repo, task: writeTask.id, command: memberCmd, exitCode: 0, actor: 'engineer-alice' })
    board.update({ task_id: writeTask.id, action: 'edit', expected_revision: fixedClaim.revision, description: `${board.get(writeTask.id).description}\n\n### 返工证据\n- 修复空数组边界\n- \`${memberCmd}\` → exit 0，指纹 \`${memberFixedGreen.fingerprint}\`，台账 \`${memberFixedGreen.id}\`` })
    board.update({ task_id: writeTask.id, action: 'complete', expected_revision: fixedClaim.revision + 1 })

    const reverifyTask = board.create({ subject: '复验：average 空数组修复', description: `复验 ${writeTask.id}：重跑独立边界检查并复核`, blocked_by: [writeTask.id] })
    assert.equal(board.ready(reverifyTask.id), true)
    board.claim(reverifyTask.id, reverifyTask.revision, 'verifier')
    const reverifyPlan = planVerification({ ledger, cwd: repo, commands: [memberCmd, independentCmd] })
    assert.equal(reverifyPlan[0].action, 'cite', '成员返工时已重跑并记下同新指纹绿记录：直接引用新记录')
    assert.equal(reverifyPlan[0].cited.id, memberFixedGreen.id)
    assert.notEqual(reverifyPlan[0].cited.id, memberGreen.id)
    assert.equal(reverifyPlan[1].action, 'run', '独立检查红记录不可复用，且指纹变化，必须重跑')
    const reverifyExecuted = []
    const reverify = await runVerification({
      ledger,
      cwd: repo,
      task: reverifyTask.id,
      commands: [memberCmd, independentCmd],
      execute: async (command) => {
        reverifyExecuted.push(command)
        return executeShellCommand(command, { cwd: repo })
      },
    })
    assert.deepEqual(reverifyExecuted, [independentCmd], '复验只真跑受影响且无绿记录的独立检查')
    assert.equal(reverify.results[0].ran, false)
    assert.equal(reverify.results[0].exitCode, 0)
    assert.equal(reverify.results[1].exitCode, 0)
    assert.equal(reverify.results[0].entry.id, memberFixedGreen.id)
    assert.equal(reverify.results[1].entry.actor, 'verifier')
    const passVerdict = buildVerifierVerdict({ taskId: reverifyTask.id, results: reverify.results })
    assert.ok(passVerdict.includes(`${VERIFIER_VERDICT_MARKER}：通过`))
    assert.ok(passVerdict.includes('问题清单：无'))
    const passUpdate = buildTaskVerdictUpdate(board.get(reverifyTask.id), passVerdict)
    board.update(passUpdate)
    const passedTask = board.get(reverifyTask.id)
    assert.ok(passedTask.description.includes(`${VERIFIER_VERDICT_MARKER}：通过`))
    board.update({ task_id: reverifyTask.id, action: 'complete', expected_revision: passedTask.revision })
    board.send({ from: 'verifier', to: 'lead', text: `${reverifyTask.id} 独立验证通过：问题清单无，证据见任务描述「${VERIFIER_VERDICT_MARKER}」` })
    assert.equal(board.messages.at(-1).to, 'lead')
    assert.ok(board.messages.at(-1).text.includes('通过'))
  })
})
