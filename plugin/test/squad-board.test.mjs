// test/squad-board.test.mjs — 小队 Live board：投影折叠/重启回放、快照构建、事件回退与非法输入降级。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSquadSnapshot,
  clipText,
  foldCatalogEntries,
  foldTeamTasks,
  normalizeLedgerEntries,
  projectSquadBoard,
  SQUAD_MAX_LEDGER,
  squadSnapshotSchema,
} from '../lib/squad-board.mjs'
import { SQUAD_RECORD_TYPE } from '../lib/constants.mjs'
import {
  applyKtRewindProjection,
  initKtRewindProjection,
  ktRewindProjectionDefinition,
  ktRewindProjectionSchema,
  viewKtRewindProjection,
} from '../lib/projection.mjs'

const NOW = 1_800_000_000_000

function sampleTasks() {
  return [
    { id: 'task-1', revision: 2, subject: '搭投影骨架', description: '折叠 squad 快照', status: 'completed', ownerId: 'm1', ownerName: '阿青', blockedBy: [], writeScopes: ['lib/projection.mjs'], writeScopeWarnings: [] },
    { id: 'task-2', revision: 1, subject: '写三栏面板', description: '成员 / 任务 / 台账', status: 'in_progress', ownerId: 'm2', ownerName: '小北', blockedBy: [], writeScopes: ['client/src'], writeScopeWarnings: ['task-4 也改 client/src'] },
    { id: 'task-3', revision: 1, subject: '接客户端星标', description: '', status: 'pending', ownerId: 'm3', ownerName: '阿南', blockedBy: ['task-2'], writeScopes: [], writeScopeWarnings: [] },
    { id: 'task-4', revision: 1, subject: '补空状态测试', description: '无小队时显示空态', status: 'pending', blockedBy: ['task-1'], writeScopes: ['test'], writeScopeWarnings: [] },
  ]
}

function sampleMembers() {
  return [
    { id: 'm1', name: '阿青', preset: 'executor', model: 'gpt-5-codex', running: false, recentAt: NOW - 90_000 },
    { id: 'm2', name: '小北', preset: 'worker', model: 'deepseek-v4', running: true, recentAt: NOW - 4_000 },
    { id: 'm3', name: '阿南', preset: 'reviewer', model: 'claude-sonnet-4', running: false, recentAt: NOW - 30_000 },
    { id: 'm4', name: '阿东', preset: 'worker', model: '', running: false, recentAt: null },
  ]
}

function sampleLedger() {
  return [
    { id: 'l-1', ts: new Date(NOW - 120_000).toISOString(), task: 'task-1', command: 'npm run test:unit', exitCode: 0, cwd: '/work/repo', fingerprint: 'abcdef0123456789abcdef', scope: ['lib'], actor: '阿青' },
    { id: 'l-2', ts: new Date(NOW - 10_000).toISOString(), task: 'task-2', command: 'npm run lint', exitCode: 1, cwd: '/work/repo', fingerprint: 'deadbeef0123456789', scope: 'client', actor: '小北' },
  ]
}

function sampleSnapshot() {
  return buildSquadSnapshot({
    root: { id: 'root-1', name: '队长', title: '发布小队', preset: 'squad', model: 'claude-opus-4', running: true, recentAt: NOW - 1_000 },
    members: sampleMembers(),
    tasks: sampleTasks(),
    ledgerEntries: sampleLedger(),
    now: NOW,
  })
}

