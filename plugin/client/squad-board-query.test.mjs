// client/squad-board-query.test.mjs — #24 真实 SquadBoardPanel 挂载：主动查询 squadBoardGet、轮询更新、空/失败降级与卸载清 interval。
// 用假 React Hooks 运行时挂载生成的客户端组件，不依赖浏览器 DOM。

import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const NOW = 1_800_000_000_000

function sampleSnapshot(overrides = {}) {
  return {
    version: 1,
    rootSessionId: 'squad-root-1',
    rootTitle: '实机小队',
    updatedAt: NOW,
    members: [
      { id: 'squad-root-1', name: '队长', role: 'lead', preset: 'squad', model: 'claude-opus-4', status: 'running', taskId: null, taskSubject: null, taskStatus: null, recentAt: NOW - 5000 },
      { id: 'm-verifier', name: '验证员', role: 'member', preset: 'verifier', model: 'gpt-5-codex', status: 'running', taskId: 'task-2', taskSubject: '验证面板', taskStatus: 'in_progress', recentAt: NOW - 1000 },
    ],
    board: {
      total: 1,
      pending: 0,
      inProgress: 1,
      completed: 0,
      ready: 0,
      blocked: 0,
      tasks: [
        { id: 'task-2', subject: '验证面板', description: '检查三栏', status: 'in_progress', ownerId: 'm-verifier', ownerName: '验证员', blockedBy: [], blockers: [], ready: false, blocked: false, writeScopes: ['client/src'], writeScopeWarnings: [] },
      ],
    },
    ledger: [
      { id: 'v-2', ts: new Date(NOW - 1000).toISOString(), task: 'task-2', command: 'npm run test:unit', exitCode: 1, passed: false, cwd: '/work/repo', fingerprint: 'deadbeef0123456789', scope: ['lib'], actor: 'verifier' },
      { id: 'v-1', ts: new Date(NOW - 3000).toISOString(), task: 'task-2', command: 'npm run verify', exitCode: 0, passed: true, cwd: '/work/repo', fingerprint: 'abcdef0123456789', scope: ['lib'], actor: 'verifier' },
    ],
    ...overrides,
  }
}

function completedSnapshot() {
  const base = sampleSnapshot()
  return sampleSnapshot({
    updatedAt: NOW + 3000,
    members: base.members.map(m => m.id === 'm-verifier' ? { ...m, status: 'done', taskStatus: 'completed' } : m),
    board: { total: 1, pending: 0, inProgress: 0, completed: 1, ready: 0, blocked: 0, tasks: [{ ...base.board.tasks[0], status: 'completed', ownerName: '验证员' }] },
    ledger: [
      { id: 'v-3', ts: new Date(NOW + 2000).toISOString(), task: 'task-2', command: 'npm run verify', exitCode: 0, passed: true, cwd: '/work/repo', fingerprint: 'feedface0123456789', scope: ['lib'], actor: 'verifier' },
      ...base.ledger,
    ],
  })
}

function tidyOk(snapshot) {
  return { ok: true, value: { ok: true, json: JSON.stringify({ snapshot }) } }
}

function createFakeList(initialState) {
  let state = initialState
  const listeners = new Set()
  return {
    getSnapshot() { return state },
    subscribe(callback) {
      listeners.add(callback)
      return () => { listeners.delete(callback) }
    },
    set(next) {
      state = typeof next === 'function' ? next(state) : next
      for (const listener of Array.from(listeners)) listener()
    },
    listenerCount() { return listeners.size },
  }
}

function emptyListState() {
  return { ids: [], byId: {}, projectionsBySession: {} }
}

function projectionListState(snapshot) {
  return {
    ids: ['squad-root-1'],
    byId: { 'squad-root-1': { title: '列表里的旧标题', updatedAt: NOW - 10_000 } },
    projectionsBySession: { 'squad-root-1': { values: { 'kt-rewind': { version: 1, hidden: [], squad: snapshot } } } },
  }
}

function depsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false
  for (let index = 0; index < a.length; index += 1) {
    if (!Object.is(a[index], b[index])) return false
  }
  return true
}

