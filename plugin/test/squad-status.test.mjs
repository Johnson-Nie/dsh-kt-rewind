// test/squad-status.test.mjs — #46 成员状态行解析与完成 gating：三态、fail-open、hook 拦截恢复、supervisor 复查。
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMemberStatusLine, gateMemberCompletion } from '../lib/squad-status.mjs'
import { installSquadWorktrees } from '../lib/squad-worktree.mjs'
import { createSquadMonitor } from '../lib/squad-monitor.mjs'
import { memberContractText } from '../lib/squad-mode.mjs'

function memberEvents(text) {
  return { snapshotEvents: () => [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }] }
}

test('三态解析：done / partial / blocked 及 reason；无状态行返回 null', () => {
  assert.deepEqual(parseMemberStatusLine('[done] 全部通过'), { status: 'done', reason: '全部通过' })
  assert.deepEqual(parseMemberStatusLine('  [partial] 差回归\n细节'), { status: 'partial', reason: '差回归' })
  assert.deepEqual(parseMemberStatusLine('\uFEFF[blocked] 依赖缺失'), { status: 'blocked', reason: '依赖缺失' })
  assert.equal(parseMemberStatusLine('没有状态行的普通回答'), null)
  assert.equal(parseMemberStatusLine(''), null)
  assert.equal(parseMemberStatusLine(undefined), null)
})

test('无状态行 fail-open 视为完成；done 放行；partial/blocked 拦截并恢复 claim 前状态', () => {
  const failOpen = gateMemberCompletion({ answer: '普通回答' })
  assert.equal(failOpen.allow, true)
  assert.equal(failOpen.failOpen, true)
  assert.equal(gateMemberCompletion({ answer: '[done] ok' }).allow, true)
  for (const status of ['partial', 'blocked']) {
    const gate = gateMemberCompletion({ answer: `[${status}] 未完成原因` })
    assert.equal(gate.allow, false)
    assert.equal(gate.status, status)
    assert.equal(gate.reason, '未完成原因')
    assert.deepEqual(gate.restore, { status: 'pending', ownerId: null, ownerName: null })
  }
})

test('成员提示词告知状态行格式', () => {
  const text = memberContractText('/tmp/squad-state-test', '/tmp/kt-squad')
  assert.ok(text.includes('[done]'))
  assert.ok(text.includes('[partial]'))
  assert.ok(text.includes('[blocked]'))
  assert.ok(text.includes('状态行'))
})

