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

function h(type, props, ...children) {
  return { type, props: props || {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) }
}
function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}
function findAll(tree, predicate) {
  const out = []
  walk(tree, node => { if (predicate(node)) out.push(node) })
  return out
}
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children || [])
}

test('#10 设置页「小队」面板接入生成物：发消息入口是唯一写操作，无 pause/kill/改派 steering', () => {
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  assert.ok(source.indexOf('function SquadBoardPanel()') < source.indexOf('return module.exports'), '面板分片必须在 factory 返回前进入闭包')
  assert.match(source, /id: 'squad', label: '小队', icon: 'users'/u)
  assert.match(source, /if \(keyName === 'squad'\) return createElement\(SquadBoardPanel\)/u)
  assert.match(source, /function renderSquadMembersColumn\(createElement, vm, ui\)/u)
  assert.match(source, /renderSquadMembersColumn\(createElement, vm, ui\)/u)
  // 小队写操作只允许 tidyCall squadDirectSend；不出现其他 steering op / 控件命名。
  assert.match(source, /op: 'squadDirectSend'/u)
  assert.doesNotMatch(source, /squad[A-Z][A-Za-z]*(?:Pause|Kill|Stop|Steer|Reassign|Claim|Retry|Edit)[A-Za-z]*/u)
})

test('#10 成员行「发消息」按钮：成员可见、带可访问名；队长行无自发入口；无 steering 控件', () => {
  const vm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW, sessionTitle: '发布小队会话' })
  assert.deepEqual(vm.columns.members.map(m => [m.name, m.canMessage, m.messageAriaLabel]), [
    ['队长', false, '给成员 队长 发消息'],
    ['阿青', true, '给成员 阿青 发消息'],
    ['小北', true, '给成员 小北 发消息'],
    ['阿南', true, '给成员 阿南 发消息'],
  ])
  const tree = core.renderSquadMembersColumn(h, vm, { message: core.squadDirectIdleState('') })
  const openButtons = findAll(tree, node => node.type === 'button')
  assert.deepEqual(openButtons.map(node => textOf(node)), ['发消息', '发消息', '发消息'])
  assert.deepEqual(openButtons.map(node => node.props['aria-label']), ['给成员 阿青 发消息', '给成员 小北 发消息', '给成员 阿南 发消息'])
  assert.deepEqual(openButtons.map(node => node.props.title), ['给成员 阿青 发消息', '给成员 小北 发消息', '给成员 阿南 发消息'])
  const leadRow = findAll(tree, node => node.props['data-squad-member'] === 'root-1')[0]
  assert.equal(findAll(leadRow, node => node.type === 'button').length, 0)
  assert.equal(findAll(tree, node => node.type === 'input').length, 0)
  // 除「发消息」外没有任何 steering / 认领 / 编辑 / 重试按钮或链接。
  assert.equal(findAll(tree, node => node.type === 'a' || node.type === 'textarea' || node.type === 'select').length, 0)
  assert.equal(openButtons.every(node => node.props['aria-label'].startsWith('给成员 ')), true)
})

test('#10 点击发消息展开简洁输入：输入框 + 发送/取消；输入与按钮回调携带目标', () => {
  const vm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW })
  const calls = []
  const ui = {
    message: core.squadDirectDraft(core.squadDirectOpen(vm.columns.members[2]), '请补测试'),
    onOpen: member => calls.push(['open', member.id]),
    onDraft: value => calls.push(['draft', value]),
    onSubmit: () => calls.push(['submit']),
    onCancel: () => calls.push(['cancel']),
  }
  const tree = core.renderSquadMembersColumn(h, vm, ui)
  const form = findAll(tree, node => node.props['data-squad-msg-form'] === 'm2')
  assert.equal(form.length, 1)
  const input = findAll(form[0], node => node.type === 'input')[0]
  assert.deepEqual(input.props['aria-label'], '发给 小北 的消息')
  assert.equal(input.props.placeholder, '输入消息')
  assert.equal(input.props.value, '请补测试')
  input.props.onChange({ target: { value: '请补测试并更新看板' } })
  const buttons = findAll(form[0], node => node.type === 'button')
  assert.deepEqual(buttons.map(node => textOf(node)), ['发送', '取消'])
  assert.equal(buttons.every(node => node.props.type === 'button'), true)
  buttons[0].props.onClick()
  buttons[1].props.onClick()
  assert.deepEqual(calls, [
    ['draft', '请补测试并更新看板'],
    ['submit'],
    ['cancel'],
  ])
  // 输入区只有输入框 + 发送/取消 + 可选错误，没有大段说明文字。
  assert.equal(textOf(form[0]), '发送取消')
  // 其余成员仍只显示发消息入口。
  const others = findAll(tree, node => node.type === 'button' && node.props['aria-label'] && node.props['aria-label'].startsWith('给成员 '))
  assert.deepEqual(others.map(node => node.props['aria-label']), ['给成员 阿青 发消息', '给成员 阿南 发消息'])
})

