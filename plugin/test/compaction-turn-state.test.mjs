// test/compaction-turn-state.test.mjs — issue #38：压缩 turn 三态（active/settled/stopped）、三版开场白与正文尾巴、最终回复计入保留预算。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  COMPACT_FRAMING_LINE,
  COMPACT_PREAMBLE,
  TURN_STATE,
  composeCompactReplacement,
  detectTurnState,
  planCompact,
  turnFraming,
} from '../lib/compaction.mjs'
import { createHostPrecompact } from '../lib/host-precompact.mjs'

const user = (seq, text, kind = 'user') => ({
  type: 'user/message', seq,
  data: { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind } },
})
const assistant = (seq, text, calls = []) => ({
  type: 'assistant/message', seq,
  data: {
    message: {
      id: `a${seq}`, role: 'assistant',
      content: [
        ...(text ? [{ type: 'text', text }] : []),
        ...calls.map(call => ({ type: 'tool-call', ...call })),
      ],
    },
  },
})
const toolResult = (seq, text, callId) => ({
  type: 'tool/result', seq,
  data: {
    message: {
      role: 'tool',
      ...(callId ? { toolCallId: callId, source: { kind: 'tool', callId } } : {}),
      content: [{ type: 'text', text }],
    },
  },
})
const system = (seq, text = 'SYS') => ({ type: 'system/message', seq, data: { role: 'system', content: [{ type: 'text', text }] } })
const marker = (seq) => ({ type: 'user/message', seq, data: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text: '[rewind]' }], source: { kind: 'plugin:kt-rewind-marker' } } })
const oldSummary = (seq, text = '<compacted-summary>\n旧摘要\n</compacted-summary>') => ({
  type: 'user/message', seq,
  data: { id: `s${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'plugin:kt-rewind-compact' } },
})

function hostWith() {
  const ctx = { effect() {}, on() {}, get() { return undefined } }
  return createHostPrecompact({
    ctx,
    dataDirOf: () => '/tmp',
    getLive: () => ({}),
    handoffHost: {},
    warn() {},
  })
}

function makeSession(events) {
  const bySeq = new Map(events.map(e => [e.seq, e]))
  return {
    id: 's-turn-state',
    requestHeader: () => ({ config: { provider: '', model: '', maxTokens: 0 } }),
    surface: { nodes: events.map(e => e.seq) },
    eventAt: seq => bySeq.get(seq),
    deriveEventMessage: e => e.data?.message,
    snapshotEvents: () => [...events],
  }
}

function retainedSeqs(events, surface, plan) {
  const bySeq = new Map(events.map(e => [e.seq, e]))
  const startIdx = surface.indexOf(plan.endSeq) + 1
  return surface.slice(startIdx).map(seq => bySeq.get(seq)?.seq)
}

describe('#38 detectTurnState turn 三态判定（纯函数）', () => {
  it('最新真实消息是无 tool_calls 的非空 assistant 最终回复 → settled', () => {
    const events = [system(0), user(1, '修一下 bug'), assistant(2, '', [{ id: 'c1', name: 'bash', arguments: '{}' }]), toolResult(3, 'ok', 'c1'), assistant(4, '已修复并通过测试。')]
    const snapshot = JSON.stringify(events)
    assert.equal(detectTurnState(events), TURN_STATE.SETTLED)
    assert.equal(JSON.stringify(events), snapshot, '判定不修改事件')
  })

  it('最新真实消息是 user，或 assistant 带 tool_calls / 空文本 → active', () => {
    assert.equal(detectTurnState([system(0), user(1, '做 X')]), TURN_STATE.ACTIVE)
    assert.equal(detectTurnState([system(0), user(1, '做 X'), assistant(2, '', [{ id: 'c1', name: 'bash', arguments: '{}' }])]), TURN_STATE.ACTIVE)
    assert.equal(detectTurnState([system(0), user(1, '做 X'), assistant(2, '   ')]), TURN_STATE.ACTIVE)
    assert.equal(detectTurnState([system(0)]), TURN_STATE.ACTIVE)
    assert.equal(detectTurnState([]), TURN_STATE.ACTIVE)
  })

  it('存在未闭合工具调用时不算 settled → active', () => {
    const events = [user(1, '做 X'), assistant(2, '', [{ id: 'c1', name: 'bash', arguments: '{}' }]), assistant(3, '我先总结一下。')]
    assert.equal(detectTurnState(events), TURN_STATE.ACTIVE)
  })

  it('排除压缩标记、插件注入与旧摘要事件：其后没有真实消息时仍按更早真实消息判定', () => {
    const base = [system(0), user(1, '做 X'), assistant(2, '已完成。')]
    assert.equal(detectTurnState([...base, marker(3)]), TURN_STATE.SETTLED)
    assert.equal(detectTurnState([...base, oldSummary(3)]), TURN_STATE.SETTLED)
    assert.equal(detectTurnState([...base, user(3, '插件注入提示', 'plugin:kt-rewind-live-state')]), TURN_STATE.SETTLED)
    assert.equal(detectTurnState([user(1, '做 X'), oldSummary(2)]), TURN_STATE.ACTIVE)
  })

  it('手动压缩（manual=true）且非 settled → stopped；settled 保持 settled；自动路径不产出 stopped', () => {
    const activeEvents = [system(0), user(1, '做 X'), assistant(2, '', [{ id: 'c1', name: 'bash', arguments: '{}' }]), toolResult(3, 'ok', 'c1')]
    assert.equal(detectTurnState(activeEvents, { manual: true }), TURN_STATE.STOPPED)
    assert.equal(detectTurnState(activeEvents), TURN_STATE.ACTIVE)
    const settledEvents = [system(0), user(1, '做 X'), assistant(2, '已完成。')]
    assert.equal(detectTurnState(settledEvents, { manual: true }), TURN_STATE.SETTLED)
    assert.equal(detectTurnState(settledEvents), TURN_STATE.SETTLED)
  })
})

describe('#49 turn 判定只看 surface：被回滚/删除的最终回复不再让压缩误判 settled', () => {
  const rewindMarker = (seq, startSeq, endSeq) => ({
    type: 'user/message', seq, surfaceOp: { op: 'replace', startSeq, endSeq },
    data: { id: `r${seq}`, role: 'user', content: [{ type: 'text', text: '[rewind]' }], source: { kind: 'plugin:kt-rewind' } },
  })
  const rawEvents = [
    { ...system(0), surfaceOp: 'append' },
    { ...user(10, '第一轮问题'), surfaceOp: 'append' },
    { ...assistant(11, '第一轮最终回复'), surfaceOp: 'append' },
    { ...user(20, '第二轮问题'), surfaceOp: 'append' },
    { ...assistant(21, '', [{ id: 'c1', name: 'bash', arguments: '{}' }]), surfaceOp: 'append' },
    { ...toolResult(22, 'tool ok', 'c1'), surfaceOp: 'append' },
    { ...assistant(23, '第二轮最终回复（已被回滚，但仍在全量日志）'), surfaceOp: 'append' },
    rewindMarker(24, 23, 23),
  ]
  const surface = [0, 10, 11, 20, 21, 22, 24]

  it('detectTurnState：全量日志仍含被回滚的最终回复 assistant，但 surface 最新真实消息不是最终回复 → 不判 settled（手动→stopped）', () => {
    const withoutSurfaceOps = rawEvents.map((event) => { const rest = { ...event }; delete rest.surfaceOp; return rest })
    assert.equal(withoutSurfaceOps.some(event => event.seq === 23 && event.type === 'assistant/message'), true, '前提：全量日志含被回滚的最终回复 assistant')
    assert.equal(detectTurnState(withoutSurfaceOps), TURN_STATE.SETTLED, '对照：无 surface 信息的全量日志仍按原口径判定')
    assert.equal(detectTurnState(rawEvents), TURN_STATE.ACTIVE, '带 surfaceOp 时自动只看当前 surface')
    assert.equal(detectTurnState(rawEvents, { manual: true }), TURN_STATE.STOPPED, '手动压缩不判 settled')
    assert.equal(detectTurnState(rawEvents, { manual: true, surfaceSeqs: surface }), TURN_STATE.STOPPED, '显式 surfaceSeqs 同口径')
  })

  it('planCompact：回滚最终回复后的全量日志 + 当前 surface → 自动 active、手动 stopped（不再 settled）', () => {
    const auto = planCompact(rawEvents, surface, { keepTurns: 0 })
    assert.equal(auto.ok, true, auto.error)
    assert.equal(auto.turnState, TURN_STATE.ACTIVE)
    const manual = planCompact(rawEvents, surface, { keepTurns: 0, manual: true })
    assert.equal(manual.ok, true, manual.error)
    assert.equal(manual.turnState, TURN_STATE.STOPPED)
    assert.ok(manual.shadowedSeqs.includes(23) === false, '被回滚最终回复不在 shadowed surface 里')
  })

  it('buildCompactDocument：手动框定 stopped、自动框定 active，不出现 settled 框定', async () => {
    const host = hostWith()
    const session = { ...makeSession(rawEvents), surface: { nodes: surface } }
    const manualDoc = await host.buildCompactDocument({ session, progressMarkdown: '## Task Overview\n做 X', manual: true })
    assert.ok(manualDoc.includes(turnFraming('stopped').opening), '手动正文用 stopped 开场白')
    assert.ok(manualDoc.includes(turnFraming('stopped').tail), '手动正文用 stopped 尾巴')
    assert.ok(!manualDoc.includes(turnFraming('settled').opening), '不出现 settled 开场白')
    const autoDoc = await host.buildCompactDocument({ session, progressMarkdown: '## Task Overview\n做 X' })
    assert.ok(autoDoc.includes(turnFraming('active').opening), '自动正文用 active 开场白')
    assert.ok(!autoDoc.includes(turnFraming('settled').opening), '不出现 settled 开场白')
  })
})

describe('#38 turnFraming 三版开场白与正文尾巴', () => {
  const states = ['active', 'settled', 'stopped']
  it('三态各有非空且互不相同的开场白与尾巴', () => {
    const openings = new Set()
    const tails = new Set()
    for (const state of states) {
      const framing = turnFraming(state)
      assert.ok(typeof framing.opening === 'string' && framing.opening.trim() !== '', `${state} opening 非空`)
      assert.ok(typeof framing.tail === 'string' && framing.tail.trim() !== '', `${state} tail 非空`)
      openings.add(framing.opening)
      tails.add(framing.tail)
    }
    assert.equal(openings.size, 3)
    assert.equal(tails.size, 3)
  })

  it('settled 明确上一轮已完成、用户没有新请求、不要自动续跑/调用工具、等用户下一条消息', () => {
    const { opening, tail } = turnFraming('settled')
    for (const text of [opening, tail]) {
      assert.match(text, /SETTLED|complete/i)
      assert.match(text, /Do not auto-continue|do not auto-continue/i)
      assert.match(text, /do not call tools|Do not call tools/i)
      assert.match(text, /wait for the user/i)
    }
    assert.match(opening, /no new request|has not sent a new request/i)
    assert.match(tail, /no new request|has not sent a new request/i)
  })

  it('stopped 明确上一轮被手动压缩中断/未完成、不要假装继续/不要僵尸续跑、等用户新指令', () => {
    const { opening, tail } = turnFraming('stopped')
    for (const text of [opening, tail]) {
      assert.match(text, /STOPPED/i)
      assert.match(text, /manual compaction/i)
      assert.match(text, /not finished|incomplete/i)
      assert.match(text, /pretend/i)
      assert.match(text, /zombie-continue/i)
      assert.match(text, /wait for the user/i)
    }
  })

  it('active 说明上一轮进行中、按摘要继续', () => {
    const { opening, tail } = turnFraming('active')
    for (const text of [opening, tail]) {
      assert.match(text, /ACTIVE/i)
      assert.match(text, /in progress|in-progress/i)
      assert.match(text, /Continue/i)
      assert.match(text, /summary|document/i)
    }
    assert.equal(turnFraming('unknown'), turnFraming('active'), '未知状态回退 active')
  })
})

describe('#38 composeCompactReplacement 手动路径接线三版框定', () => {
  it('三种状态的开场白与尾巴分别进入替换文本，默认 active', () => {
    for (const state of ['active', 'settled', 'stopped']) {
      const framing = turnFraming(state)
      const out = composeCompactReplacement('## Task Overview\n做 X', { state })
      assert.ok(out.startsWith(COMPACT_PREAMBLE), '保留既有前缀口径')
      assert.ok(out.includes(framing.opening), `${state} 开场白写入`)
      assert.ok(out.includes(framing.tail), `${state} 正文尾巴写入`)
      assert.ok(out.includes('<compacted-summary>\n## Task Overview\n做 X\n</compacted-summary>'))
      assert.equal(composeCompactReplacement(out, { state }), out, `${state} 重复调用幂等`)
      for (const other of ['active', 'settled', 'stopped'].filter(s => s !== state)) {
        assert.ok(!out.includes(turnFraming(other).opening), `不混入 ${other} 开场白`)
        assert.ok(!out.includes(turnFraming(other).tail), `不混入 ${other} 尾巴`)
      }
    }
    const defaultOut = composeCompactReplacement('## Task Overview\n做 X')
    assert.ok(defaultOut.includes(turnFraming('active').opening))
    assert.ok(defaultOut.includes(turnFraming('active').tail))
  })

  it('正文已带自动路径的三版框定行时 compose 只保留一份且按目标状态重排', () => {
    const autoDoc = `${COMPACT_FRAMING_LINE}\n\n${turnFraming('active').opening}\n\n## Task Overview\n做 X\n\n${turnFraming('active').tail}`
    const out = composeCompactReplacement(autoDoc, { state: 'settled' })
    assert.equal(out.split(COMPACT_FRAMING_LINE).length - 1, 1)
    assert.ok(out.includes(turnFraming('settled').opening))
    assert.ok(out.includes(turnFraming('settled').tail))
    assert.ok(!out.includes(turnFraming('active').opening))
    assert.ok(!out.includes(turnFraming('active').tail))
  })
})