function createHookRuntime() {
  const hooks = []
  let cursor = 0
  let mounted = false
  let scheduled = false
  let component = null
  let props = null
  let tree = null
  let pendingEffects = []
  let rendering = false
  let dirty = false

  function schedule() {
    if (!mounted || scheduled) return
    scheduled = true
    Promise.resolve().then(() => {
      scheduled = false
      if (mounted) render()
    })
  }

  function render() {
    if (!mounted) return
    if (rendering) { dirty = true; return }
    rendering = true
    cursor = 0
    pendingEffects = []
    const nextTree = component(props)
    rendering = false
    tree = nextTree
    for (const pending of pendingEffects) {
      const slot = pending.slot
      const previous = slot.effect
      if (previous && depsEqual(previous.deps, pending.deps)) continue
      if (previous && typeof previous.cleanup === 'function') {
        try { previous.cleanup() } catch { /* noop */ }
      }
      const cleanup = pending.fn()
      slot.effect = { deps: pending.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
    }
    if (dirty) { dirty = false; render() }
  }

  function useSlot() {
    const index = cursor
    cursor += 1
    if (!hooks[index]) hooks[index] = {}
    return hooks[index]
  }

  const react = {
    Fragment: 'Fragment',
    createElement(type, propsArg, ...children) {
      const normalized = []
      const push = (item) => {
        if (Array.isArray(item)) item.forEach(push)
        else if (item !== undefined && item !== null && item !== false && item !== true) normalized.push(item)
      }
      children.forEach(push)
      return { type, props: propsArg ? { ...propsArg } : {}, children: normalized }
    },
    useState(initial) {
      const slot = useSlot()
      if (slot.stateInitialized !== true) {
        slot.stateValue = typeof initial === 'function' ? initial() : initial
        slot.stateInitialized = true
      }
      const setState = (next) => {
        const value = typeof next === 'function' ? next(slot.stateValue) : next
        if (Object.is(value, slot.stateValue)) return
        slot.stateValue = value
        if (mounted) schedule()
      }
      return [slot.stateValue, setState]
    },
    useMemo(factory, deps) {
      const slot = useSlot()
      if (slot.memo && depsEqual(slot.memo.deps, deps)) return slot.memo.value
      const value = factory()
      slot.memo = { value, deps }
      return value
    },
    useRef(initial) {
      const slot = useSlot()
      if (!('refValue' in slot)) slot.refValue = { current: initial }
      return slot.refValue
    },
    useEffect(fn, deps) {
      const slot = useSlot()
      pendingEffects.push({ slot, fn, deps })
    },
    useLayoutEffect(fn, deps) {
      const slot = useSlot()
      pendingEffects.push({ slot, fn, deps })
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const slot = useSlot()
      if (slot.storeSubscribe !== subscribe) {
        if (typeof slot.storeUnsubscribe === 'function') {
          try { slot.storeUnsubscribe() } catch { /* noop */ }
        }
        slot.storeSubscribe = subscribe
        slot.storeUnsubscribe = subscribe(schedule)
      }
      return getSnapshot()
    },
  }

  return {
    react,
    mount(target, mountProps) {
      component = target
      props = mountProps || {}
      mounted = true
      hooks.length = 0
      render()
      return tree
    },
    getTree() { return tree },
    unmount() {
      if (!mounted) return
      mounted = false
      for (const slot of hooks) {
        if (!slot) continue
        if (slot.effect && typeof slot.effect.cleanup === 'function') {
          try { slot.effect.cleanup() } catch { /* noop */ }
        }
        if (typeof slot.storeUnsubscribe === 'function') {
          try { slot.storeUnsubscribe() } catch { /* noop */ }
        }
      }
    },
  }
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.children)
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.children) findAll(node.children, predicate, out)
  return out
}

let importCounter = 0