test('#10 提交直连消息：参数为 squadDirectSend + 会话/成员/trim 后文本；成功清空并提示留痕', async () => {
  const vm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW })
  const open = core.squadDirectDraft(core.squadDirectOpen(vm.columns.members[2]), '  请补测试并更新看板  ')
  const sent = []
  const pending = core.submitSquadDirectMessage(open, 'root-1', async payload => {
    sent.push(payload)
    return { ok: true, data: { ok: true, targetAgentId: 'm2', trace: { recorded: true, taskId: 'task-2', revision: 2 } } }
  })
  const outcome = await pending
  assert.deepEqual(sent, [{ op: 'squadDirectSend', rootSessionId: 'root-1', targetAgentId: 'm2', text: '请补测试并更新看板' }])
  assert.equal(outcome.ok, true)
  assert.equal(outcome.sent, true)
  assert.deepEqual(outcome.state, core.squadDirectIdleState('已发送给 小北 · 已写入任务留痕'))
  // 成功后的 board 刷新由 Host 写入新快照；新视图模型的任务描述带回执留痕，输入已收起并显示发送提示。
  const refreshed = sampleSnapshot({
    updatedAt: NOW + 1000,
    board: {
      ...sampleSnapshot().board,
      tasks: sampleSnapshot().board.tasks.map(task => task.id === 'task-2'
        ? { ...task, description: '成员 / 任务 / 台账\n\n[用户直连 2026-01-01T00:00:00.000Z] 请补测试并更新看板', status: 'in_progress' }
        : task),
    },
  })
  const vm2 = core.buildSquadBoardViewModel(refreshed, { now: NOW + 2000 })
  assert.match(vm2.columns.tasks.find(task => task.id === 'task-2').description, /用户直连/u)
  const tree = core.renderSquadMembersColumn(h, vm2, { message: outcome.state })
  assert.equal(findAll(tree, node => node.type === 'input').length, 0)
  assert.equal(textOf(findAll(tree, node => node.props.role === 'status')[0]), '已发送给 小北 · 已写入任务留痕')
})

test('#10 提交失败保留草稿与目标并显示具体错误；空消息/超长/服务异常不发送', async () => {
  const vm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW })
  const open = core.squadDirectDraft(core.squadDirectOpen(vm.columns.members[2]), '请补测试')
  const fail = await core.submitSquadDirectMessage(open, 'root-1', async () => ({ ok: false, error: '发送给成员失败：队列已满' }))
  assert.equal(fail.ok, false)
  assert.equal(fail.sent, false)
  assert.equal(fail.error, '发送给成员失败：队列已满')
  assert.equal(fail.state.targetId, 'm2')
  assert.equal(fail.state.draft, '请补测试')
  assert.equal(fail.state.sending, false)
  assert.equal(fail.state.error, '发送给成员失败：队列已满')
  const tree = core.renderSquadMembersColumn(h, vm, { message: fail.state })
  const alert = findAll(tree, node => node.props.role === 'alert')[0]
  assert.equal(textOf(alert), '发送给成员失败：队列已满')
  assert.equal(findAll(tree, node => node.type === 'input').length, 1)
  assert.equal(findAll(tree, node => node.type === 'button' && textOf(node) === '发送')[0].props.disabled, false)

  const thrown = await core.submitSquadDirectMessage(open, 'root-1', async () => { throw new Error('network down') })
  assert.equal(thrown.ok, false)
  assert.match(thrown.error, /network down|连接|失败/u)
  assert.equal(thrown.state.targetId, 'm2')

  let called = 0
  const counter = async () => { called += 1; return { ok: true, data: {} } }
  const empty = await core.submitSquadDirectMessage(core.squadDirectDraft(core.squadDirectOpen(vm.columns.members[2]), '   '), 'root-1', counter)
  assert.equal(empty.ok, false)
  assert.equal(empty.error, '消息不能为空')
  assert.equal(empty.state.error, '消息不能为空')
  assert.equal(empty.state.targetId, 'm2')
  const tooLong = await core.submitSquadDirectMessage(core.squadDirectDraft(core.squadDirectOpen(vm.columns.members[2]), 'x'.repeat(4001)), 'root-1', counter)
  assert.equal(tooLong.ok, false)
  assert.match(tooLong.error, /消息过长（4001 字），上限 4000 字/u)
  const noTarget = await core.submitSquadDirectMessage(core.squadDirectIdleState(''), 'root-1', counter)
  assert.equal(noTarget.ok, false)
  assert.equal(noTarget.error, '缺少成员目标')
  const noSession = await core.submitSquadDirectMessage(open, '', counter)
  assert.equal(noSession.ok, false)
  assert.equal(noSession.error, '缺少小队会话标识')
  assert.equal(called, 0)
})

