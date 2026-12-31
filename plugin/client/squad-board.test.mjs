// client/squad-board.test.mjs — 小队 Live board 只读 view-model：谁在做什么、卡在哪、哪些验证绿、空状态与选会话。

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

await import('./index.js')
const core = globalThis.__ktRewindInternals
const NOW = 1_800_000_000_000

function sampleSnapshot(overrides = {}) {
  return {
    version: 1,
    rootSessionId: 'root-1',
    rootTitle: '发布小队',
    updatedAt: NOW - 5000,
    members: [
      { id: 'root-1', name: '队长', role: 'lead', preset: 'squad', model: 'claude-opus-4', status: 'running', taskId: null, taskSubject: null, taskStatus: null, recentAt: NOW - 1000 },
      { id: 'm1', name: '阿青', role: 'member', preset: 'executor', model: 'gpt-5-codex', status: 'done', taskId: 'task-1', taskSubject: '搭投影骨架', taskStatus: 'completed', recentAt: NOW - 90_000 },
      { id: 'm2', name: '小北', role: 'member', preset: 'worker', model: 'deepseek-v4', status: 'running', taskId: 'task-2', taskSubject: '写三栏面板', taskStatus: 'in_progress', recentAt: NOW - 4000 },
      { id: 'm3', name: '阿南', role: 'member', preset: 'reviewer', model: 'claude-sonnet-4', status: 'waiting', taskId: 'task-3', taskSubject: '接星标', taskStatus: 'pending', recentAt: NOW - 30_000 },
    ],
    board: {
      total: 4,
      pending: 2,
      inProgress: 1,
      completed: 1,
      ready: 1,
      blocked: 1,
      tasks: [
        { id: 'task-1', subject: '搭投影骨架', description: '折叠 squad 快照', status: 'completed', ownerId: 'm1', ownerName: '阿青', blockedBy: [], blockers: [], ready: false, blocked: false, writeScopes: ['lib'], writeScopeWarnings: [] },
        { id: 'task-2', subject: '写三栏面板', description: '成员 / 任务 / 台账', status: 'in_progress', ownerId: 'm2', ownerName: '小北', blockedBy: ['task-1'], blockers: [{ id: 'task-1', status: 'completed', subject: '搭投影骨架' }], ready: false, blocked: false, writeScopes: ['client/src'], writeScopeWarnings: ['task-4 也改 client/src'] },
        { id: 'task-3', subject: '接星标', description: '', status: 'pending', ownerId: 'm3', ownerName: '阿南', blockedBy: ['task-2'], blockers: [{ id: 'task-2', status: 'in_progress', subject: '写三栏面板' }], ready: false, blocked: true, writeScopes: [], writeScopeWarnings: [] },
        { id: 'task-4', subject: '补空状态测试', description: '无小队时显示空态', status: 'pending', ownerId: null, ownerName: null, blockedBy: ['task-1'], blockers: [{ id: 'task-1', status: 'completed', subject: '搭投影骨架' }], ready: true, blocked: false, writeScopes: ['test'], writeScopeWarnings: [] },
      ],
    },
    ledger: [
      { id: 'l-2', ts: new Date(NOW - 10_000).toISOString(), task: 'task-2', command: 'npm run lint', exitCode: 1, passed: false, cwd: '/work/repo', fingerprint: 'deadbeef0123456789', scope: ['client'], actor: '小北' },
      { id: 'l-1', ts: new Date(NOW - 120_000).toISOString(), task: 'task-1', command: 'npm run test:unit', exitCode: 0, passed: true, cwd: '/work/repo', fingerprint: 'abcdef0123456789abcdef', scope: ['lib'], actor: '阿青' },
    ],
    ...overrides,
  }
}

