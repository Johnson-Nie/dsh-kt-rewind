// test/precompact-shrink-wiring.test.mjs — issue #44：host precompactTick / buildCompactDocument 接线（瘦身后够用→不触发摘要；不够→触发）。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHostPrecompact } from '../lib/host-precompact.mjs'

function makeSession(bigChars, bigUserChars = 0) {
  const events = new Map()
  const appended = []
  let next = 100
  const nodes = []
  let seq = 1
  const add = (e) => events.set(e.seq, e)
  const push = (e) => { add(e); nodes.push(e.seq) }
  push({ seq: seq++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '任务开始' }], message: { role: 'user', content: [{ type: 'text', text: '任务开始' }] } } })
  push({ seq: seq++, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } } })
  push({ seq: seq++, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'X'.repeat(bigChars) }] } } })
  if (bigUserChars > 0) {
    const big = 'U'.repeat(bigUserChars)
    push({ seq: seq++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: big }], message: { role: 'user', content: [{ type: 'text', text: big }] } } })
  }
  push({ seq: seq++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }], message: { role: 'user', content: [{ type: 'text', text: '继续' }] } } })
  push({ seq: seq++, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] } } })
  const session = {
    id: 's-host-shrink',
    requestHeader: () => ({ config: { provider: '', model: '', maxTokens: 0 } }),
    surface: { nodes },
    eventAt: seq => events.get(seq),
    deriveEventMessage: e => e.data.message,
    snapshotEvents: () => [...events.values()],
    append(type, data, meta) {
      const seq = next++
      const event = { seq, type, data }
      events.set(seq, event)
      appended.push({ seq, type, data, meta })
      if (meta?.surfaceOp?.op === 'replace') {
        const at = session.surface.nodes.indexOf(meta.surfaceOp.startSeq)
        if (at >= 0) session.surface.nodes[at] = seq
      }
      return event
    },
  }
  return { session, appended, events }
}

function makeHost({ tokens, bigChars, bigUserChars = 0, contextWindow = 200000 }) {
  const { session, appended, events } = makeSession(bigChars, bigUserChars)
  const calls = { maybeStart: [], llm: 0 }
  const fakePrecompact = {
    maybeStart(args) { calls.maybeStart.push(args) },
    status: () => ({ cooldown: false }),
    dispose() {},
    invalidate() {},
    noteCompactionSucceeded() {},
  }
  const ctx = {
    registry: { values: () => [] },
    get(name) {
      if (name === 'tokenMeter') return { measure: () => ({ tokens, contextWindow }), estimateMessage: (m) => Math.ceil(JSON.stringify(m?.content ?? '').length / 3) }
      if (name === 'llm') return { stream() { calls.llm += 1; return (async function* () {})() } }
      return undefined
    },
    on() { return () => {} },
    effect(fn) { const dispose = fn(); return () => { dispose?.() } },
  }
  const live = { compactThresholdPercent: 50, compactThresholdTokens: 0, precompactBackground: true, compactReplaceNative: true, toolPruneKeepRecent: 1, toolPruneKeepTokens: 0 }
  const warnings = []
  const host = createHostPrecompact({ ctx, dataDirOf: () => '/tmp', getLive: () => live, handoffHost: {}, warn: m => warnings.push(m), precompact: fakePrecompact })
  return { host, session, appended, events, calls, live, warnings }
}

describe('#44 precompactTick 自动压缩前先瘦身旧工具结果', () => {
  it('瘦身后估算回到预算内：落盘截短替换，本轮不触发摘要（maybeStart 不调用）', async () => {
    const h = makeHost({ tokens: 100000, bigChars: 90000 })
    try {
      await h.host.precompactTick({ session: h.session })
      const replaced = h.appended.filter(e => e.type === 'tool/result')
      assert.ok(replaced.length >= 1, '旧工具结果应被截短/替换')
      assert.ok(h.appended.some(e => e.type === 'compaction/prune' && e.data.shadowedSeqs.includes(3)))
      assert.equal(h.calls.maybeStart.length, 0, '回到预算内不调用摘要')
      assert.equal(h.calls.llm, 0)
    } finally { h.host.compactionOverride.dispose() }
  })

  it('瘦身后仍超预算：继续调用 maybeStart 触发摘要', async () => {
    const h = makeHost({ tokens: 120000, bigChars: 9000, bigUserChars: 120000 })
    try {
      await h.host.precompactTick({ session: h.session })
      assert.ok(h.appended.some(e => e.type === 'tool/result'), '仍应先尝试收缩旧工具结果')
      assert.equal(h.calls.maybeStart.length, 1, '不够时仍要触发摘要')
      assert.ok(h.calls.maybeStart[0].contextTokens < 120000, '传给摘要的用量应反映收缩后的估算')
    } finally { h.host.compactionOverride.dispose() }
  })

  it('buildCompactDocument 在副本上收缩旧工具结果，不污染原事件', async () => {
    const h = makeHost({ tokens: 100000, bigChars: 90000 })
    try {
      const original = h.events.get(3).data.message.content[0].text
      const doc = await h.host.buildCompactDocument({ session: h.session, progressMarkdown: '## Task Overview\n做 X' })
      assert.ok(typeof doc === 'string' && doc.includes('做 X'))
      assert.equal(h.events.get(3).data.message.content[0].text, original, '原事件不被污染')
    } finally { h.host.compactionOverride.dispose() }
  })
})