test('#10 parseSquadDirectSendResult：成功回执解析、Host 失败/校验错误原样回显、异常载荷兜底', () => {
  const ok = core.parseSquadDirectSendResult({ ok: true, value: { ok: true, json: JSON.stringify({ ok: true, targetAgentId: 'm2', trace: { recorded: true } }) } })
  assert.deepEqual(ok, { ok: true, data: { ok: true, targetAgentId: 'm2', trace: { recorded: true } } })
  const hostFail = core.parseSquadDirectSendResult({ ok: false, error: '发送给成员失败：队列已满' })
  assert.deepEqual(hostFail, { ok: false, error: '发送给成员失败：队列已满' })
  const innerFail = core.parseSquadDirectSendResult({ ok: true, value: { ok: false, error: '消息不能为空' } })
  assert.deepEqual(innerFail, { ok: false, error: '消息不能为空' })
  const badJson = core.parseSquadDirectSendResult({ ok: true, value: { ok: true, json: '{oops' } })
  assert.deepEqual(badJson, { ok: false, error: '响应 JSON 解析失败' })
  const blank = core.parseSquadDirectSendResult({ ok: true, value: { ok: true, json: '' } })
  assert.deepEqual(blank, { ok: true, data: {} })
})

test('#10 monitor 徽标：paused/stalled 在成员行显示简短异常徽标，恢复/无状态不显示', () => {
  const base = sampleSnapshot()
  const vm0 = core.buildSquadBoardViewModel(base, { now: NOW })
  assert.deepEqual(vm0.columns.members.map(m => [m.monitorStatus, m.monitorBadge]), [
    ['', null], ['', null], ['', null], ['', null],
  ])
  const tree0 = core.renderSquadMembersColumn(h, vm0, { message: core.squadDirectIdleState('') })
  assert.equal(findAll(tree0, node => node.props['data-squad-monitor'] !== undefined).length, 0)
  assert.equal(vm0.columns.members.map(m => m.monitorBadge).filter(Boolean).length, 0)

  const flagged = sampleSnapshot({
    members: base.members.map(member =>
      member.id === 'm2' ? { ...member, monitorStatus: 'paused' }
        : member.id === 'm3' ? { ...member, monitorStatus: 'stalled' }
          : member.id === 'm1' ? { ...member, monitorStatus: null }
            : member),
  })
  const vm1 = core.buildSquadBoardViewModel(flagged, { now: NOW })
  assert.deepEqual(vm1.columns.members.map(m => [m.monitorStatus, m.monitorBadge]), [
    ['', null],
    ['', null],
    ['paused', { status: 'paused', label: '配额暂停', tone: 'danger' }],
    ['stalled', { status: 'stalled', label: '无响应', tone: 'warn' }],
  ])
  const tree1 = core.renderSquadMembersColumn(h, vm1, { message: core.squadDirectIdleState('') })
  const paused = findAll(tree1, node => node.props['data-squad-monitor'] === 'paused')
  const stalled = findAll(tree1, node => node.props['data-squad-monitor'] === 'stalled')
  assert.equal(paused.length, 1)
  assert.equal(stalled.length, 1)
  assert.equal(textOf(paused[0]), '配额暂停')
  assert.equal(paused[0].props.className, 'kt-r-badge kt-r-badge-danger')
  assert.equal(paused[0].props['aria-label'], '监控状态：配额暂停')
  assert.equal(textOf(stalled[0]), '无响应')
  assert.equal(stalled[0].props.className, 'kt-r-badge kt-r-badge-warn')
  assert.equal(stalled[0].props['aria-label'], '监控状态：无响应')
  // 同行的正常角色/状态徽标仍保留。
  const m2row = findAll(tree1, node => node.props['data-squad-member'] === 'm2')[0]
  assert.equal(findAll(m2row, node => node.props.className && node.props.className.startsWith('kt-r-badge ')).length, 3)

  // 恢复后（新快照去掉 monitorStatus）徽标消失。
  const recovered = sampleSnapshot({
    members: base.members.map(member => member.id === 'm2' ? { ...member, monitorStatus: null } : member),
    updatedAt: NOW + 2000,
  })
  const vm2 = core.buildSquadBoardViewModel(recovered, { now: NOW + 3000 })
  const tree2 = core.renderSquadMembersColumn(h, vm2, { message: core.squadDirectIdleState('') })
  assert.equal(findAll(tree2, node => node.props['data-squad-monitor'] !== undefined).length, 0)
  assert.deepEqual(core.squadMonitorBadgeOf('paused'), { status: 'paused', label: '配额暂停', tone: 'danger' })
  assert.deepEqual(core.squadMonitorBadgeOf('stalled'), { status: 'stalled', label: '无响应', tone: 'warn' })
  assert.equal(core.squadMonitorBadgeOf(''), null)
  assert.equal(core.squadMonitorBadgeOf(undefined), null)
})