async function createPanelHarness({ listState = emptyListState(), activeSessionId = 'squad-root-1', tidy } = {}) {
  let captured = null
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(definition) { captured = definition } } }
  delete globalThis.__ktRewindUiInternals
  const runtime = createHookRuntime()
  importCounter += 1
  const url = pathToFileURL(path.resolve(import.meta.dirname, 'index.js')).href + '?squad-query-test=' + importCounter
  await import(url)
  assert.ok(captured, '应捕获客户端 factory')
  const fakeReactDom = { createPortal: node => node }
  const plugin = captured.factory((name) => {
    if (name === 'react') return runtime.react
    if (name === 'react-dom') return fakeReactDom
    throw new Error('unexpected require ' + name)
  })
  const list = createFakeList(listState)
  const tidyCalls = []
  const registrations = []
  const slots = {
    inject(slot, callback) { return callback() },
    register(options, control) {
      registrations.push({ options, control })
      return () => {}
    },
  }
  const tidyHandler = tidy || (() => tidyOk(sampleSnapshot()))
  const remoteApi = {
    tidyCall(payloadJson) {
      tidyCalls.push({ method: 'tidyCall', args: [payloadJson] })
      return tidyHandler(JSON.parse(payloadJson))
    },
  }
  const ctx = {
    effect(fn) {
      let disposer = null
      try { disposer = fn() } catch { /* noop */ }
      return typeof disposer === 'function' ? disposer : () => {}
    },
    uiConversation: { events: { register() { return () => {} } } },
    slots,
    remote: { async $mount() { return () => {} } },
    inject(deps, callback) {
      callback({ remote: { ktRewind: remoteApi }, slots })
    },
    sessions: { list, scope() { return undefined } },
    uiWorkspace: { openSession() {}, startSession() {} },
    get() { return undefined },
  }
  await plugin.apply(ctx)
  if (activeSessionId) {
    const dock = registrations.find(entry => entry.options.name === 'conversation.composer.dock' && entry.options.id === 'kt-tool-status')
    assert.ok(dock && typeof dock.options.inject === 'function', '应注册携带会话 id 的 composer dock')
    dock.options.inject(activeSessionId)
  }
  const Component = globalThis.__ktRewindUiInternals?.SquadBoardPanel
  assert.equal(typeof Component, 'function', '真实 SquadBoardPanel 组件应可从测试接缝取得')
  return {
    tidyCalls,
    list,
    runtime,
    component: Component,
    mount() { return runtime.mount(Component, {}) },
    dispose() {
      runtime.unmount()
      delete globalThis.__ktRewindUiInternals
      if (previousWindow === undefined) delete globalThis.window
      else globalThis.window = previousWindow
    },
  }
}

function installFakeIntervals() {
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const intervals = new Map()
  let nextId = 1
  globalThis.setInterval = (fn, ms) => {
    const id = nextId
    nextId += 1
    intervals.set(id, { fn, ms })
    return id
  }
  globalThis.clearInterval = (id) => { intervals.delete(id) }
  return {
    intervals,
    restore() {
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
    },
  }
}

test('#24 面板挂载立即可见加载态并主动调用 squadBoardGet（带当前 activeSessionId），列表投影为空也能渲染成员/任务/台账', async () => {
  const timers = installFakeIntervals()
  const harness = await createPanelHarness({
    listState: emptyListState(),
    activeSessionId: 'squad-root-1',
    tidy() { return tidyOk(sampleSnapshot()) },
  })
  try {
    const firstTree = harness.mount()
    // 首次返回前不闪空态：data-squad-loading + 简短文案；且此刻还没有任何 list 投影。
    assert.equal(findAll(firstTree, node => node.props && node.props['data-squad-loading'] === 'true').length, 1)
    assert.equal(findAll(firstTree, node => node.props && node.props['data-squad-empty'] === 'true').length, 0)
    assert.match(textOf(firstTree), /正在读取小队状态/u)
    await settle()
    assert.equal(harness.tidyCalls.length >= 1, true)
    const call = harness.tidyCalls[0]
    assert.equal(call.method, 'tidyCall')
    assert.equal(call.args.length, 1)
    assert.deepEqual(JSON.parse(call.args[0]), { op: 'squadBoardGet', sessionId: 'squad-root-1' })
    // 每 3s 轮询，且只在面板 mounted 期间存在。
    assert.equal(timers.intervals.size, 1)
    assert.equal([...timers.intervals.values()][0].ms, 3000)

    const tree = harness.getTree ? harness.getTree() : harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'squad-root-1').length, 1)
    const text = textOf(tree)
    assert.match(text, /验证员/u)
    assert.match(text, /task-2 · 验证面板/u)
    assert.match(text, /进行中/u)
    assert.match(text, /npm run verify/u)
    assert.match(text, /通过/u)
    assert.match(text, /失败/u)
    assert.match(text, /verifier/u)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-ledger-passed'] === 'true').length >= 1, true)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-ledger-passed'] === 'false').length >= 1, true)
  } finally {
    harness.dispose()
    timers.restore()
  }
})