describe('#38 自动路径 buildCompactDocument 接线三版框定', () => {
  it('按 session 事件判定 settled / active，manual=true 且 active 判 stopped', async () => {
    const host = hostWith()
    const settledEvents = [system(0), user(1, '做 X'), assistant(2, '已完成。')]
    const activeEvents = [system(0), user(1, '做 X'), assistant(2, '', [{ id: 'c1', name: 'bash', arguments: '{}' }])]
    const settledDoc = await host.buildCompactDocument({ session: makeSession(settledEvents), progressMarkdown: '## Task Overview\n做 X' })
    assert.ok(settledDoc.includes(turnFraming('settled').opening))
    assert.ok(settledDoc.includes(turnFraming('settled').tail))
    assert.ok(!settledDoc.includes(turnFraming('active').opening))
    assert.ok(!settledDoc.includes(turnFraming('stopped').opening))

    const activeDoc = await host.buildCompactDocument({ session: makeSession(activeEvents), progressMarkdown: '## Task Overview\n做 X' })
    assert.ok(activeDoc.includes(turnFraming('active').opening))
    assert.ok(activeDoc.includes(turnFraming('active').tail))

    const manualDoc = await host.buildCompactDocument({ session: makeSession(activeEvents), progressMarkdown: '## Task Overview\n做 X', manual: true })
    assert.ok(manualDoc.includes(turnFraming('stopped').opening))
    assert.ok(manualDoc.includes(turnFraming('stopped').tail))

    const manualSettledDoc = await host.buildCompactDocument({ session: makeSession(settledEvents), progressMarkdown: '## Task Overview\n做 X', manual: true })
    assert.ok(manualSettledDoc.includes(turnFraming('settled').opening))
    assert.ok(!manualSettledDoc.includes(turnFraming('stopped').opening))
  })

  it('重复传入已带三版框定行的正文时框定句与状态行都只保留一份', async () => {
    const host = hostWith()
    const events = [system(0), user(1, '做 X'), assistant(2, '已完成。')]
    const session = makeSession(events)
    const first = await host.buildCompactDocument({ session, progressMarkdown: '## Task Overview\n做 X' })
    const again = await host.buildCompactDocument({ session, progressMarkdown: first })
    for (const line of [COMPACT_FRAMING_LINE, turnFraming('settled').opening, turnFraming('settled').tail]) {
      assert.equal(again.split(line).length - 1, 1, `${line.slice(0, 24)}… 只出现一次`)
    }
    assert.equal(again.split('\n## Task Overview\n做 X').length - 1, 1, '正文不重复')
  })
})

