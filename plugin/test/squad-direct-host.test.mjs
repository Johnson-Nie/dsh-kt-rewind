// test/squad-direct-host.test.mjs — Host tidyCall op squadDirectSend：直连成员成功留痕并刷新 board，失败/越权不写留痕。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mountPlugin, createLiveSession, settle } from './helpers/ctx-harness.mjs'
import { SQUAD_RECORD_TYPE } from '../lib/constants.mjs'
import { listUndelivered } from '../lib/squad-steer-ledger.mjs'

async function setup(overrides = {}) {
  const live = {
    root: null,
    target: null,
    otherRoot: null,
    foreignTarget: null,
    promptCalls: [],
    promptImpl: overrides.promptImpl || (async () => ({ messageId: 'msg-1' })),
    tasks: overrides.tasks || [{
      id: 'task-1', revision: 1, subject: '写三栏面板', description: '初始描述', status: 'in_progress',
      ownerId: 'child-a', ownerName: '小北', blockedBy: [], writeScopes: [],
    }],
    listAgents: [],
    updates: [],
  }
  const agentOf = (session) => ({ id: session.id, session })
  const agents = {
    get(id) { return [live.root, live.target, live.otherRoot, live.foreignTarget].find(a => a && a.id === id) },
    list() { return [live.root, live.target, live.otherRoot, live.foreignTarget].filter(Boolean) },
  }
  const subagents = {
    prompt: async (request, signal) => {
      live.promptCalls.push({ request, signal })
      return await live.promptImpl(request)
    },
  }
  const agentTeams = {
    listTasks: async (rootAgent) => {
      live.listAgents.push(rootAgent.id)
      if (overrides.listTasks) return await overrides.listTasks(rootAgent, live.tasks)
      return live.tasks
    },
    updateTask: async (rootAgent, patch) => {
      live.updates.push({ rootAgentId: rootAgent.id, patch })
      if (overrides.updateTask) return await overrides.updateTask(rootAgent, patch, live)
      const task = live.tasks.find(item => item.id === patch.id)
      const updated = { ...task, revision: (task.revision || 1) + 1, description: patch.description }
      live.tasks = live.tasks.map(item => item.id === updated.id ? updated : item)
      live.root.session.append('team/task', { task: updated })
      return updated
    },
  }
  const app = await mountPlugin({ services: { agents, subagents, agentTeams } })
  live.root = agentOf(await createLiveSession(app.root, 'root-squad', { cwd: '/work/proj', agentPreset: 'squad' }))
  live.target = agentOf(await createLiveSession(app.root, 'child-a', { cwd: '/work/proj', parentSession: 'root-squad', agentPreset: 'executor' }))
  live.otherRoot = agentOf(await createLiveSession(app.root, 'root-other', { cwd: '/work/proj', agentPreset: 'squad' }))
  live.foreignTarget = agentOf(await createLiveSession(app.root, 'child-foreign', { cwd: '/work/proj', parentSession: 'root-other', agentPreset: 'executor' }))
  const remote = app.root.get('ktRewind')
  const call = async (op) => await remote.tidyCall(JSON.stringify(op))
  return { app, live, call }
}

function inner(result) {
  assert.equal(result.ok, true, result.error || 'tidyCall failed')
  return JSON.parse(result.json)
}

function boardRecords(rootSession) {
  return rootSession.snapshotEvents().filter(event => event.type === SQUAD_RECORD_TYPE)
}

test('#10 Host tidyCall squadDirectSend：成功投递给成员、按回执 trace 写入任务留痕并刷新 board', async () => {
  const { app, live, call } = await setup()
  try {
    const result = await call({ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'child-a', text: '  请把测试补上  ' })
    const data = inner(result)
    assert.equal(data.ok, true)
    assert.equal(data.targetAgentId, 'child-a')
    assert.equal(typeof data.requestId, 'string')
    assert.equal(data.messageId, 'msg-1')
    assert.equal(data.trace.recorded, true)
    assert.equal(data.trace.taskId, 'task-1')
    assert.equal(data.refreshed, true)

    assert.equal(live.promptCalls.length, 1)
    const prompt = live.promptCalls[0].request
    assert.equal(prompt.requestId, data.requestId)
    assert.equal(prompt.childSessionId, 'child-a')
    assert.equal(prompt.delivery, 'queue')
    assert.deepEqual(prompt.content, [{ type: 'text', text: '请把测试补上' }])
    assert.equal(live.updates.length, 1)
    assert.equal(live.updates[0].rootAgentId, 'root-squad')
    assert.equal(live.updates[0].patch.action, 'edit')
    assert.match(live.updates[0].patch.description, /初始描述/u)
    assert.match(live.updates[0].patch.description, /\[用户直连 [^\]]+\] 请把测试补上/u)

    await settle()
    const records = boardRecords(live.root.session)
    assert.ok(records.length >= 1, 'expected a refreshed squad board record')
    const latest = records[records.length - 1].data
    const task = latest.board.tasks.find(item => item.id === 'task-1')
    assert.match(task.description, /请把测试补上/u)
  } finally {
    await app.dispose()
  }
})