test('#24 后续轮询返回新 snapshot：任务 completed、成员 done、台账追加验证绿记录即时更新', async () => {
  const timers = installFakeIntervals()
  let current = sampleSnapshot()
  const harness = await createPanelHarness({
    tidy() { return tidyOk(current) },
  })
  try {
    harness.mount()
    await settle()
    let tree = harness.runtime.getTree()
    assert.match(textOf(tree), /进行中/u)
    assert.doesNotMatch(textOf(tree), /npm run verify.*feedface/u)

    current = completedSnapshot()
    assert.equal([...timers.intervals.values()][0].fn !== undefined, true)
    ;[...timers.intervals.values()][0].fn()
    await settle()
    tree = harness.runtime.getTree()
    const text = textOf(tree)
    assert.match(text, /已完成/u)
    assert.match(text, /task-2/u)
    const taskNodes = findAll(tree, node => node.props && node.props['data-squad-task'] === 'task-2')
    assert.equal(taskNodes.length, 1)
    assert.equal(taskNodes[0].props['data-squad-task-status'], 'completed')
    assert.match(text, /验证员/u)
    assert.match(text, /已完成/u)
    assert.match(text, /npm run verify/u)
    const ledgerRows = findAll(tree, node => node.props && node.props['data-squad-ledger'])
    assert.deepEqual(ledgerRows.map(row => row.props['data-squad-ledger']), ['v-3', 'v-2', 'v-1'])
    assert.deepEqual(ledgerRows.map(row => row.props['data-squad-ledger-passed']), ['true', 'false', 'true'])
  } finally {
    harness.dispose()
    timers.restore()
  }
})

test('#24 主动查询成功返回 snapshot:null 且无列表投影：显示原「当前没有小队」空态', async () => {
  const timers = installFakeIntervals()
  const harness = await createPanelHarness({
    listState: emptyListState(),
    tidy() { return tidyOk(null) },
  })
  try {
    const firstTree = harness.mount()
    assert.equal(findAll(firstTree, node => node.props && node.props['data-squad-loading'] === 'true').length, 1)
    await settle()
    const tree = harness.runtime.getTree()
    const empty = findAll(tree, node => node.props && node.props['data-squad-empty'] === 'true')
    assert.equal(empty.length, 1)
    assert.match(textOf(empty[0]), /当前没有小队/u)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-loading'] === 'true').length, 0)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-unavailable'] === 'true').length, 0)
  } finally {
    harness.dispose()
    timers.restore()
  }
})

test('#24 主动查询返回 snapshot:null 时回退列表投影；remote 失败时保留投影兜底或非空降级不崩', async () => {
  const timers = installFakeIntervals()
  // 1) 查询成功 null，但列表已有投影候选 → 用投影渲染。
  let querySnapshot = null
  const withProjection = await createPanelHarness({
    listState: projectionListState(sampleSnapshot({ rootTitle: '投影里的旧快照', updatedAt: NOW - 20_000 })),
    tidy() { return tidyOk(querySnapshot) },
  })
  try {
    const tree = withProjection.mount()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'squad-root-1').length, 1)
    await settle()
    const after = withProjection.runtime.getTree()
    assert.equal(findAll(after, node => node.props && node.props['data-squad-empty'] === 'true').length, 0)
    assert.match(textOf(after), /验证员/u)
  } finally {
    withProjection.dispose()
    timers.restore()
  }

  // 2) remote 直接 reject，但列表有投影 → 回退投影，不把错误当空。
  const timers2 = installFakeIntervals()
  const rejectedWithProjection = await createPanelHarness({
    listState: projectionListState(sampleSnapshot()),
    tidy() { return Promise.reject(new Error('remote offline')) },
  })
  try {
    rejectedWithProjection.mount()
    await settle()
    const tree = rejectedWithProjection.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-empty'] === 'true').length, 0)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-unavailable'] === 'true').length, 0)
    assert.match(textOf(tree), /验证员/u)
  } finally {
    rejectedWithProjection.dispose()
    timers2.restore()
  }

  // 3) remote 失败且无投影 → 克制的不可用态（不是空态、不崩）；后续投影到达仍能展示。
  const timers3 = installFakeIntervals()
  const rejectedNoProjection = await createPanelHarness({
    listState: emptyListState(),
    tidy() { return Promise.reject(new Error('remote offline')) },
  })
  try {
    rejectedNoProjection.mount()
    await settle()
    const tree = rejectedNoProjection.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-empty'] === 'true').length, 0)
    const unavailable = findAll(tree, node => node.props && node.props['data-squad-unavailable'] === 'true')
    assert.equal(unavailable.length, 1)
    assert.match(textOf(unavailable[0]), /小队状态暂时不可用/u)
    // 列表投影随后到达（例如之前的推送）→ 恢复展示投影快照。
    rejectedNoProjection.list.set(projectionListState(sampleSnapshot()))
    await settle()
    const recovered = rejectedNoProjection.runtime.getTree()
    assert.match(textOf(recovered), /验证员/u)
    assert.equal(findAll(recovered, node => node.props && node.props['data-squad-unavailable'] === 'true').length, 0)
  } finally {
    rejectedNoProjection.dispose()
    timers3.restore()
  }
})