test('buildSquadBoardViewModel：成员栏说清谁在做什么、状态/预设/模型/认领/最近活动', () => {
  const vm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW, sessionTitle: '发布小队会话' })
  assert.equal(vm.hasSquad, true)
  assert.deepEqual(vm.header, {
    sessionId: 'root-1',
    title: '发布小队会话',
    updatedLabel: '更新于 刚刚',
    readOnlyLabel: '只读',
  })
  assert.deepEqual(vm.summary, { members: 4, tasks: 4, ledger: 2, green: 1, red: 1 })
  assert.deepEqual(vm.columns.members.map(m => [m.name, m.roleLabel, m.statusLabel, m.statusTone, m.taskLabel, m.activityLabel]), [
    ['队长', '队长', '进行中', 'accent', '未认领任务', '刚刚'],
    ['阿青', '成员', '已完成', 'good', 'task-1 · 搭投影骨架', '1 分钟前'],
    ['小北', '成员', '进行中', 'accent', 'task-2 · 写三栏面板', '刚刚'],
    ['阿南', '成员', '停在中途', 'warn', 'task-3 · 接星标', '30 秒前'],
  ])
  assert.equal(vm.columns.members[2].presetLabel, 'worker')
  assert.equal(vm.columns.members[2].modelLabel, 'deepseek-v4')
})

test('buildSquadBoardViewModel：任务栏展示卡在哪、可认领、执行中、完成与写范围提醒', () => {
  const vm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW })
  assert.deepEqual(
    { total: vm.board.total, pending: vm.board.pending, inProgress: vm.board.inProgress, completed: vm.board.completed, ready: vm.board.ready, blocked: vm.board.blocked },
    { total: 4, pending: 2, inProgress: 1, completed: 1, ready: 1, blocked: 1 },
  )
  const byId = Object.fromEntries(vm.columns.tasks.map(t => [t.id, t]))
  assert.equal(byId['task-3'].locationLabel, '卡在等待 task-2 · 写三栏面板（进行中）')
  assert.equal(byId['task-3'].blocked, true)
  assert.equal(byId['task-3'].ready, false)
  assert.equal(byId['task-3'].statusTone, 'warn')
  assert.equal(byId['task-4'].locationLabel, '可认领（无阻塞）')
  assert.equal(byId['task-4'].ready, true)
  assert.equal(byId['task-4'].statusTone, 'neutral')
  assert.equal(byId['task-2'].locationLabel, '执行中：小北')
  assert.equal(byId['task-2'].warningLabel, '写范围提醒：task-4 也改 client/src')
  assert.equal(byId['task-1'].locationLabel, '已完成，无阻塞')
  assert.equal(byId['task-1'].statusTone, 'good')
})

test('buildSquadBoardViewModel：台账证据展示通过/失败徽标、命令、退出码、指纹与执行者', () => {
  const vm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW })
  assert.deepEqual(vm.columns.ledger.map(e => [e.id, e.passed, e.verdictLabel, e.verdictTone, e.exitLabel, e.command]), [
    ['l-2', false, '失败', 'danger', 'exit 1', 'npm run lint'],
    ['l-1', true, '通过', 'good', 'exit 0', 'npm run test:unit'],
  ])
  assert.deepEqual(vm.columns.ledger.map(e => [e.taskLabel, e.actorLabel, e.fingerprintShort, e.scopeLabel, e.timeLabel]), [
    ['task-2', '小北', 'deadbeef0123', 'client', '10 秒前'],
    ['task-1', '阿青', 'abcdef012345', 'lib', '2 分钟前'],
  ])
  assert.equal(vm.summary.green, 1)
  assert.equal(vm.summary.red, 1)
})