describe('#38 最终回复计入保留预算（planCompact）', () => {
  const weights = map => (event) => map[event.seq] ?? 10

  it('最终回复在预算内：保留整段最终回复，turnState 随 plan 返回', () => {
    const events = [
      system(0),
      user(10, '第一轮问题'),
      assistant(11, '第一轮最终回复'),
      user(20, '第二轮问题'),
      assistant(21, '第二轮最终回复'),
    ]
    const surface = [0, 10, 11, 20, 21]
    const plan = planCompact(events, surface, { keepTokens: 25, estimateTokens: weights({ 0: 0, 10: 10, 11: 10, 20: 10, 21: 10 }) })
    assert.equal(plan.ok, true)
    assert.equal(plan.turnState, 'settled')
    const retained = retainedSeqs(events, surface, plan)
    assert.ok(retained.includes(21), '最终回复 seq 21 保留在尾部')
    assert.ok(plan.shadowedSeqs.includes(10), '最终回复已计入保留预算：更早历史被纳入摘要，不额外多留')
    assert.equal(plan.keptTurns, 1)
    assert.ok(plan.keptTokens >= 10)
    assert.equal(plan.warning, undefined)
  })

  it('最终回复恰好等于上限时不算超过：保留整段最终回复', () => {
    const events = [system(0), user(10, '问题'), assistant(11, '恰好等于预算的最终回复')]
    const surface = [0, 10, 11]
    const plan = planCompact(events, surface, { keepTokens: 50, estimateTokens: weights({ 0: 0, 10: 10, 11: 50 }) })
    assert.equal(plan.ok, true)
    assert.deepEqual(retainedSeqs(events, surface, plan), [11])
    assert.equal(plan.keptTokens, 50)
    assert.ok(plan.warning.includes('当前单轮超过保留预算'), '沿用单轮超预算警告（用户请求开头纳入摘要）')
    assert.ok(!plan.warning.includes('最终回复'), '不是最终回复整段不保留警告')
  })

  it('最终回复单独超过上限：整段不保留（不截断半个），纳入摘要并给出 recall 提示/警告', () => {
    const events = [
      system(0),
      user(10, '第一轮问题'),
      assistant(11, '第一轮最终回复'),
      user(20, '第二轮问题'),
      assistant(21, '超长最终回复'),
    ]
    const surface = [0, 10, 11, 20, 21]
    const plan = planCompact(events, surface, { keepTokens: 50, estimateTokens: weights({ 0: 0, 10: 10, 11: 10, 20: 10, 21: 60 }) })
    assert.equal(plan.ok, true)
    assert.equal(plan.turnState, 'settled')
    assert.equal(plan.keptTurns, 0, '尾部不保留任何轮次')
    assert.equal(plan.keptTokens, 0, '尾部保留 token 为 0，不留半个最终回复')
    assert.equal(plan.endSeq, 21, '最终回复整段进入摘要范围')
    assert.equal(plan.endIndex, surface.length - 1)
    assert.deepEqual(plan.shadowedSeqs, surface.slice(1), '整段最终回复连同被遮蔽前缀连续覆盖')
    assert.ok(typeof plan.warning === 'string' && plan.warning.includes('最终回复'), '给出最终回复超预算警告')
    assert.ok(plan.warning.includes('整段不保留'), '警告写明整段不保留')
    assert.ok(plan.warning.includes('/kt-rewind recall'), '警告保留 recall 提示')
    assert.deepEqual(retainedSeqs(events, surface, plan), [], '不保留半截最终回复')
  })

  it('单轮会话且最终回复单独超过上限：同样整段不保留并警告', () => {
    const events = [system(0), user(10, '唯一一轮问题'), assistant(11, '超长最终回复')]
    const surface = [0, 10, 11]
    const plan = planCompact(events, surface, { keepTokens: 50, estimateTokens: weights({ 0: 0, 10: 10, 11: 60 }) })
    assert.equal(plan.ok, true)
    assert.equal(plan.keptTurns, 0)
    assert.equal(plan.keptTokens, 0)
    assert.deepEqual(plan.shadowedSeqs, [10, 11])
    assert.equal(plan.endSeq, 11)
    assert.ok(plan.warning.includes('最终回复'))
    assert.ok(plan.warning.includes('/kt-rewind recall'))
  })

  it('手动标记 manual=true 传给 planCompact：进行中的轮次判 stopped，自动路径判 active；settled 保持 settled', () => {
    const activeEvents = [
      system(0),
      user(10, '第一轮问题'),
      assistant(11, '第一轮最终回复'),
      user(20, '第二轮问题（进行中，尚未有最终回复）'),
    ]
    const activeSurface = [0, 10, 11, 20]
    const opts = { keepTokens: 15, estimateTokens: weights({ 0: 0, 10: 10, 11: 10, 20: 10, 21: 10 }) }
    const auto = planCompact(activeEvents, activeSurface, opts)
    assert.equal(auto.ok, true)
    assert.equal(auto.turnState, 'active')
    const manual = planCompact(activeEvents, activeSurface, { ...opts, manual: true })
    assert.equal(manual.ok, true)
    assert.equal(manual.turnState, 'stopped')

    const settledEvents = [system(0), user(10, '第一轮问题'), assistant(11, '第一轮最终回复'), user(20, '第二轮问题'), assistant(21, '第二轮最终回复')]
    const manualSettled = planCompact(settledEvents, [0, 10, 11, 20, 21], { ...opts, manual: true })
    assert.equal(manualSettled.ok, true)
    assert.equal(manualSettled.turnState, 'settled')
  })
})