test('#24 面板卸载后清除轮询 interval 与列表订阅，不再继续请求', async () => {
  const timers = installFakeIntervals()
  const harness = await createPanelHarness({
    tidy() { return tidyOk(sampleSnapshot()) },
  })
  try {
    harness.mount()
    await settle()
    assert.equal(timers.intervals.size, 1)
    assert.equal(harness.list.listenerCount(), 1)
    const before = harness.tidyCalls.length
    assert.equal(before >= 1, true)
    harness.dispose()
    assert.equal(timers.intervals.size, 0, 'unmount 应 clearInterval')
    assert.equal(harness.list.listenerCount(), 0, 'unmount 应退订 sessions store')
    await settle()
    assert.equal(harness.tidyCalls.length, before, '卸载后不再触发查询')
  } finally {
    timers.restore()
  }
})

// ===== #54 小队 board 选区 / 默认活跃会话 / 会话切换入口 / 只读态 =====

function boardReply(snapshot, roots) {
  return { ok: true, value: { ok: true, json: JSON.stringify({ snapshot, roots }) } }
}

function rootInfo(overrides = {}) {
  return {
    sessionId: 'root-run', title: '活跃小队', isRoot: true, running: true, runningMembers: 1, hasRunningMembers: true,
    taskCount: 1, boardEmpty: false, readOnly: false, operable: true, lastActivityAt: NOW - 500, ...overrides,
  }
}

const ROOT_RUN = rootInfo()
const ROOT_OLD = rootInfo({
  sessionId: 'root-old', title: '旧交接', running: false, runningMembers: 0, hasRunningMembers: false,
  taskCount: 0, boardEmpty: true, readOnly: true, operable: false, lastActivityAt: NOW - 100,
})

function runningRootSnapshot() {
  const base = sampleSnapshot()
  return sampleSnapshot({
    rootSessionId: 'root-run',
    rootTitle: '活跃小队',
    members: base.members.map(member => member.role === 'lead' ? { ...member, id: 'root-run' } : member),
  })
}

function oldRootSnapshot() {
  const base = sampleSnapshot()
  return sampleSnapshot({
    rootSessionId: 'root-old',
    rootTitle: '旧交接',
    members: [
      { ...base.members[0], id: 'root-old', status: 'done', recentAt: NOW - 100 },
      { ...base.members[1], id: 'm-old', name: '旧成员', status: 'done', recentAt: NOW - 200 },
    ],
    board: { total: 0, pending: 0, inProgress: 0, completed: 0, ready: 0, blocked: 0, tasks: [] },
    ledger: [],
  })
}

function boardRequests(harness) {
  return harness.tidyCalls.map(call => JSON.parse(call.args[0])).filter(payload => payload.op === 'squadBoardGet')
}

function findSwitcher(tree) {
  return findAll(tree, node => node.type === 'select' && node.props && node.props['data-squad-switcher'] === 'true')
}