test('空状态：无小队或快照残缺时明确空态、不抛错', () => {
  for (const snapshot of [null, undefined, {}, { members: [], board: { tasks: [] }, ledger: [] }, { version: 1, members: 'broken' }]) {
    const vm = core.buildSquadBoardViewModel(snapshot, { now: NOW })
    assert.equal(vm.hasSquad, false)
    assert.equal(vm.emptyTitle, '当前没有小队')
    assert.match(vm.emptyDesc, /squad 预设/u)
    assert.deepEqual(vm.columns, { members: [], tasks: [], ledger: [] })
    assert.deepEqual(vm.summary, { members: 0, tasks: 0, ledger: 0, green: 0, red: 0 })
    assert.equal(vm.header.readOnlyLabel, '只读')
  }
  assert.equal(core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW }).hasSquad, true)
})

test('pickSquadSession：优先当前会话的 squad 投影，否则取最近更新的一份；无 squad 返回 null', () => {
  const base = sampleSnapshot()
  const listState = {
    ids: ['s1', 's2', 's3'],
    byId: {
      s1: { title: '普通会话', updatedAt: NOW },
      s2: { title: '副小队会话', updatedAt: NOW - 1000 },
      s3: { title: '最新小队会话', updatedAt: NOW - 100 },
    },
    projectionsBySession: {
      s1: { values: { 'kt-rewind': { version: 1, hidden: [] } } },
      s2: { values: { 'kt-rewind': { version: 1, hidden: [], squad: { ...base, rootSessionId: 'root-2', updatedAt: NOW - 1000 } } } },
      s3: { values: { 'kt-rewind': { version: 1, hidden: [], squad: { ...base, rootSessionId: 'root-3', updatedAt: NOW - 100 } } } },
    },
  }
  assert.equal(core.pickSquadSession(listState, 's1').sessionId, 's3')
  assert.equal(core.pickSquadSession(listState, 's2').sessionId, 's2')
  assert.equal(core.pickSquadSession(listState, 's2').title, '副小队会话')
  assert.equal(core.pickSquadSession({ ids: ['s1'], byId: { s1: { title: '普通' } }, projectionsBySession: { s1: { values: { 'kt-rewind': { version: 1, hidden: [] } } } } }, 's1'), null)
  assert.equal(core.pickSquadSession(null, 's1'), null)
  assert.equal(core.pickSquadSession({}, undefined), null)
})

test('formatSquadRelativeTime：最近活动时间中文相对文案', () => {
  assert.equal(core.formatSquadRelativeTime(NOW - 3000, NOW), '刚刚')
  assert.equal(core.formatSquadRelativeTime(NOW - 12_000, NOW), '12 秒前')
  assert.equal(core.formatSquadRelativeTime(NOW - 5 * 60_000, NOW), '5 分钟前')
  assert.equal(core.formatSquadRelativeTime(NOW - 2 * 3600_000, NOW), '2 小时前')
  assert.equal(core.formatSquadRelativeTime(NOW - 3 * 86400_000, NOW), '3 天前')
  assert.equal(core.formatSquadRelativeTime(null, NOW), '暂无活动')
  assert.match(core.formatSquadRelativeTime(NOW - 40 * 86400_000, NOW), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u)
})

test('设置页「小队」子页签与独立面板已接入生成物（只读、无 steering 控件）', () => {
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  assert.ok(source.indexOf('function SquadBoardPanel()') < source.indexOf('return module.exports'), '面板分片必须在 factory 返回前进入闭包')
  assert.match(source, /id: 'squad', label: '小队', icon: 'users'/u)
  assert.match(source, /if \(keyName === 'squad'\) return createElement\(SquadBoardPanel\)/u)
  assert.match(source, /function SquadBoardPanel\(\)/u)
  // 仅订阅 sessions 列表投影并渲染；不调用 remote、不提供按钮/输入控件。
  const panelStart = source.indexOf('function SquadBoardPanel()')
  const panelEnd = source.indexOf('function ', panelStart + 10)
  const panelSource = source.slice(panelStart, panelEnd === -1 ? undefined : panelEnd)
  assert.doesNotMatch(panelSource, /onClick|remote\.|contentEditable|<input|<button/u)
  assert.doesNotMatch(panelSource, /ktBtn|ktBtnProps/u)
})