describe('#3 压缩熔断通知不得冒充真实用户消息', () => {
  const notice = (seq) => ({
    type: 'user/message', seq,
    data: { id: `n${seq}`, role: 'user', content: [{ type: 'text', text: '自动压缩已连续失败，已熔断挂起，请手动处理。' }], source: { kind: 'plugin:kt-rewind-notice' } },
  })
  it('英文会话 + 熔断通知：latestUserTextOf / languageAnchorOf 仍为英文用户消息', async () => {
    const { latestUserTextOf, languageAnchorOf } = await import('../lib/compaction-host.mjs')
    const events = [system(0), user(10, 'Please fix the failing tests and report the result.'), assistant(11, 'I will check.'), notice(12)]
    assert.equal(latestUserTextOf(events), 'Please fix the failing tests and report the result.')
    assert.equal(languageAnchorOf(events), 'Please fix the failing tests and report the result.')
  })
  it('isRealUserEvent(通知) === false，detectTurnState / planCompact 不被通知切分或误判', async () => {
    const { isRealUserEvent } = await import('../lib/compaction.mjs')
    const events = [system(0), user(10, 'Please fix the failing tests.'), assistant(11, 'Done and verified.'), notice(12)]
    assert.equal(isRealUserEvent(notice(12)), false)
    assert.equal(isRealUserEvent(user(13, 'ok')), true)
    assert.equal(detectTurnState(events), 'settled')
    const eventsWithNotice = [system(0), user(10, '第一轮问题'), assistant(11, '完成'), notice(12), user(13, '继续推进')]
    const plan = planCompact(eventsWithNotice, [0, 10, 11, 12, 13], { keepTokens: 10, estimateTokens: (event) => ({ 0: 0, 10: 10, 11: 10, 12: 1, 13: 10 }[event.seq] ?? 10) })
    assert.equal(plan.ok, true)
    assert.equal(plan.keptTurns, 1, '通知不计入保留轮次')
  })
})

