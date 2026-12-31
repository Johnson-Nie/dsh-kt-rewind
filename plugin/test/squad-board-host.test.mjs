// test/squad-board-host.test.mjs — 小队 Live board 宿主采集器：服务优先/事件回退、台账入库、去重追加与真实 Session/projection 集成。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createSquadBoardHost } from '../lib/squad-board-host.mjs'
import { SQUAD_RECORD_TYPE } from '../lib/constants.mjs'
import { applyKtRewindProjection, initKtRewindProjection } from '../lib/projection.mjs'
import { squadLedgerPath } from '../lib/squad-state.mjs'
import { mountPlugin, createLiveSession } from './helpers/ctx-harness.mjs'

const NOW = 1_800_000_000_000

function fakeSession({ id, header = {}, events = [], running = false, model = '', title = '' }) {
  return {
    id,
    header: { id, ...header },
    events,
    running,
    title,
    requestHeader() { return { config: { model } } },
    snapshotEvents() { return events },
  }
}

async function writeLedger(dataDir, rootId, entries) {
  const ledgerPath = squadLedgerPath(dataDir, rootId)
  await fs.mkdir(path.dirname(ledgerPath), { recursive: true })
  await fs.writeFile(ledgerPath, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
  return ledgerPath
}

function ledgerEntry(id, exitCode, extra = {}) {
  return {
    id,
    ts: new Date(NOW - 5000).toISOString(),
    task: 'task-2',
    command: 'npm run test:unit',
    exitCode,
    cwd: '/work/repo',
    fingerprint: `fp-${id}`,
    scope: ['lib'],
    actor: '小北',
    ...extra,
  }
}

function makeFakeTeamWorld(dataDir) {
  const rootEvents = [
    { seq: 1, time: NOW - 8000, type: 'subagent/catalog', data: { version: 1, childId: 'child-a', childCreatedAt: NOW - 7900, mode: 'subagent', label: '执行', name: '小北' } },
    { seq: 2, time: NOW - 7600, type: 'subagent/catalog', data: { version: 1, childId: 'child-b', childCreatedAt: NOW - 7500, mode: 'subagent', label: '收尾', name: '阿青' } },
    { seq: 3, time: NOW - 7000, type: 'subagent/catalog', data: { version: 1, childId: 'child-c', childCreatedAt: NOW - 6900, mode: 'subagent', label: '验证', name: '阿南' } },
    { seq: 4, time: NOW - 6500, type: 'subagent/catalog', data: { version: 1, childId: 'child-d', childCreatedAt: NOW - 6400, mode: 'subagent', label: '待命', name: '阿东' } },
    { seq: 5, time: NOW - 6000, type: 'team/task', data: { task: { id: 'task-1', revision: 1, subject: '搭投影骨架', description: '', status: 'pending', blockedBy: [], writeScopes: [] } } },
    { seq: 6, time: NOW - 5000, type: 'team/task', data: { task: { id: 'task-1', revision: 2, subject: '搭投影骨架', description: '', status: 'completed', ownerId: 'child-b', ownerName: '阿青', blockedBy: [], writeScopes: [] } } },
    { seq: 7, time: NOW - 4000, type: 'team/task', data: { task: { id: 'task-2', revision: 1, subject: '写三栏面板', description: '', status: 'in_progress', ownerId: 'child-a', ownerName: '小北', blockedBy: ['task-1'], writeScopes: ['client/src'] } } },
    { seq: 8, time: NOW - 3000, type: 'team/task', data: { task: { id: 'task-3', revision: 1, subject: '接星标', description: '', status: 'pending', ownerId: 'child-c', ownerName: '阿南', blockedBy: ['task-2'], writeScopes: [] } } },
    { seq: 9, time: NOW - 2000, type: 'team/task', data: { task: { id: 'task-4', revision: 1, subject: '临时任务', description: '', status: 'pending', blockedBy: [] } } },
    { seq: 10, time: NOW - 1000, type: 'team/task', data: { task: { id: 'task-4', revision: 2, subject: '临时任务', description: '', status: 'deleted', blockedBy: [] } } },
  ]
  const root = fakeSession({ id: 'root-1', header: { agentPreset: 'squad' }, events: rootEvents, running: true, model: 'claude-opus-4', title: '发布小队' })
  const childA = fakeSession({ id: 'child-a', header: { parentSession: 'root-1', agentPreset: 'executor' }, events: [{ seq: 1, time: NOW - 500, type: 'turn/start', data: {} }], running: true, model: 'gpt-5-codex' })
  const childB = fakeSession({ id: 'child-b', header: { parentSession: 'root-1', agentPreset: 'worker' }, events: [{ seq: 1, time: NOW - 4000, type: 'turn/end', data: {} }], running: false, model: 'deepseek-v4' })
  const childC = fakeSession({ id: 'child-c', header: { parentSession: 'root-1', agentPreset: 'reviewer' }, events: [{ seq: 1, time: NOW - 6000, type: 'turn/end', data: {} }], running: false, model: 'claude-sonnet-4' })
  const childD = fakeSession({ id: 'child-d', header: { parentSession: 'root-1', agentPreset: 'worker' }, events: [], running: false, model: '' })
  const agentA = { id: 'child-a', session: childA, running: true }
  const agentB = { id: 'child-b', session: childB, running: false }
  const agentC = { id: 'child-c', session: childC, running: false }
  const agentD = { id: 'child-d', session: childD, running: false }
  const rootAgent = { id: 'root-1', session: root, running: true }
  const all = new Map([
    ['root-1', rootAgent],
    ['child-a', agentA],
    ['child-b', agentB],
    ['child-c', agentC],
    ['child-d', agentD],
  ])
  const handlers = new Map()
  const ctx = {
    get(name) {
      if (name === 'agents') {
        const list = [...all.values()]
        return { list: () => list, get: id => list.find(item => item.id === id) }
      }
      if (name === 'sessions') return { list: () => [root, childA, childB, childC, childD], get: id => all.get(id)?.session }
      return undefined
    },
    on(name, callback) {
      handlers.set(name, callback)
      return () => { if (handlers.get(name) === callback) handlers.delete(name) }
    },
    emit(name, ...args) { handlers.get(name)?.(...args) },
  }
  return { ctx, root, childA, childB, childC, childD, agentA, agentB, dataDir }
}

describe('squad-board 宿主采集器（服务优先 + 事件回退）', () => {
  it('从事件折叠任务板/成员 + 读台账，生成快照并只追加变化', async () => {
    const dataDir = await fs.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'kt-rewind-squad-host-'))
    try {
      await writeLedger(dataDir, 'root-1', [ledgerEntry('l-1', 0), ledgerEntry('l-2', 1, { command: 'npm run lint', ts: new Date(NOW - 1000).toISOString() })])
      const world = makeFakeTeamWorld(dataDir)
      const records = []
      const warnings = []
      const host = createSquadBoardHost({
        ctx: world.ctx,
        dataDirOf: () => dataDir,
        pollMs: 0,
        refreshDelayMs: 5,
        minAppendIntervalMs: 0,
        now: () => NOW,
        warn: message => warnings.push(message),
        appendRecord: (session, type, data) => { records.push({ sessionId: session.id, type, data }); return { type, data } },
      })
      try {
        const snapshot = host.refresh(world.root)
        assert.equal(records.length, 1)
        assert.equal(records[0].sessionId, 'root-1')
        assert.equal(records[0].type, SQUAD_RECORD_TYPE)
        assert.deepEqual(records[0].data, snapshot)
        assert.equal(warnings.length, 0)

        // 成员：队长 + 4 个成员，谁在做什么、认领什么、最近活动时间。
        assert.deepEqual(snapshot.members.map(m => [m.id, m.role, m.preset, m.model, m.status, m.taskId]), [
          ['root-1', 'lead', 'squad', 'claude-opus-4', 'running', null],
          ['child-a', 'member', 'executor', 'gpt-5-codex', 'running', 'task-2'],
          ['child-b', 'member', 'worker', 'deepseek-v4', 'done', 'task-1'],
          ['child-c', 'member', 'reviewer', 'claude-sonnet-4', 'waiting', 'task-3'],
          ['child-d', 'member', 'worker', '', 'idle', null],
        ])
        assert.equal(snapshot.members.find(m => m.id === 'child-a').recentAt, NOW - 500)
        assert.equal(snapshot.members.find(m => m.id === 'root-1').recentAt, NOW - 1000)
        assert.equal(snapshot.rootTitle, '发布小队')

        // 任务板：deleted 移除、最新 revision 生效、阻塞按当前状态重算。
        assert.deepEqual(snapshot.board.tasks.map(t => t.id), ['task-1', 'task-2', 'task-3'])
        assert.deepEqual(
          { total: snapshot.board.total, pending: snapshot.board.pending, inProgress: snapshot.board.inProgress, completed: snapshot.board.completed, ready: snapshot.board.ready, blocked: snapshot.board.blocked },
          { total: 3, pending: 1, inProgress: 1, completed: 1, ready: 0, blocked: 1 },
        )
        const task3 = snapshot.board.tasks.find(t => t.id === 'task-3')
        assert.equal(task3.blocked, true)
        assert.equal(task3.blockers[0].id, 'task-2')
        assert.equal(task3.blockers[0].status, 'in_progress')

        // 台账：最新在前，通过/失败按 exitCode。
        assert.deepEqual(snapshot.ledger.map(e => [e.id, e.exitCode, e.passed]), [
          ['l-2', 1, false],
          ['l-1', 0, true],
        ])

        // 无变化不重复追加。
        host.refresh(world.root)
        assert.equal(records.length, 1)

        // 成员状态变化 → 追加第二份（整份替换）。
        world.agentA.running = false
        world.childA.running = false
        host.refresh(world.root)
        assert.equal(records.length, 2)
        assert.equal(records[1].data.members.find(m => m.id === 'child-a').status, 'waiting')

        // 台账文件出现新记录（无会话事件）→ tick 轮询拾取并追加。
        await fs.appendFile(squadLedgerPath(dataDir, 'root-1'), JSON.stringify(ledgerEntry('l-3', 0, { command: 'npm run verify', ts: new Date(NOW).toISOString() })) + '\n')
        host.tick()
        assert.equal(records.length, 3)
        assert.deepEqual(records[2].data.ledger.map(e => [e.id, e.passed]), [['l-3', true], ['l-2', false], ['l-1', true]])

        // 子代理事件 → 映射回 squad 根会话，防抖刷新后追加变化。
        world.agentA.running = true
        world.childA.running = true
        world.ctx.emit('session/event', world.childA, { type: 'turn/start', seq: 2, time: NOW, data: {} })
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.equal(records.length, 4)
        assert.equal(records[3].sessionId, 'root-1')
        assert.equal(records[3].data.members.find(m => m.id === 'child-a').status, 'running')

        // 非 squad 根会话不产生记录。
        const plain = fakeSession({ id: 'plain', header: {}, events: [{ seq: 1, time: NOW, type: 'turn/start', data: {} }] })
        assert.equal(host.refresh(plain), null)
        assert.equal(records.length, 4)

        host.dispose()
        assert.equal(host.refresh(world.root), null)
        assert.equal(records.length, 4)
      } finally {
        host.dispose()
      }
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  })

  it('宿主投影服务可用时优先 agentTeam/subagentCatalog，不回退事件', async () => {
    const events = [
      { seq: 1, time: NOW - 2000, type: 'team/task', data: { task: { id: 'task-from-event', revision: 1, subject: '事件旧任务', status: 'pending', blockedBy: [] } } },
    ]
    const root = fakeSession({ id: 'root-p', header: { agentPreset: 'squad' }, events, running: true, model: 'model-r' })
    const child = fakeSession({ id: 'child-p', header: { parentSession: 'root-p', agentPreset: 'preset-p' }, events: [{ seq: 1, time: NOW - 100, type: 'turn/start', data: {} }], running: true, model: 'model-p' })
    const records = []
    const ctx = {
      get(name) {
        if (name === 'agents') return { list: () => [{ id: 'child-p', session: child, running: true }, { id: 'root-p', session: root, running: true }], get: id => (id === 'child-p' ? { session: child, running: true } : id === 'root-p' ? { session: root, running: true } : undefined) }
        if (name === 'sessionProjections') {
          return {
            getProjections(session, keys) {
              if (session !== root) return { error: 'not ready' }
              assert.deepEqual(keys, ['agentTeam', 'subagentCatalog'])
              return {
                values: {
                  agentTeam: { enabled: true, tasks: [{ id: 'task-from-projection', revision: 1, subject: '投影里的任务', status: 'in_progress', ownerId: 'child-p', ownerName: '投影成员', blockedBy: [], writeScopes: [] }] },
                  subagentCatalog: [{ id: 'child-p', name: '投影成员', mode: 'subagent', createdAt: NOW - 2000 }],
                },
              }
            },
          }
        }
        return undefined
      },
      on() { return () => {} },
    }
    const host = createSquadBoardHost({ ctx, pollMs: 0, now: () => NOW, appendRecord: (session, type, data) => records.push({ data }) })
    try {
      const snapshot = host.refresh(root)
      assert.equal(records.length, 1)
      assert.deepEqual(snapshot.board.tasks.map(t => t.id), ['task-from-projection'])
      assert.equal(snapshot.board.tasks[0].subject, '投影里的任务')
      assert.deepEqual(snapshot.members.map(m => [m.id, m.name, m.preset, m.model, m.status]), [
        ['root-p', '队长', 'squad', 'model-r', 'running'],
        ['child-p', '投影成员', 'preset-p', 'model-p', 'running'],
      ])
      // 缺失服务时同样安全：无任务/成员时也给出队长与空任务板。
      const bare = fakeSession({ id: 'root-b', header: { agentPreset: 'squad' }, events: [], running: false })
      const bareSnap = createSquadBoardHost({ ctx: {}, pollMs: 0, now: () => NOW, appendRecord: () => {} }).refresh(bare)
      assert.equal(bareSnap.members.length, 1)
      assert.equal(bareSnap.board.total, 0)
    } finally {
      host.dispose()
    }
  })
})