describe('squad-board 快照构建（纯函数）', () => {
  it('成员带 role/preset/model/状态/认领任务/最近活动；队长与成员顺序稳定', () => {
    const snapshot = sampleSnapshot()
    assert.equal(squadSnapshotSchema.safeParse(snapshot).success, true)
    assert.equal(snapshot.version, 1)
    assert.equal(snapshot.rootSessionId, 'root-1')
    assert.equal(snapshot.rootTitle, '发布小队')
    assert.equal(snapshot.updatedAt, NOW)
    assert.deepEqual(snapshot.members.map(m => [m.id, m.role, m.status, m.taskId, m.recentAt]), [
      ['root-1', 'lead', 'running', null, NOW - 1_000],
      ['m1', 'member', 'done', 'task-1', NOW - 90_000],
      ['m2', 'member', 'running', 'task-2', NOW - 4_000],
      ['m3', 'member', 'waiting', 'task-3', NOW - 30_000],
      ['m4', 'member', 'idle', null, null],
    ])
    const m2 = snapshot.members.find(m => m.id === 'm2')
    assert.equal(m2.preset, 'worker')
    assert.equal(m2.model, 'deepseek-v4')
    assert.equal(m2.taskSubject, '写三栏面板')
    assert.equal(m2.taskStatus, 'in_progress')
  })

  it('任务板摘要：就绪/受阻按 blockedBy 实时重算，完成/进行中/待认领分桶', () => {
    const snapshot = sampleSnapshot()
    const board = snapshot.board
    assert.deepEqual(
      { total: board.total, pending: board.pending, inProgress: board.inProgress, completed: board.completed, ready: board.ready, blocked: board.blocked },
      { total: 4, pending: 2, inProgress: 1, completed: 1, ready: 1, blocked: 1 },
    )
    const byId = Object.fromEntries(board.tasks.map(t => [t.id, t]))
    assert.equal(byId['task-1'].ready, false)
    assert.equal(byId['task-1'].blocked, false)
    assert.equal(byId['task-2'].status, 'in_progress')
    assert.equal(byId['task-2'].writeScopeWarnings.length, 1)
    assert.equal(byId['task-3'].ready, false)
    assert.equal(byId['task-3'].blocked, true)
    assert.deepEqual(byId['task-3'].blockers.map(b => [b.id, b.status, b.subject]), [['task-2', 'in_progress', '写三栏面板']])
    assert.equal(byId['task-4'].ready, true)
    assert.equal(byId['task-4'].blocked, false)
    assert.deepEqual(byId['task-4'].blockers.map(b => [b.id, b.status]), [['task-1', 'completed']])
  })

  it('缺失依赖/被删除依赖保守视为未完成；deleted 任务不进板', () => {
    const board = projectSquadBoard([
      { id: 'a', subject: 'A', status: 'pending', blockedBy: ['missing'] },
      { id: 'b', subject: 'B', status: 'deleted' },
      { id: 'c', subject: 'C', status: 'pending', blockedBy: ['b'] },
    ])
    assert.equal(board.total, 2)
    const byId = Object.fromEntries(board.tasks.map(t => [t.id, t]))
    assert.equal(byId.a.blocked, true)
    assert.equal(byId.a.blockers[0].status, null)
    assert.equal(byId.c.blocked, true)
    assert.equal(board.blocked, 2)
    assert.equal(board.ready, 0)
  })

  it('台账取最近记录、最新在前，并通过/失败由 exitCode 判定', () => {
    const snapshot = sampleSnapshot()
    assert.equal(snapshot.ledger.length, 2)
    assert.deepEqual(snapshot.ledger.map(e => [e.id, e.exitCode, e.passed, e.actor]), [
      ['l-2', 1, false, '小北'],
      ['l-1', 0, true, '阿青'],
    ])
    assert.deepEqual(snapshot.ledger[1].scope, ['lib'])
    assert.deepEqual(snapshot.ledger[0].scope, ['client'])
    const many = Array.from({ length: SQUAD_MAX_LEDGER + 5 }, (_, i) => ({ id: `e-${i}`, command: `c${i}`, exitCode: 0 }))
    const normalized = normalizeLedgerEntries(many)
    assert.equal(normalized.length, SQUAD_MAX_LEDGER)
    assert.equal(normalized[0].id, `e-${SQUAD_MAX_LEDGER + 4}`)
    assert.equal(normalized.at(-1).id, 'e-5')
  })

  it('长文本截断、空输入安全降级（无小队不抛错）', () => {
    assert.equal(clipText('  a\n\tb  ', 10), 'a b')
    assert.equal(clipText('x'.repeat(500), 80).length, 80)
    const snapshot = buildSquadSnapshot({ root: { id: 'r', name: 'x'.repeat(200), model: 'm'.repeat(500) }, tasks: [{ id: 't', subject: 's'.repeat(999), description: 'd'.repeat(9999) }], ledgerEntries: [{ command: 'c'.repeat(999) }], now: NOW })
    assert.equal(snapshot.members[0].name.length, 80)
    assert.equal(snapshot.members[0].model.length, 160)
    assert.equal(snapshot.board.tasks[0].subject.length, 200)
    assert.equal(snapshot.board.tasks[0].description.length, 500)
    assert.equal(snapshot.ledger[0].command.length, 240)
    const empty = buildSquadSnapshot({ now: NOW })
    assert.deepEqual(empty.members, [])
    assert.deepEqual(empty.ledger, [])
    assert.equal(empty.board.total, 0)
  })
})