test('#10 Host tidyCall squadDirectSend：投递失败返回具体错误且不写留痕、不刷新 board', async () => {
  const { app, live, call } = await setup({ promptImpl: async () => { throw new Error('队列已满') } })
  try {
    const before = boardRecords(live.root.session).length
    const result = await call({ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'child-a', text: '会失败的消息' })
    assert.equal(result.ok, false)
    assert.match(result.error, /发送给成员失败：队列已满/u)
    assert.equal(live.promptCalls.length, 1)
    assert.equal(live.updates.length, 0)
    await settle()
    assert.equal(boardRecords(live.root.session).length, before)
  } finally {
    await app.dispose()
  }
})

test('#10 Host tidyCall squadDirectSend：trace 未写入不算留痕成功，也不刷新 board', async () => {
  const { app, live, call } = await setup({
    updateTask: async () => { throw new Error('任务板已锁定') },
  })
  try {
    const before = boardRecords(live.root.session).length
    const result = await call({ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'child-a', text: '仍应送达' })
    const data = inner(result)
    assert.equal(data.ok, true)
    assert.equal(data.trace.recorded, false)
    assert.match(data.trace.error, /任务板已锁定/u)
    assert.equal(data.refreshed, false)
    assert.equal(live.promptCalls.length, 1)
    await settle()
    assert.equal(boardRecords(live.root.session).length, before)
  } finally {
    await app.dispose()
  }
})

test('#10 Host tidyCall squadDirectSend：未知目标、跨队成员、非小队根会话与空消息全部拒绝且不投递不留痕', async () => {
  const { app, live, call } = await setup()
  try {
    const before = boardRecords(live.root.session).length
    const cases = [
      [{ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'ghost', text: 'hi' }, /找不到目标成员/u],
      [{ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'child-foreign', text: 'hi' }, /目标成员不属于当前小队/u],
      [{ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'root-squad', text: 'hi' }, /不能向队长自身/u],
      [{ op: 'squadDirectSend', rootSessionId: 'child-a', targetAgentId: 'root-squad', text: 'hi' }, /只有小队根会话/u],
      [{ op: 'squadDirectSend', rootSessionId: '', targetAgentId: 'child-a', text: 'hi' }, /缺少小队会话标识/u],
      [{ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'child-a', text: '   ' }, /消息不能为空/u],
      [{ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'child-a', text: 'x'.repeat(4001) }, /消息过长/u],
    ]
    for (const [op, pattern] of cases) {
      const result = await call(op)
      assert.equal(result.ok, false)
      assert.match(result.error, pattern)
    }
    assert.equal(live.promptCalls.length, 0)
    assert.equal(live.updates.length, 0)
    assert.equal(boardRecords(live.root.session).length, before)
  } finally {
    await app.dispose()
  }
})

test('#52 Host tidyCall squadDirectSend：通道层强制 user 来源，忽略入参自报 agent', async () => {
  const { app, live, call } = await setup()
  try {
    const d1 = inner(await call({ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'child-a', text: '用户消息', source: 'user' }))
    assert.equal(d1.source, 'user')
    assert.equal(d1.userAuthorized, true)
    // 旧语义透传 source=agent；#52 起 tidyCall/UI 通道固定按 user 投递，入参 source 被忽略。
    const d2 = inner(await call({ op: 'squadDirectSend', rootSessionId: 'root-squad', targetAgentId: 'child-a', text: '成员建议', source: 'agent' }))
    assert.equal(d2.source, 'user')
    assert.equal(d2.userAuthorized, true)
    assert.equal(live.promptCalls[1].request.content[0].text, '成员建议')
    const pending = listUndelivered({ dataDir: app.dataDir, rootSessionId: 'root-squad', targetAgentId: 'child-a' })
    assert.deepEqual(pending.map((e) => e.source), ['user', 'user'])
  } finally {
    await app.dispose()
  }
})