test('#54 默认选择：active 非小队且存在 running root → 自动切到有成员在跑的小队根，并直达成员直连输入框', async () => {
  const timers = installFakeIntervals()
  const roots = [ROOT_OLD, ROOT_RUN] // 旧只读根时间更新且排在前面，不得被当作活跃优先。
  const harness = await createPanelHarness({
    activeSessionId: 'it-session',
    tidy(op) {
      if (op.op !== 'squadBoardGet') return { ok: true, value: { ok: true, json: '{"ok":true}' } }
      if (op.sessionId === 'root-run') return boardReply(runningRootSnapshot(), roots)
      return boardReply(oldRootSnapshot(), roots) // 旧回退给的是旧根快照。
    },
  })
  try {
    harness.mount()
    await settle()
    await settle()
    assert.deepEqual(boardRequests(harness).map(payload => payload.sessionId), ['it-session', 'root-run'])
    const tree = harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-run').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-old').length, 0)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-readonly'] === 'false').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-access'] === 'operable').length, 1)
    assert.match(textOf(tree), /活跃小队/u)

    const switcher = findSwitcher(tree)
    assert.equal(switcher.length, 1)
    assert.equal(switcher[0].props.value, 'root-run')
    assert.equal(switcher[0].props['aria-label'], '切换小队会话')
    assert.deepEqual(switcher[0].children.map(option => option.props.value), ['root-run', 'root-old'])
    assert.match(textOf(switcher[0]), /活跃小队 · 1 人运行中 · 1 任务 · 可操作/u)
    assert.match(textOf(switcher[0]), /旧交接 · 无成员运行 · 0 任务 · 只读/u)

    // 成员直连输入框可达：点击「发消息」展开输入框。
    const open = findAll(tree, node => node.type === 'button' && node.props && typeof node.props.className === 'string' && node.props.className.includes('kt-r-squad-msg-open'))
    assert.equal(open.length, 1)
    assert.equal(open[0].props['aria-label'], '给成员 验证员 发消息')
    open[0].props.onClick()
    await settle()
    const tree2 = harness.runtime.getTree()
    assert.equal(findAll(tree2, node => node.type === 'textarea' || node.type === 'input').length >= 1, true)
    assert.equal(findAll(tree2, node => node.props && node.props['data-squad-readonly-hint'] !== undefined).length, 0)
  } finally {
    harness.dispose()
    timers.restore()
  }
})

test('#54 默认选择：active 是旧只读 squad 根且另有 running root → 不在旧只读空会话停留', async () => {
  const timers = installFakeIntervals()
  const roots = [ROOT_OLD, ROOT_RUN]
  const harness = await createPanelHarness({
    activeSessionId: 'root-old',
    tidy(op) {
      if (op.op !== 'squadBoardGet') return { ok: true, value: { ok: true, json: '{"ok":true}' } }
      if (op.sessionId === 'root-run') return boardReply(runningRootSnapshot(), roots)
      return boardReply(oldRootSnapshot(), roots)
    },
  })
  try {
    harness.mount()
    await settle()
    await settle()
    assert.deepEqual(boardRequests(harness).map(payload => payload.sessionId), ['root-old', 'root-run'])
    const tree = harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-run').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-access'] === 'operable').length, 1)
    assert.match(textOf(tree), /活跃小队/u)
    const titleNode = findAll(tree, node => node.props && node.props.className === 'kt-r-squad-title')
    assert.equal(titleNode.length, 1)
    assert.equal(textOf(titleNode[0]), '活跃小队')
    assert.equal(findAll(tree, node => node.type === 'button' && node.props && typeof node.props.className === 'string' && node.props.className.includes('kt-r-squad-msg-open')).length, 1)
  } finally {
    harness.dispose()
    timers.restore()
  }
})