describe('projection.squad 折叠与重启回放', () => {
  const record = (seq, data, overrides = {}) => ({
    type: SQUAD_RECORD_TYPE,
    seq,
    time: NOW + seq,
    ignorable: true,
    data,
    ...overrides,
  })

  it('init 无 squad 字段；schema 接受缺省与带 squad 两种形状', () => {
    const state = initKtRewindProjection()
    assert.equal('squad' in state, false)
    assert.equal(ktRewindProjectionSchema.safeParse(state).success, true)
    assert.equal(state.squad, undefined)
    const snapshot = sampleSnapshot()
    assert.equal(ktRewindProjectionSchema.safeParse({ ...state, squad: snapshot }).success, true)
  })

  it('ignorable squad 记录折叠为 state.squad，无关事件原引用返回', () => {
    const snapshot = sampleSnapshot()
    const event = record(10, snapshot)
    let state = applyKtRewindProjection(initKtRewindProjection(), event)
    assert.deepEqual(state.squad, snapshot)
    assert.equal(ktRewindProjectionSchema.safeParse(state).success, true)
    assert.equal(viewKtRewindProjection(state), state)
    const after = applyKtRewindProjection(state, { type: 'turn/start', seq: 11, time: NOW + 11, data: { turn: 2 } })
    assert.equal(after, state)
  })

  it('重启回放整段日志仍保留最近一份 squad 快照（新快照整份替换）', () => {
    const first = sampleSnapshot()
    const second = buildSquadSnapshot({
      root: { id: 'root-1', name: '队长', title: '发布小队', model: 'claude-opus-4', running: true, recentAt: NOW },
      members: [],
      tasks: [{ id: 'task-1', subject: '搭投影骨架', status: 'completed', blockedBy: [] }],
      ledgerEntries: [],
      now: NOW + 500,
    })
    const log = [
      { type: 'user/message', seq: 1, time: NOW + 1, data: {} },
      record(2, first),
      { type: 'assistant/message', seq: 3, time: NOW + 3, data: {} },
      record(4, second),
      { type: 'turn/end', seq: 5, time: NOW + 5, data: {} },
    ]
    // 模拟进程重启：从空状态重新回放持久化日志。
    const replayed = log.reduce((state, event) => applyKtRewindProjection(state, event), initKtRewindProjection())
    assert.deepEqual(replayed.squad, second)
    assert.equal(replayed.squad.members.length, 1)
    assert.equal(replayed.squad.board.tasks[0].status, 'completed')
    const wire = ktRewindProjectionDefinition.wire.view(replayed)
    assert.deepEqual(wire.squad, second)
    assert.equal(ktRewindProjectionDefinition.wire.viewSchema.safeParse(wire).success, true)
  })

  it('非法/非 ignorable 载荷被拒并保留上一份快照', () => {
    const snapshot = sampleSnapshot()
    const state = applyKtRewindProjection(initKtRewindProjection(), record(3, snapshot))
    for (const bad of [
      record(4, { version: 1 }),
      record(5, { ...snapshot, version: 2 }),
      record(6, { ...snapshot, members: 'nope' }),
      record(7, { ...snapshot, board: { ...snapshot.board, total: -1 } }),
      record(8, snapshot, { ignorable: false }),
    ]) {
      assert.equal(applyKtRewindProjection(state, bad), state)
    }
  })
})

describe('持久化事件回退折叠', () => {
  it('foldTeamTasks 取每个任务最新 revision，deleted 移除', () => {
    const events = [
      { type: 'team/task', seq: 1, data: { task: { id: 'task-1', revision: 1, status: 'pending', subject: '旧标题', blockedBy: [] } } },
      { type: 'team/task', seq: 2, data: { task: { id: 'task-2', revision: 1, status: 'pending', subject: '将被删', blockedBy: [] } } },
      { type: 'team/task', seq: 3, data: { task: { id: 'task-1', revision: 2, status: 'in_progress', subject: '新标题', blockedBy: [] } } },
      { type: 'team/task', seq: 4, data: { task: { id: 'task-2', revision: 2, status: 'deleted', subject: '将被删', blockedBy: [] } } },
      { type: 'turn/start', seq: 5, data: {} },
    ]
    const tasks = foldTeamTasks(events)
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].id, 'task-1')
    assert.equal(tasks[0].revision, 2)
    assert.equal(tasks[0].status, 'in_progress')
  })

  it('foldCatalogEntries 去重保留 subagent/catalog 成员描述', () => {
    const entries = foldCatalogEntries([
      { type: 'subagent/catalog', seq: 1, data: { version: 1, childId: 'c1', childCreatedAt: 111, mode: 'subagent', label: '写代码', name: '小北' } },
      { type: 'subagent/catalog', seq: 2, data: { version: 1, childId: 'c1', childCreatedAt: 111, mode: 'subagent', label: '重复', name: '重复' } },
      { type: 'subagent/catalog', seq: 3, data: { version: 1, childId: 'c2', childCreatedAt: 222, mode: 'external', label: '外部评审', name: '外援' } },
    ])
    assert.deepEqual(entries, [
      { id: 'c1', name: '小北', label: '写代码', mode: 'subagent', createdAt: 111 },
      { id: 'c2', name: '外援', label: '外部评审', mode: 'external', createdAt: 222 },
    ])
  })
})
