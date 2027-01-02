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
    on(name, callback, options) {
      handlers.set(name, { callback, options })
      return () => { if (handlers.get(name)?.callback === callback) handlers.delete(name) }
    },
    emit(name, ...args) { handlers.get(name)?.callback(...args) },
  }
  return { ctx, root, childA, childB, childC, childD, agentA, agentB, dataDir, handlers }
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

  it('真实会话已追加 team/task + subagent/catalog 事件与台账：squadBoardGet 返回完整 JSON 并补写 projection，完成后同步更新', async () => {
    const app = await mountPlugin()
    try {
      const root = await createLiveSession(app.root, 'squad-root-q', { cwd: '/work/proj', agentPreset: 'squad' })
      await createLiveSession(app.root, 'squad-child-q', { cwd: '/work/proj', parentSession: 'squad-root-q', agentPreset: 'verifier' })
      root.append('team/task', { task: { id: 'task-q1', revision: 1, subject: '实机任务进行中', description: '验证主动查询', status: 'in_progress', ownerId: 'squad-child-q', ownerName: '验证员', blockedBy: [], writeScopes: ['client/src'] } })
      root.append('subagent/catalog', { version: 1, childId: 'squad-child-q', childCreatedAt: NOW - 1000, mode: 'subagent', label: '验证', name: '验证员' })
      await writeLedger(app.dataDir, 'squad-root-q', [
        ledgerEntry('q-1', 0, { command: 'npm run test:unit', actor: '验证员', ts: new Date(NOW - 5000).toISOString() }),
        ledgerEntry('q-2', 1, { command: 'npm run lint', actor: '验证员', ts: new Date(NOW - 1000).toISOString() }),
      ])
      const remote = app.root.get('ktRewind')

      const raw = await remote.tidyCall(JSON.stringify({ op: 'squadBoardGet', sessionId: 'squad-root-q' }))
      assert.equal(raw.ok, true)
      const data = JSON.parse(raw.json)
      assert.ok(data.snapshot, '显式根会话应返回完整快照')
      // #54：响应附带可切换的小队根列表，旧 snapshot 字段不变。
      assert.equal(Array.isArray(data.roots), true)
      assert.deepEqual(data.roots.map(r => [r.sessionId, r.isRoot, r.taskCount, r.boardEmpty]), [['squad-root-q', true, 1, false]])
      const snapshot = data.snapshot
      assert.equal(snapshot.rootSessionId, 'squad-root-q')
      assert.deepEqual(snapshot.board.tasks.map(t => [t.id, t.status, t.ownerId, t.subject]), [
        ['task-q1', 'in_progress', 'squad-child-q', '实机任务进行中'],
      ])
      assert.deepEqual(snapshot.members.map(m => [m.id, m.role, m.preset, m.name]), [
        ['squad-root-q', 'lead', 'squad', '队长'],
        ['squad-child-q', 'member', 'verifier', '验证员'],
      ])
      assert.deepEqual(snapshot.ledger.map(e => [e.id, e.passed, e.actor]), [
        ['q-2', false, '验证员'],
        ['q-1', true, '验证员'],
      ])

      // 主动查询刷新时把 squad 快照写回会话日志/projection，面板无需等列表推送。
      const projected = app.root.sessionProjections.snapshot(root).values['kt-rewind']?.squad
      assert.equal(projected.rootSessionId, 'squad-root-q')
      assert.equal(projected.board.tasks[0].status, 'in_progress')
      assert.equal(root.snapshotEvents().filter(event => event.type === SQUAD_RECORD_TYPE).length >= 1, true)

      // 传入小队子会话 id → 沿 parentSession 上溯到根。
      const childRaw = await remote.tidyCall(JSON.stringify({ op: 'squadBoardGet', sessionId: 'squad-child-q' }))
      assert.equal(childRaw.ok, true)
      assert.equal(JSON.parse(childRaw.json).snapshot.rootSessionId, 'squad-root-q')
      // 未传 sessionId / 传非小队会话 id → 回退到最近活动的 squad 根。
      const fallbackRaw = await remote.tidyCall(JSON.stringify({ op: 'squadBoardGet' }))
      assert.equal(JSON.parse(fallbackRaw.json).snapshot.rootSessionId, 'squad-root-q')
      const nonSquadRaw = await remote.tidyCall(JSON.stringify({ op: 'squadBoardGet', sessionId: String(app.session.id) }))
      assert.equal(JSON.parse(nonSquadRaw.json).snapshot.rootSessionId, 'squad-root-q')

      // 任务完成 → 再次查询立即看到 completed；认领成员状态随之变为 done。
      root.append('team/task', { task: { id: 'task-q1', revision: 2, subject: '实机任务进行中', description: '验证主动查询', status: 'completed', ownerId: 'squad-child-q', ownerName: '验证员', blockedBy: [], writeScopes: ['client/src'] } })
      const completedRaw = await remote.tidyCall(JSON.stringify({ op: 'squadBoardGet', sessionId: 'squad-root-q' }))
      const completed = JSON.parse(completedRaw.json).snapshot
      assert.equal(completed.board.tasks[0].status, 'completed')
      assert.equal(completed.board.completed, 1)
      assert.equal(completed.board.inProgress, 0)
      assert.equal(completed.members.find(m => m.id === 'squad-child-q').status, 'done')
      assert.equal(app.root.sessionProjections.snapshot(root).values['kt-rewind'].squad.board.tasks[0].status, 'completed')

      // 台账写入新验证记录（无会话事件）→ 查询触发 refresh 拾取并追加。
      await fs.appendFile(squadLedgerPath(app.dataDir, 'squad-root-q'), JSON.stringify(ledgerEntry('q-3', 0, { command: 'npm run verify', actor: '验证员', ts: new Date(NOW).toISOString() })) + '\n')
      const latestRaw = await remote.tidyCall(JSON.stringify({ op: 'squadBoardGet', sessionId: 'squad-root-q' }))
      const latest = JSON.parse(latestRaw.json).snapshot
      assert.deepEqual(latest.ledger.map(e => [e.id, e.passed]), [['q-3', true], ['q-2', false], ['q-1', true]])
    } finally {
      await app.dispose()
    }
  })

  it('无小队运行：squadBoardGet 返回 {ok:true,json:"{\\"snapshot\\":null,\\"roots\\":[]}"} 且不写记录', async () => {
    const app = await mountPlugin()
    try {
      const remote = app.root.get('ktRewind')
      const withId = await remote.tidyCall(JSON.stringify({ op: 'squadBoardGet', sessionId: String(app.session.id) }))
      assert.deepEqual(withId, { ok: true, json: '{"snapshot":null,"roots":[]}' })
      const withoutId = await remote.tidyCall(JSON.stringify({ op: 'squadBoardGet' }))
      assert.deepEqual(withoutId, { ok: true, json: '{"snapshot":null,"roots":[]}' })
    } finally {
      await app.dispose()
    }
  })
})