test('#54 只有旧只读根：仍展示该会话、标只读、禁用直连并给说明', async () => {
  const timers = installFakeIntervals()
  const roots = [ROOT_OLD]
  const harness = await createPanelHarness({
    activeSessionId: 'root-old',
    tidy(op) {
      if (op.op !== 'squadBoardGet') return { ok: true, value: { ok: true, json: '{"ok":true}' } }
      return boardReply(oldRootSnapshot(), roots)
    },
  })
  try {
    harness.mount()
    await settle()
    const tree = harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-old').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-readonly'] === 'true').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-access'] === 'readonly').length, 1)
    assert.match(textOf(tree), /旧交接/u)
    assert.match(textOf(tree), /只读/u)
    const switcher = findSwitcher(tree)
    assert.equal(switcher.length, 1)
    assert.equal(switcher[0].props.value, 'root-old')
    assert.deepEqual(switcher[0].children.map(option => option.props.value), ['root-old'])
    assert.match(textOf(switcher[0]), /旧交接 · 无成员运行 · 0 任务 · 只读/u)
    // 只读：成员行仍在，但没有任何「发消息」入口；成员栏给出切换说明。
    assert.match(textOf(tree), /旧成员/u)
    assert.equal(findAll(tree, node => node.type === 'button' && node.props && typeof node.props.className === 'string' && node.props.className.includes('kt-r-squad-msg-open')).length, 0)
    const hint = findAll(tree, node => node.props && node.props['data-squad-readonly-hint'] === 'true')
    assert.equal(hint.length, 1)
    assert.match(textOf(hint[0]), /只读会话：切换到可操作的小队后可给成员发消息/u)
    assert.equal(findAll(tree, node => node.type === 'textarea' || node.type === 'input').length, 0)
  } finally {
    harness.dispose()
    timers.restore()
  }
})

test('#54 手动切换会话：轮询带所选 sessionId、显示对应成员/输入框，选择在刷新后保持，所选根消失回退默认', async () => {
  const timers = installFakeIntervals()
  let roots = [ROOT_RUN, ROOT_OLD]
  const harness = await createPanelHarness({
    activeSessionId: 'root-run',
    tidy(op) {
      if (op.op !== 'squadBoardGet') return { ok: true, value: { ok: true, json: '{"ok":true}' } }
      if (op.sessionId === 'root-old') return boardReply(oldRootSnapshot(), roots)
      return boardReply(runningRootSnapshot(), roots)
    },
  })
  try {
    harness.mount()
    await settle()
    let tree = harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-run').length, 1)
    assert.equal(findSwitcher(tree)[0].props.value, 'root-run')

    // 用户手动选旧只读根 → 轮询带 root-old，展示旧会话成员、标只读、禁发直连。
    findSwitcher(tree)[0].props.onChange({ target: { value: 'root-old' } })
    await settle()
    await settle()
    assert.equal(boardRequests(harness).at(-1).sessionId, 'root-old')
    tree = harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-old').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-readonly'] === 'true').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-access'] === 'readonly').length, 1)
    assert.equal(findSwitcher(tree)[0].props.value, 'root-old')
    assert.match(textOf(tree), /旧交接/u)
    assert.match(textOf(tree), /旧成员/u)
    assert.equal(findAll(tree, node => node.type === 'button' && node.props && typeof node.props.className === 'string' && node.props.className.includes('kt-r-squad-msg-open')).length, 0)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-readonly-hint'] === 'true').length, 1)

    // 轮询刷新后手动选择保持，仍是 root-old。
    const tick = Array.from(timers.intervals.values())[0].fn
    tick()
    await settle()
    await settle()
    assert.equal(boardRequests(harness).at(-1).sessionId, 'root-old')
    tree = harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-old').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-readonly'] === 'true').length, 1)

    // 用户切回活跃根 → 恢复可操作，直连入口可用。
    findSwitcher(tree)[0].props.onChange({ target: { value: 'root-run' } })
    await settle()
    await settle()
    assert.equal(boardRequests(harness).at(-1).sessionId, 'root-run')
    tree = harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-run').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-access'] === 'operable').length, 1)
    assert.equal(findAll(tree, node => node.type === 'button' && node.props && typeof node.props.className === 'string' && node.props.className.includes('kt-r-squad-msg-open')).length, 1)

    // 再选旧根后该根从宿主列表消失 → 回退默认（active 可操作根 root-run）。
    findSwitcher(tree)[0].props.onChange({ target: { value: 'root-old' } })
    await settle()
    await settle()
    assert.equal(findAll(harness.runtime.getTree(), node => node.props && node.props['data-squad-session'] === 'root-old').length, 1)
    roots = [ROOT_RUN]
    tick()
    await settle()
    await settle()
    await settle()
    tree = harness.runtime.getTree()
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-session'] === 'root-run').length, 1)
    assert.equal(findAll(tree, node => node.props && node.props['data-squad-access'] === 'operable').length, 1)
    assert.equal(boardRequests(harness).at(-1).sessionId, 'root-run')
  } finally {
    harness.dispose()
    timers.restore()
  }
})