describe('squad-board 真实 Session / 投影集成', () => {
  it('appendRecord 写入 ignorable 记录，projection 折叠出 squad，重放日志不丢', async () => {
    const app = await mountPlugin()
    let host = null
    try {
      const rootSession = await createLiveSession(app.root, 'squad-root-real', { cwd: '/work/proj', agentPreset: 'squad' })
      await writeLedger(app.dataDir, 'squad-root-real', [ledgerEntry('real-1', 0, { command: 'npm run verify', actor: '阿青' })])
      host = createSquadBoardHost({ ctx: app.root, dataDirOf: () => app.dataDir, pollMs: 0, now: () => NOW, warn: message => { throw new Error(message) } })
      const snapshot = host.refresh(rootSession)
      assert.equal(snapshot.rootSessionId, 'squad-root-real')
      assert.deepEqual(snapshot.members.map(m => [m.id, m.role, m.preset]), [['squad-root-real', 'lead', 'squad']])
      assert.equal(snapshot.ledger.length, 1)
      assert.equal(snapshot.ledger[0].passed, true)
      // 真实会话日志里是一条 ignorable 插件记录。
      const records = rootSession.snapshotEvents().filter(event => event.type === SQUAD_RECORD_TYPE)
      assert.equal(records.length, 1)
      assert.equal(records[0].ignorable, true)
      assert.equal(records[0].data.rootSessionId, 'squad-root-real')
      // 宿主 sessionProjections 折叠出 squad 字段。
      const projected = app.root.sessionProjections.snapshot(rootSession)
      assert.deepEqual(projected.values['kt-rewind'].squad, records[0].data)
      // 模拟重启：从持久化事件日志重新折叠仍得到同一快照。
      const replayed = rootSession.snapshotEvents().reduce((state, event) => applyKtRewindProjection(state, event), initKtRewindProjection())
      assert.deepEqual(replayed.squad, records[0].data)
      // 重复刷新同内容不再追加。
      host.refresh(rootSession)
      assert.equal(rootSession.snapshotEvents().filter(event => event.type === SQUAD_RECORD_TYPE).length, 1)
    } finally {
      host?.dispose()
      await app.dispose()
    }
  })
})

