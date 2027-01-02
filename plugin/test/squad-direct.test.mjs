// test/squad-direct.test.mjs — 用户直连成员：文本校验、board 成员行 view-model、Host 投递 + 任务板留痕。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DIRECT_MESSAGE_ACTION,
  buildMemberRowView,
  buildSquadBoardViewModel,
  deliverUserDirectMessage,
  normalizeDirectMessageText,
} from '../lib/squad-direct.mjs'
import { appendBoardTrace, BOARD_DESCRIPTION_LIMIT } from '../lib/squad-board-trace.mjs'
import { ackSteer, listUndelivered } from '../lib/squad-steer-ledger.mjs'

const NOW = Date.UTC(2027, 0, 1, 8, 0, 0)

function makeDirectFixture({ tasks = [], promptImpl } = {}) {
  const calls = { prompt: [], resolveName: [] }
  const root = { id: 'root', name: 'lead' }
  const subagents = {
    prompt: async (request, signal) => {
      calls.prompt.push({ request, signal })
      if (promptImpl) return promptImpl(request, signal)
      return { messageId: 'msg-1' }
    },
    resolveName: async (caller, name) => {
      calls.resolveName.push({ caller, name })
      if (name === 'worker-1') return 'm1'
      throw new Error('unknown agent ' + name)
    },
  }
  const teams = {
    listTasks: async () => tasks,
    updateTask: async (_root, req) => {
      const task = tasks.find((t) => t.id === req.id)
      if (!task) throw new Error('task not found')
      if (task.revision !== req.expectedRevision) throw new Error('revision conflict')
      task.description = req.description
      task.revision += 1
      return { ...task }
    },
  }
  const ctx = {
    get(service) {
      if (service === 'subagents') return subagents
      if (service === 'agentTeams') return teams
      return undefined
    },
  }
  return { ctx, root, tasks, calls }
}

describe('直连消息文本校验', () => {
  it('拒空、拒全空白、拒超长，正常文本 trim 后通过', () => {
    assert.equal(normalizeDirectMessageText('   ').ok, false)
    assert.equal(normalizeDirectMessageText('').ok, false)
    assert.equal(normalizeDirectMessageText('x'.repeat(4001)).ok, false)
    const ok = normalizeDirectMessageText('  请先跑一遍 lint  ')
    assert.deepEqual(ok, { ok: true, text: '请先跑一遍 lint' })
  })
})