test('#54 buildSquadBoardViewModel 读写态：只读禁发直连并说明；可操作可发；旧宿主省略保持兼容', () => {
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })

  // 只读旧会话：徽标只读、所有成员禁发、成员栏给出切换说明。
  const readOnlyVm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW, readOnly: true })
  assert.equal(readOnlyVm.header.readOnlyLabel, '只读')
  assert.equal(readOnlyVm.readOnly, true)
  assert.equal(readOnlyVm.operable, false)
  assert.deepEqual(readOnlyVm.columns.members.map(member => member.canMessage), [false, false, false, false])
  const readOnlyTree = core.renderSquadMembersColumn(h, readOnlyVm, { message: core.squadDirectIdleState('') })
  const hint = findAll(readOnlyTree, node => node.props && node.props['data-squad-readonly-hint'] === 'true')
  assert.equal(hint.length, 1)
  assert.match(textOf(hint[0]), /只读会话：切换到可操作的小队后可给成员发消息/u)
  assert.equal(findAll(readOnlyTree, node => node.props && typeof node.props.className === 'string' && node.props.className.includes('kt-r-squad-msg-open')).length, 0)

  // 可操作活跃小队：徽标可操作、成员可发消息、没有只读说明。
  const operableVm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW, readOnly: false })
  assert.equal(operableVm.header.readOnlyLabel, '可操作')
  assert.equal(operableVm.readOnly, false)
  assert.equal(operableVm.operable, true)
  assert.deepEqual(operableVm.columns.members.map(member => member.canMessage), [false, true, true, true])
  const operableTree = core.renderSquadMembersColumn(h, operableVm, { message: core.squadDirectIdleState('') })
  assert.equal(findAll(operableTree, node => node.props && node.props['data-squad-readonly-hint'] !== undefined).length, 0)
  assert.equal(findAll(operableTree, node => node.props && typeof node.props.className === 'string' && node.props.className.includes('kt-r-squad-msg-open')).length, 3)

  // 旧宿主（响应不带 roots/readOnly）：保留旧徽标与旧行为，不误伤直连入口。
  const legacyVm = core.buildSquadBoardViewModel(sampleSnapshot(), { now: NOW })
  assert.equal(legacyVm.header.readOnlyLabel, '只读')
  assert.equal(legacyVm.readOnly, false)
  assert.equal(legacyVm.operable, false)
  assert.deepEqual(legacyVm.columns.members.map(member => member.canMessage), [false, true, true, true])
  const legacyTree = core.renderSquadMembersColumn(h, legacyVm, { message: core.squadDirectIdleState('') })
  assert.equal(findAll(legacyTree, node => node.props && node.props['data-squad-readonly-hint'] !== undefined).length, 0)
})