describe('squad-board getLiveSnapshot 主动查询（根/子会话/最近回退/无小队）', () => {
  it('显式根即时返回成员/任务/台账并因新台账追加投影记录；子会话 id 映射回根', async () => {
    const dataDir = await fs.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'kt-rewind-squad-query-'))
    try {
      await writeLedger(dataDir, 'root-1', [ledgerEntry('l-1', 0)])
      const world = makeFakeTeamWorld(dataDir)
      const records = []
      const host = createSquadBoardHost({
        ctx: world.ctx,
        dataDirOf: () => dataDir,
        pollMs: 0,
        refreshDelayMs: 5,
        minAppendIntervalMs: 0,
        now: () => NOW,
        warn: () => {},
        appendRecord: (session, type, data) => { records.push({ sessionId: session.id, type, data }); return { type, data } },
      })
      try {
        // 启动即 discoverRoots + tick 写入首份；
        assert.equal(records.length, 1)
        assert.equal(records[0].sessionId, 'root-1')
        const snapshot = host.getLiveSnapshot('root-1')
        assert.ok(snapshot)
        assert.equal(snapshot.rootSessionId, 'root-1')
        assert.deepEqual(snapshot.board.tasks.map(t => t.id), ['task-1', 'task-2', 'task-3'])
        assert.equal(snapshot.members.length, 5)
        assert.deepEqual(snapshot.ledger.map(e => e.id), ['l-1'])
        assert.equal(records.length, 1, '内容未变不重复追加')

        // 台账文件新增记录后主动查询会 refresh 并追加写入，面板可立即看到。
        await fs.appendFile(squadLedgerPath(dataDir, 'root-1'), JSON.stringify(ledgerEntry('l-2', 1, { command: 'npm run lint', ts: new Date(NOW).toISOString() })) + '\n')
        const refreshed = host.getLiveSnapshot('root-1')
        assert.deepEqual(refreshed.ledger.map(e => [e.id, e.passed]), [['l-2', false], ['l-1', true]])
        assert.equal(records.length, 2)
        assert.equal(records[1].type, SQUAD_RECORD_TYPE)
        assert.deepEqual(records[1].data, refreshed)

        // 传子会话 id 沿 parentSession 找到根，返回同一根快照且不额外追加。
        for (const childId of ['child-a', 'child-b', 'child-c', 'child-d']) {
          const viaChild = host.getLiveSnapshot(childId)
          assert.equal(viaChild.rootSessionId, 'root-1')
          assert.deepEqual(viaChild.board.tasks.map(t => t.id), ['task-1', 'task-2', 'task-3'])
        }
        assert.equal(records.length, 2)
        // 对象形式入参与未知 id 兼容。
        assert.equal(host.getLiveSnapshot({ sessionId: 'child-a' }).rootSessionId, 'root-1')
        assert.equal(host.getLiveSnapshot('missing-session').rootSessionId, 'root-1')
        assert.equal(records.length, 2)
      } finally {
        host.dispose()
      }
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  })

  it('无参/非 squad 当前 id 回退到最近活动的 squad 根；对象 parentSession 可上溯；无小队返回 null 不抛异常', async () => {
    const rootOld = fakeSession({ id: 'root-old', header: { agentPreset: 'squad', createdAt: NOW - 50_000 }, events: [{ seq: 1, time: NOW - 10_000, type: 'turn/start', data: {} }], title: '旧队' })
    const rootNew = fakeSession({ id: 'root-new', header: { agentPreset: 'squad', createdAt: NOW - 9000 }, events: [{ seq: 1, time: NOW - 1000, type: 'turn/start', data: {} }], title: '新队' })
    const plain = fakeSession({ id: 'plain', header: {}, events: [{ seq: 1, time: NOW - 500, type: 'turn/start', data: {} }] })
    const childObj = fakeSession({ id: 'child-obj', header: { agentPreset: 'worker', parentSession: { id: 'root-old' } }, events: [{ seq: 1, time: NOW - 400, type: 'turn/start', data: {} }] })
    const all = new Map([
      ['root-old', { id: 'root-old', session: rootOld, running: false }],
      ['root-new', { id: 'root-new', session: rootNew, running: false }],
      ['plain', { id: 'plain', session: plain, running: true }],
      ['child-obj', { id: 'child-obj', session: childObj, running: false }],
    ])
    const ctx = {
      get(name) {
        if (name === 'agents') return { list: () => [...all.values()], get: id => all.get(id) }
        if (name === 'sessions') return { get: id => all.get(id)?.session, list: () => [...all.values()].map(item => item.session) }
        return undefined
      },
      on() { return () => {} },
    }
    const records = []
    const host = createSquadBoardHost({ ctx, pollMs: 0, now: () => NOW, warn: () => {}, appendRecord: (session, type, data) => { records.push({ sessionId: session.id, type, data }); return { type, data } } })
    try {
      // 启动立即扫描两个 squad 根并各写入一份快照。
      assert.deepEqual(records.map(r => r.sessionId).sort(), ['root-new', 'root-old'])
      assert.equal(host.getLiveSnapshot().rootSessionId, 'root-new')
      assert.equal(host.getLiveSnapshot(undefined).rootSessionId, 'root-new')
      assert.equal(host.getLiveSnapshot('').rootSessionId, 'root-new')
      assert.equal(host.getLiveSnapshot('plain').rootSessionId, 'root-new')
      // 显式旧根仍优先返回旧根。
      assert.equal(host.getLiveSnapshot('root-old').rootSessionId, 'root-old')
      // 子会话 header.parentSession 为对象时也能上溯。
      assert.equal(host.getLiveSnapshot('child-obj').rootSessionId, 'root-old')
      assert.equal(host.getLiveSnapshot('no-such-id').rootSessionId, 'root-new')
      assert.equal(records.length, 2)
    } finally {
      host.dispose()
    }

    // 无小队/服务异常：返回 null 且绝不抛异常。
    const emptyHost = createSquadBoardHost({ ctx: { get: () => undefined, on: () => () => {} }, pollMs: 0, appendRecord: () => { throw new Error('不应写入') } })
    assert.equal(emptyHost.getLiveSnapshot(), null)
    assert.equal(emptyHost.getLiveSnapshot('plain'), null)
    emptyHost.dispose()
    assert.equal(emptyHost.getLiveSnapshot('plain'), null)
    const brokenHost = createSquadBoardHost({ ctx: { get() { throw new Error('service offline') }, on() { return () => {} } }, pollMs: 0, appendRecord: () => {} })
    assert.equal(brokenHost.getLiveSnapshot('root-1'), null)
    brokenHost.dispose()
  })

  it('#26 回归：standard 创建后切 squad（header 不变、只记选择事件）能判定为小队根；切回 standard 返回 null', async () => {
    const events = [
      { seq: 1, time: NOW - 9000, type: 'turn/start', data: {} },
      { seq: 5, time: NOW - 8000, type: 'agent-preset/selected', data: { agentPreset: 'squad' } },
      { seq: 6, time: NOW - 1000, type: 'team/task', data: { task: { id: 'task-1', revision: 1, subject: '建文件', description: '', status: 'in_progress', ownerId: 'child-a', ownerName: '小北', blockedBy: [], writeScopes: [] } } },
    ]
    const root = fakeSession({ id: 'root-ui', header: { agentPreset: 'standard', createdAt: NOW - 10_000 }, events, running: true, title: 'UI 切预设的小队' })
    const child = fakeSession({ id: 'child-a', header: { parentSession: 'root-ui', agentPreset: 'engineer' }, events: [{ seq: 1, time: NOW - 500, type: 'turn/start', data: {} }], running: true })
    const all = new Map([
      ['root-ui', { id: 'root-ui', session: root, running: true }],
      ['child-a', { id: 'child-a', session: child, running: true }],
    ])
    const ctx = {
      get(name) {
        if (name === 'agents') return { list: () => [...all.values()], get: id => all.get(id) }
        if (name === 'sessions') return { get: id => all.get(id)?.session, list: () => [...all.values()].map(item => item.session) }
        return undefined
      },
      on() { return () => {} },
    }
    const host = createSquadBoardHost({ ctx, pollMs: 0, now: () => NOW, warn: () => {}, appendRecord: (session, type, data) => ({ type, data }) })
    try {
      const snapshot = host.getLiveSnapshot('root-ui')
      assert.equal(snapshot?.rootSessionId, 'root-ui')
      assert.deepEqual(snapshot.board.tasks.map(t => t.id), ["task-1"])
      assert.equal(host.getLiveSnapshot('child-a')?.rootSessionId, 'root-ui')
      // 切回 standard：最后一条选择事件为准，不再是小队根。
      events.push({ seq: 7, time: NOW, type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
      assert.equal(host.getLiveSnapshot('root-ui'), null)
    } finally {
      host.dispose()
    }
  })

  it('session/event 以 {global:true} 订阅；单参 event.session 与两参 (session,event) 都能把子会话活动映射回 squad 根并刷新', async () => {
    const dataDir = await fs.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'kt-rewind-squad-global-'))
    try {
      const world = makeFakeTeamWorld(dataDir)
      const records = []
      const host = createSquadBoardHost({
        ctx: world.ctx,
        dataDirOf: () => dataDir,
        pollMs: 0,
        refreshDelayMs: 5,
        minAppendIntervalMs: 0,
        now: () => NOW,
        warn: () => {},
        appendRecord: (session, type, data) => { records.push({ sessionId: session.id, type, data }); return { type, data } },
      })
      try {
        const subscription = world.handlers.get('session/event')
        assert.ok(subscription && typeof subscription.callback === 'function')
        assert.equal(subscription.options?.global, true, 'session/event 应申请全局订阅以收到子会话事件')
        assert.equal(records.length, 1)
        // 子会话单参事件（global 派发 event.session）→ 找到根，刷新成员活动时间/状态并追加。
        world.agentA.running = false
        world.childA.running = false
        world.childA.events.push({ seq: 2, time: NOW, type: 'turn/end', data: {} })
        world.ctx.emit('session/event', { session: world.childA, type: 'turn/end', seq: 2, time: NOW, data: {} })
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.equal(records.length, 2)
        assert.equal(records[1].sessionId, 'root-1')
        assert.equal(records[1].data.members.find(m => m.id === 'child-a').status, 'waiting')
        assert.equal(records[1].data.members.find(m => m.id === 'child-a').recentAt, NOW)
        // 两参 (session,event) 同样生效（root 自身任务板事件）。
        world.root.events.push({ seq: 11, time: NOW + 1, type: 'team/task', data: { task: { id: 'task-5', revision: 1, subject: '全局事件新增任务', status: 'pending', blockedBy: [], writeScopes: [] } } })
        world.ctx.emit('session/event', world.root, { type: 'team/task', seq: 11, time: NOW + 1, data: {} })
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.equal(records.length, 3)
        assert.equal(records[2].sessionId, 'root-1')
        assert.equal(records[2].data.board.tasks.some(t => t.id === 'task-5'), true)
      } finally {
        host.dispose()
      }
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true })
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

// #54：多小队根世界 —— 活跃根（有成员在跑）+ 两个只读根（最近/更旧），以及一个仅 sessions.get 可见的已关闭旧根。
function makeRootsWorld() {
  const runningEvents = [
    { seq: 1, time: NOW - 4000, type: 'subagent/catalog', data: { version: 1, childId: 'run-child', childCreatedAt: NOW - 3900, mode: 'subagent', label: '执行', name: '小北' } },
    { seq: 2, time: NOW - 3500, type: 'team/task', data: { task: { id: 'run-task-1', revision: 1, subject: '修复 #54', description: '', status: 'in_progress', ownerId: 'run-child', ownerName: '小北', blockedBy: [], writeScopes: [] } } },
    { seq: 3, time: NOW - 1000, type: 'turn/end', data: {} },
  ]
  const rootRun = fakeSession({ id: 'root-run', header: { agentPreset: 'squad' }, events: runningEvents, running: true, model: 'claude-opus-4', title: '活跃小队' })
  const childRun = fakeSession({ id: 'run-child', header: { parentSession: 'root-run', agentPreset: 'executor' }, events: [{ seq: 1, time: NOW - 500, type: 'turn/start', data: {} }], running: true, model: 'gpt-5-codex' })
  // 只读根时间戳刻意比活跃根更新：排序不得把它当成活跃排到前面。
  const rootIdle = fakeSession({ id: 'root-idle', header: { agentPreset: 'squad' }, events: [{ seq: 1, time: NOW - 100, type: 'turn/end', data: {} }], running: false, model: 'claude-opus-4', title: '刚结束的空板' })
  const rootOld = fakeSession({ id: 'root-old', header: { agentPreset: 'squad' }, events: [{ seq: 1, time: NOW - 900000, type: 'turn/end', data: {} }], running: false, model: 'deepseek-v4', title: '旧交接' })
  const rootClosed = fakeSession({ id: 'root-closed', header: { agentPreset: 'squad' }, events: [{ seq: 1, time: NOW - 50, type: 'turn/end', data: {} }], running: false, model: '', title: '已关闭旧交接' })
  const all = new Map([
    ['root-run', { id: 'root-run', session: rootRun, running: true }],
    ['run-child', { id: 'run-child', session: childRun, running: true }],
    ['root-idle', { id: 'root-idle', session: rootIdle, running: false }],
    ['root-old', { id: 'root-old', session: rootOld, running: false }],
  ])
  const sessionsById = new Map([...all.entries(), ['root-closed', { id: 'root-closed', session: rootClosed, running: false }]])
  const listed = [rootRun, childRun, rootIdle, rootOld]
  const ctx = {
    get(name) {
      if (name === 'agents') {
        const list = [...all.values()]
        return { list: () => list, get: id => list.find(item => item.id === id) }
      }
      if (name === 'sessions') return { list: () => listed, get: id => sessionsById.get(id)?.session }
      return undefined
    },
    on() { return () => {} },
  }
  return { ctx, rootRun, childRun, rootIdle, rootOld, rootClosed }
}

describe('squad-board 根列表 listRoots（#54 可切换小队 + 读写态）', () => {
  it('字段与排序：有成员在跑优先、其次最近活动；只读根不会被当作活跃；只有旧只读根仍可列出并标只读', async () => {
    const dataDir = await fs.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'kt-rewind-squad-roots-'))
    const world = makeRootsWorld()
    const host = createSquadBoardHost({
      ctx: world.ctx,
      dataDirOf: () => dataDir,
      pollMs: 0,
      refreshDelayMs: 5,
      minAppendIntervalMs: 0,
      now: () => NOW,
      appendRecord: () => ({}),
    })
    try {
      const roots = host.listRoots()
      assert.deepEqual(roots.map(r => r.sessionId), ['root-run', 'root-idle', 'root-old'])
      assert.deepEqual(roots[0], {
        sessionId: 'root-run',
        title: '活跃小队',
        isRoot: true,
        running: true,
        runningMembers: 1,
        hasRunningMembers: true,
        taskCount: 1,
        boardEmpty: false,
        readOnly: false,
        operable: true,
        lastActivityAt: NOW - 500,
      })
      assert.deepEqual(
        roots.slice(1).map(r => [r.sessionId, r.title, r.running, r.runningMembers, r.hasRunningMembers, r.taskCount, r.boardEmpty, r.readOnly, r.operable, r.lastActivityAt]),
        [
          ['root-idle', '刚结束的空板', false, 0, false, 0, true, true, false, NOW - 100],
          ['root-old', '旧交接', false, 0, false, 0, true, true, false, NOW - 900000],
        ],
      )
    } finally {
      host.dispose()
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  })

  it('只有旧只读根时仍列出并标只读；显式查询旧根/关闭根仍返回该根快照，旧无参回退保持最近活动', async () => {
    const dataDir = await fs.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'kt-rewind-squad-roots-'))
    const world = makeRootsWorld()
    const records = []
    const host = createSquadBoardHost({
      ctx: world.ctx,
      dataDirOf: () => dataDir,
      pollMs: 0,
      refreshDelayMs: 5,
      minAppendIntervalMs: 0,
      now: () => NOW,
      appendRecord: (session, type, data) => { records.push({ sessionId: session.id, type, data }); return { type, data } },
    })
    try {
      // 旧行为兼容：显式 squad 根直回该根快照（即使只读/空板）。
      assert.equal(host.getLiveSnapshot('root-old').rootSessionId, 'root-old')
      assert.equal(host.getLiveSnapshot('root-old').board.total, 0)
      assert.equal(host.getLiveSnapshot('root-idle').rootSessionId, 'root-idle')
      assert.equal(host.getLiveSnapshot().rootSessionId, 'root-idle', '旧无参回退保持按最近活动')
      // 仅 sessions.get 可见的已关闭旧根：显式命中时仍返回快照，并被纳入根列表（只读）。
      const closed = host.getLiveSnapshot('root-closed')
      assert.equal(closed.rootSessionId, 'root-closed')
      const withClosed = host.listRoots(['root-closed'])
      assert.deepEqual(withClosed.map(r => r.sessionId), ['root-run', 'root-closed', 'root-idle', 'root-old'])
      const closedDesc = withClosed.find(r => r.sessionId === 'root-closed')
      assert.equal(closedDesc.title, '已关闭旧交接')
      assert.equal(closedDesc.readOnly, true)
      assert.equal(closedDesc.operable, false)
      assert.equal(closedDesc.runningMembers, 0)
      assert.equal(closedDesc.boardEmpty, true)
      assert.equal(closedDesc.lastActivityAt, NOW - 50)
    } finally {
      host.dispose()
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  })
})