describe('board 成员行 view-model 与「发消息」按钮', () => {
  it('成员行带状态徽标与可访问的「发消息」按钮描述（payload 指向成员）', () => {
    const row = buildMemberRowView({
      member: { id: 'm1', name: 'worker-1', role: '工程师', status: 'running' },
      task: { id: 't1', subject: '实现模块', status: 'in_progress', ownerId: 'm1' },
    })
    assert.equal(row.id, 'm1')
    assert.equal(row.name, 'worker-1')
    assert.equal(row.status, 'running')
    assert.equal(row.badge.text, '运行中')
    assert.equal(row.taskId, 't1')
    assert.equal(row.taskTitle, '实现模块')
    assert.deepEqual(row.sendMessage, {
      visible: true,
      label: '发消息',
      ariaLabel: '给成员 worker-1 发消息',
      action: DIRECT_MESSAGE_ACTION,
      enabled: true,
      payload: { agentId: 'm1', agentName: 'worker-1' },
    })
  })

  it('Monitor 的 stalled / paused 状态覆盖成员运行态并显示具体徽标；不可发送时按钮禁用带原因', () => {
    const stalled = buildMemberRowView({
      member: { id: 'm1', name: 'worker-1', status: 'running' },
      task: { id: 't1', subject: 'A', status: 'in_progress' },
      monitorState: { stalled: { activityAt: NOW, taskId: 't1' } },
    })
    assert.equal(stalled.status, 'stalled')
    assert.equal(stalled.badge.text, '无响应')
    assert.ok(stalled.badge.detail.includes('起无活动'))
    const paused = buildMemberRowView({
      member: { id: 'm2', name: 'worker-2', status: 'running' },
      monitorState: { paused: { at: NOW } },
      canMessage: false,
    })
    assert.equal(paused.status, 'paused')
    assert.equal(paused.badge.text, '配额暂停')
    assert.equal(paused.sendMessage.enabled, false)
    assert.ok(paused.sendMessage.disabledReason)
    assert.equal(paused.sendMessage.ariaLabel, '给成员 worker-2 发消息')
  })

  it('整个成员区 view-model：按 owner 关联任务，并把 Monitor 有状态但成员列表缺失的成员补成行', () => {
    const vm = buildSquadBoardViewModel({
      members: [
        { id: 'm1', name: 'worker-1', status: 'running' },
        { id: 'm2', name: 'worker-2', status: 'idle' },
      ],
      tasks: [
        { id: 't1', subject: '旧任务', status: 'completed', ownerId: 'm1', ownerName: 'worker-1', updatedAt: 1 },
        { id: 't2', subject: '当前任务', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', updatedAt: 2 },
      ],
      monitorStates: { m2: { paused: { at: NOW } }, ghost: { stalled: { activityAt: NOW, taskId: 't9' } } },
    })
    assert.equal(vm.rows.length, 3)
    const r1 = vm.rows.find((r) => r.id === 'm1')
    assert.equal(r1.taskId, 't2')
    assert.equal(r1.status, 'running')
    const r2 = vm.rows.find((r) => r.id === 'm2')
    assert.equal(r2.status, 'paused')
    const ghost = vm.rows.find((r) => r.id === 'ghost')
    assert.equal(ghost.status, 'stalled')
    assert.equal(ghost.taskId, 't9')
    assert.equal(ghost.sendMessage.payload.agentId, 'ghost')
    assert.ok(vm.rows.every((r) => r.sendMessage.label === '发消息' && r.sendMessage.ariaLabel.startsWith('给成员 ')))
  })
})

describe('用户直连 Host helper：投递 + 任务板留痕', () => {
  it('调用 subagents.prompt 直达成员（人类用户来源），并把消息追加到成员进行中任务描述', async () => {
    const tasks = [
      { id: 't1', subject: '旧任务', description: '旧', status: 'completed', ownerId: 'm1', revision: 1, updatedAt: 1 },
      { id: 't2', subject: '当前任务', description: '目标：实现模块', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 5, updatedAt: 2 },
    ]
    const f = makeDirectFixture({ tasks })
    const result = await deliverUserDirectMessage({
      ctx: f.ctx, rootAgent: f.root, targetAgentId: 'm1', text: ' 请先跑 lint ', requestId: 'req-1', now: NOW,
    })
    assert.equal(result.ok, true)
    assert.equal(result.messageId, 'msg-1')
    assert.equal(result.targetAgentId, 'm1')
    assert.equal(f.calls.prompt.length, 1)
    assert.deepEqual(f.calls.prompt[0].request, {
      requestId: 'req-1',
      childSessionId: 'm1',
      delivery: 'queue',
      content: [{ type: 'text', text: '请先跑 lint' }],
    })
    assert.equal(result.trace.recorded, true)
    assert.equal(result.trace.taskId, 't2')
    assert.equal(tasks[1].revision, 6)
    assert.ok(tasks[1].description.startsWith('目标：实现模块'))
    assert.ok(tasks[1].description.includes('[用户直连 2027-01-01T08:00:00.000Z] 请先跑 lint'))
    assert.equal(tasks[0].description, '旧')
  })

  it('支持按成员名解析目标；解析不到或发给根会话返回失败且不投递', async () => {
    const tasks = [{ id: 't1', subject: '当前', description: '', status: 'in_progress', ownerId: 'm1', revision: 1, updatedAt: 1 }]
    const f = makeDirectFixture({ tasks })
    const ok = await deliverUserDirectMessage({ ctx: f.ctx, rootAgent: f.root, targetName: 'worker-1', text: 'hello', now: NOW })
    assert.equal(ok.ok, true)
    assert.equal(f.calls.resolveName.length, 1)
    assert.equal(f.calls.prompt.length, 1)
    assert.equal(f.calls.prompt[0].request.requestId.length > 0, true)

    const missing = await deliverUserDirectMessage({ ctx: f.ctx, rootAgent: f.root, targetName: 'nobody', text: 'hello' })
    assert.equal(missing.ok, false)
    assert.ok(missing.error.includes('找不到成员'))
    assert.equal(f.calls.prompt.length, 1)

    const self = await deliverUserDirectMessage({ ctx: f.ctx, rootAgent: f.root, targetAgentId: 'root', text: 'hello' })
    assert.equal(self.ok, false)
    assert.ok(self.error.includes('不能向队长自身'))
    assert.equal(f.calls.prompt.length, 1)
  })

  it('成员名下没有任务：消息照常送达，trace 如实返回 recorded=false 与原因', async () => {
    const f = makeDirectFixture({ tasks: [] })
    const result = await deliverUserDirectMessage({ ctx: f.ctx, rootAgent: f.root, targetAgentId: 'm1', text: 'hello', now: NOW })
    assert.equal(result.ok, true)
    assert.equal(result.trace.recorded, false)
    assert.ok(result.trace.error.includes('没有可留痕的任务'))
  })

  it('投递失败不写留痕；留痕失败不回滚投递并如实报告原因', async () => {
    const tasks = [{ id: 't1', subject: '当前', description: '原描述', status: 'in_progress', ownerId: 'm1', revision: 1, updatedAt: 1 }]
    const failing = makeDirectFixture({ tasks, promptImpl: async () => { throw new Error('child not running') } })
    const failed = await deliverUserDirectMessage({ ctx: failing.ctx, rootAgent: failing.root, targetAgentId: 'm1', text: 'hello', now: NOW })
    assert.equal(failed.ok, false)
    assert.ok(failed.error.includes('发送给成员失败'))
    assert.equal(tasks[0].description, '原描述')

    const ok = makeDirectFixture({ tasks })
    ok.ctx.get = ((orig) => (service) => (service === 'agentTeams' ? { ...orig(service), updateTask: async () => { throw new Error('revision conflict') } } : orig(service)))(ok.ctx.get)
    const delivered = await deliverUserDirectMessage({ ctx: ok.ctx, rootAgent: ok.root, targetAgentId: 'm1', text: 'hello', now: NOW })
    assert.equal(delivered.ok, true)
    assert.equal(delivered.trace.recorded, false)
    assert.ok(delivered.trace.error.includes('revision conflict'))
  })
})

describe('任务板留痕拼接', () => {
  it('超长描述从头部裁剪并保留最新留痕与截断标记', () => {
    const long = 'A'.repeat(BOARD_DESCRIPTION_LIMIT)
    const result = appendBoardTrace(long, '[用户直连] 最新消息')
    assert.ok(result.length <= BOARD_DESCRIPTION_LIMIT)
    assert.ok(result.startsWith('…（较早内容已截断）'))
    assert.ok(result.endsWith('[用户直连] 最新消息'))
  })
})

describe('#48 steer 投递账本接线', () => {
  it('deliverUserDirectMessage 入队记 unacked、来源标记 user/agent、agent 消息按数据包装且不算用户授权', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-direct-ledger-'))
    try {
      const tasks = [{ id: 't1', subject: '当前', description: '', status: 'in_progress', ownerId: 'm1', revision: 1, updatedAt: 1 }]
      const f = makeDirectFixture({ tasks })
      const root = { ...f.root, session: { header: { id: 'root' } } }
      const agentRes = await deliverUserDirectMessage({ ctx: f.ctx, rootAgent: root, targetAgentId: 'm1', text: '成员建议先补测试', source: 'agent', dataDir: dir, now: NOW })
      assert.equal(agentRes.ok, true)
      assert.equal(agentRes.source, 'agent')
      assert.equal(agentRes.userAuthorized, false)
      assert.ok(f.calls.prompt[0].request.content[0].text.includes('不是用户指令'))
      assert.ok(tasks[0].description.includes('[成员消息'))
      let pending = listUndelivered({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1' })
      assert.equal(pending.length, 1)
      assert.equal(pending[0].source, 'agent')

      const userRes = await deliverUserDirectMessage({ ctx: f.ctx, rootAgent: root, targetAgentId: 'm1', text: '用户要求先跑 lint', source: 'user', dataDir: dir, now: NOW })
      assert.equal(userRes.ok, true)
      assert.equal(userRes.source, 'user')
      assert.equal(userRes.userAuthorized, true)
      assert.equal(f.calls.prompt[1].request.content[0].text, '用户要求先跑 lint')
      pending = listUndelivered({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1' })
      assert.equal(pending.length, 2)
      ackSteer({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1', now: NOW + 1 })
      assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root' }).length, 0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