describe('squad-board monitor 状态合并（#10 成员行徽标）', () => {
  it('stalled/paused 写入 snapshot.monitorStatus，恢复后字段消失；无状态/监控异常不出现异常字段', async () => {
    const dataDir = await fs.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'kt-rewind-squad-monitor-'))
    const world = makeFakeTeamWorld(dataDir)
    const records = []
    let states = {}
    let throwOnRead = false
    const host = createSquadBoardHost({
      ctx: world.ctx,
      dataDirOf: () => dataDir,
      pollMs: 0,
      refreshDelayMs: 5,
      minAppendIntervalMs: 0,
      now: () => NOW,
      warn: () => {},
      getMonitorStates: () => { if (throwOnRead) throw new Error('monitor offline'); return states },
      appendRecord: (session, type, data) => { records.push({ sessionId: session.id, type, data }); return { type, data } },
    })
    try {
      const first = host.refresh(world.root)
      assert.equal(records.length, 1)
      assert.equal(first.members.some(m => 'monitorStatus' in m), false)
      assert.equal('monitorStatus' in first.members.find(m => m.id === 'root-1'), false)

      states = {
        'child-a': { paused: true, stalled: true },
        'child-b': { stalled: true },
        'child-c': { paused: false, stalled: false },
      }
      const second = host.refresh(world.root)
      assert.equal(records.length, 2)
      assert.equal(second.members.find(m => m.id === 'child-a').monitorStatus, 'paused')
      assert.equal(second.members.find(m => m.id === 'child-b').monitorStatus, 'stalled')
      assert.equal('monitorStatus' in second.members.find(m => m.id === 'child-c'), false)
      assert.equal('monitorStatus' in second.members.find(m => m.id === 'child-d'), false)

      // 监控恢复（空状态）→ 字段消失，并再次追加新快照。
      states = { 'child-a': {}, 'child-b': { stalled: false }, 'child-c': {} }
      const third = host.refresh(world.root)
      assert.equal(records.length, 3)
      assert.equal(third.members.some(m => 'monitorStatus' in m), false)

      // 监控服务抛错 → 安全降级为无状态徽标。
      throwOnRead = true
      const fourth = host.refresh(world.root)
      assert.equal(fourth.members.some(m => 'monitorStatus' in m), false)
    } finally {
      host.dispose()
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  })
})