describe('#36/#38 composeCompactReplacement 早退不忽略新 state', () => {
  it('已含 preamble+<compacted-summary> 的输入：同 state 幂等不重复；换 state 剥旧框定按新 state 重组', () => {
    const active = composeCompactReplacement('正文第一行\n正文第二行', { state: TURN_STATE.ACTIVE })
    assert.ok(active.includes(turnFraming(TURN_STATE.ACTIVE).opening))
    assert.ok(active.includes(turnFraming(TURN_STATE.ACTIVE).tail))
    assert.equal(composeCompactReplacement(active, { state: TURN_STATE.ACTIVE }), active, '同 state 幂等')

    const stopped = composeCompactReplacement(active, { state: TURN_STATE.STOPPED })
    assert.ok(stopped.includes(turnFraming(TURN_STATE.STOPPED).opening))
    assert.ok(stopped.includes(turnFraming(TURN_STATE.STOPPED).tail))
    assert.equal(stopped.includes(turnFraming(TURN_STATE.ACTIVE).opening), false, '旧 active 开场白必须剥掉')
    assert.equal(stopped.includes(turnFraming(TURN_STATE.ACTIVE).tail), false, '旧 active 尾巴必须剥掉')
    assert.ok(stopped.includes('正文第一行\n正文第二行'), '正文保留')
    assert.equal((stopped.match(/<compacted-summary>/gu) ?? []).length, 1)
    assert.equal((stopped.match(/<compacted-summary>/gu) ?? []).length, 1)
    assert.equal(composeCompactReplacement(stopped, { state: TURN_STATE.STOPPED }), stopped, '新 state 同样幂等')

    const settled = composeCompactReplacement(stopped, { state: TURN_STATE.SETTLED })
    assert.ok(settled.includes(turnFraming(TURN_STATE.SETTLED).opening))
    assert.ok(settled.includes(turnFraming(TURN_STATE.SETTLED).tail))
    assert.equal(settled.includes(turnFraming(TURN_STATE.STOPPED).opening), false)
    assert.equal(settled.includes(turnFraming(TURN_STATE.STOPPED).tail), false)
    assert.ok(settled.includes('正文第一行\n正文第二行'))
  })
})