test('hook 成员分支：partial/blocked 不关闭任务，经 updateTask/revision 恢复 claim 前状态；done 正常关闭', async () => {
  const handlers = new Map()
  const calls = []
  const rootAgent = {
    session: { header: { id: 'root-s', delegationDepth: 0 } },
    ctx: { get: () => ({ composedPreset: () => 'squad' }) },
  }
  const member = (text) => ({
    id: 'member-1',
    session: { header: { id: 'member-1', parentSession: 'root-s', delegationDepth: 1 }, ...memberEvents(text) },
    ctx: { get: () => ({ composedPreset: () => 'engineer' }) },
  })
  const teams = {
    updateTask: async (_caller, req) => { calls.push(req); return { id: req.id, status: 'pending', revision: (req.expectedRevision || 0) + 1 } },
  }
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) || []
      list.push(fn)
      handlers.set(name, list)
      return () => {}
    },
    inject(_deps, cb) { cb({ tools: { register() { return () => {} } } }) },
    get(service) {
      if (service === 'agentPresets') return { composedPreset: (a) => (a === rootAgent.ctx ? 'squad' : 'engineer') }
      if (service === 'agents') return { get: (id) => (id === 'root-s' ? rootAgent : undefined), list: () => [rootAgent] }
      if (service === 'agentTeams') return teams
      return undefined
    },
    effect() {},
  }
  const host = installSquadWorktrees({ ctx, dataDir: '/tmp/squad-status-test', warn: () => {} })
  try {
    const post = handlers.get('tools/post-execute')[0]
    const partialMember = member('[partial] 只完成了 2/3')
    const partialResult = { isError: false, value: { id: 'task-9', status: 'completed', revision: 5 }, content: [{ type: 'text', text: '{"id":"task-9","status":"completed"}' }] }
    const decision = await post(
      { name: 'team_task_update', agent: partialMember, arguments: { task_id: 'task-9', action: 'complete', expected_revision: 4 } },
      partialResult,
      async () => ({ kind: 'accept' }),
    )
    assert.equal(calls.length, 1)
    assert.equal(calls[0].action, 'reopen')
    assert.equal(calls[0].expectedRevision, 5)
    assert.equal(calls[0].id ?? calls[0].taskId, 'task-9')
    const note = (decision.content || []).map((b) => b.text).join('\n')
    assert.ok(note.includes('[squad-status]'))
    assert.ok(note.includes('partial'))

    // blocked 同样拦截
    const blockedMember = member('[blocked] 依赖不可用')
    await post(
      { name: 'team_task_update', agent: blockedMember, arguments: { task_id: 'task-9', action: 'complete' } },
      { ...partialResult, value: { id: 'task-9', status: 'completed', revision: 6 } },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(calls.length, 2)
    assert.equal(calls[1].expectedRevision, 6)

    // done 正常关闭：不调用 updateTask
    const doneMember = member('[done] 全部完成')
    const doneDecision = await post(
      { name: 'team_task_update', agent: doneMember, arguments: { task_id: 'task-9', action: 'complete' } },
      { ...partialResult, value: { id: 'task-9', status: 'completed', revision: 7 } },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(calls.length, 2)
    assert.equal(doneDecision.content, undefined)

    // 无状态行 fail-open：不拦截
    const plainMember = member('没有状态行的回报')
    await post(
      { name: 'team_task_update', agent: plainMember, arguments: { task_id: 'task-9', action: 'complete' } },
      { ...partialResult, value: { id: 'task-9', status: 'completed', revision: 8 } },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(calls.length, 2)
  } finally {
    host.dispose()
  }
})

function makeSupervisorFixture({ tasks = [], text = '[partial] 还差回归', warn } = {}) {
  const listeners = new Map()
  const nudges = []
  const nudgeMessages = []
  const updates = []
  const root = {
    id: 'root',
    name: 'lead',
    ctx: { tag: 'root' },
    options: { subagentDepth: 0 },
    session: { header: { id: 'root', agentPreset: 'squad', delegationDepth: 0 } },
    followup: async (message) => { nudgeMessages.push(message); nudges.push(message.content[0].text) },
  }
  const member = {
    id: 'member-2',
    name: 'worker',
    ctx: { tag: 'm' },
    options: { subagentDepth: 1 },
    session: { header: { id: 'member-2', parentSession: 'root', agentPreset: 'engineer', delegationDepth: 1 }, ...memberEvents(text) },
  }
  const setMemberText = (next) => {
    member.session = { header: member.session.header, ...memberEvents(next) }
  }
  const teams = {
    isEnabled: () => true,
    listTasks: async () => tasks,
    updateTask: async (caller, req) => {
      updates.push({ caller: caller.id, req })
      const task = tasks.find((t) => t.id === req.id)
      return { ...(task || {}), status: 'pending', revision: (req.expectedRevision || 0) + 1 }
    },
  }
  const ctx = {
    get(service) {
      if (service === 'agentTeams') return teams
      if (service === 'agentPresets') return { composedPreset: (a) => ({ id: a === root.ctx ? 'squad' : 'engineer' }) }
      if (service === 'agents') return { list: () => [root, member] }
      return undefined
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    logger: { warn() {} },
  }
  const warnings = []
  const monitor = createSquadMonitor({
    ctx,
    getLive: () => ({ squadModeEnabled: true, squadMonitorEnabled: true }),
    warn: warn || ((message) => warnings.push(message)),
  })
  const emitStatus = (status) => {
    const statusHandlers = listeners.get('agent/status') || []
    assert.ok(statusHandlers.length >= 1, 'monitor must listen agent/status')
    for (const fn of statusHandlers) fn({ agent: member, status })
  }
  return { root, member, tasks, nudges, nudgeMessages, updates, monitor, emitStatus, setMemberText, warnings }
}

test('supervisor 复查：成员 run 结束状态行 partial/blocked 时重开本次 run 新完成的任务并通知队长', async () => {
  const tasks = [{ id: 'task-5', status: 'pending', ownerId: 'member-2', ownerName: 'worker', revision: 2 }]
  const f = makeSupervisorFixture({ tasks })
  try {
    // run 开始：快照基线（此时 task-5 尚未完成）
    f.emitStatus('running')
    await new Promise((resolve) => setTimeout(resolve, 10))
    // run 期间成员把 task-5 标成 completed
    f.tasks[0].status = 'completed'
    f.tasks[0].revision = 3
    // run 结束：经 agent/status idle 事件触发复查
    f.emitStatus('idle')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(f.updates.length, 1)
    assert.equal(f.updates[0].req.action, 'reopen')
    assert.equal(f.updates[0].req.expectedRevision, 3)
    assert.equal(f.updates[0].req.id ?? f.updates[0].req.taskId, 'task-5')
    assert.ok(f.nudges.some((text) => text.includes('partial') && text.includes('task-5')))
    assert.ok(f.nudgeMessages.length >= 1)
    assert.notEqual(f.nudgeMessages[0].source?.kind, 'user', 'supervisor 通知不能被当成真实用户消息')
    assert.equal(f.nudgeMessages[0].source?.kind, 'plugin:kt-rewind-notice')

    // 直接调用复查函数：done 不回退
    f.setMemberText('[done] 完成')
    const result = await f.monitor.recheckMemberCompletion(f.member)
    assert.equal(result.status, 'done')
    assert.equal(f.updates.length, 1)
  } finally {
    await f.monitor.dispose()
  }
})

test('supervisor 复查只重开本次 run 新完成的任务：历史已完成保持 completed；run2 未完成不重开；无基线保守跳过', async () => {
  const tasks = []
  const f = makeSupervisorFixture({ tasks, text: '[done] 第一轮完成' })
  try {
    // run1：成员完成 task-3 并以 [done] 结束
    f.emitStatus('running')
    await new Promise((resolve) => setTimeout(resolve, 10))
    tasks.push({ id: 'task-3', status: 'completed', ownerId: 'member-2', ownerName: 'worker', revision: 1 })
    f.emitStatus('idle')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(f.updates.length, 0)
    assert.equal(tasks[0].status, 'completed')

    // run2：被派 task-7 且以 [blocked] 结束，task-7 未完成 → 不重开任何任务（task-3 保持 completed）
    f.setMemberText('[blocked] 依赖缺失')
    tasks.push({ id: 'task-7', status: 'in_progress', ownerId: 'member-2', ownerName: 'worker', revision: 1 })
    f.emitStatus('running')
    await new Promise((resolve) => setTimeout(resolve, 10))
    f.emitStatus('idle')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(f.updates.length, 0)
    assert.equal(tasks[0].status, 'completed')

    // run3：run 内完成 task-7 后以 [partial] 结束 → 只重开 task-7，不动 task-3
    f.setMemberText('[partial] 差回归')
    f.emitStatus('running')
    await new Promise((resolve) => setTimeout(resolve, 10))
    tasks.find((t) => t.id === 'task-7').status = 'completed'
    tasks.find((t) => t.id === 'task-7').revision = 2
    f.emitStatus('idle')
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(f.updates.length, 1)
    assert.equal(f.updates[0].req.id ?? f.updates[0].req.taskId, 'task-7')
    assert.equal(f.updates[0].req.action, 'reopen')
    assert.equal(f.updates[0].req.expectedRevision, 2)
    assert.equal(tasks[0].status, 'completed')

    // 无基线（monitor 首次见到的就是 idle）→ 不重开全部，保守跳过并 warn
    tasks.push({ id: 'task-8', status: 'completed', ownerId: 'member-2', ownerName: 'worker', revision: 1 })
    f.setMemberText('[partial] 无基线')
    const direct = await f.monitor.handleMemberRunEnd(f.member)
    assert.equal(direct.skipped, 'no-baseline')
    assert.deepEqual(direct.reverted, [])
    assert.equal(f.updates.length, 1)
    assert.ok(f.warnings.some((w) => w.includes('基线')))
  } finally {
    await f.monitor.dispose()
  }
})
