// test/compaction-breaker-wiring.test.mjs — issue #42：host 接线（verify 后实测仍超→挂起+用户可见通知且只通知一次；估算兜底注明；手动压缩复位）。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHostPrecompact } from '../lib/host-precompact.mjs'
import { createCompactionBreaker, loadBreakerState, saveBreakerState } from '../lib/compaction-breaker.mjs'

function makeSession({ bigChars = 100, bigUserChars = 0 } = {}) {
  const events = new Map()
  const appended = []
  const nodes = []
  let seq = 1
  const push = (e) => { events.set(e.seq, e); nodes.push(e.seq) }
  push({ seq: seq++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '开始' }], message: { role: 'user', content: [{ type: 'text', text: '开始' }] } } })
  push({ seq: seq++, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } } })
  push({ seq: seq++, type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'X'.repeat(bigChars) }] } } })
  if (bigUserChars > 0) {
    const big = 'U'.repeat(bigUserChars)
    push({ seq: seq++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: big }], message: { role: 'user', content: [{ type: 'text', text: big }] } } })
  }
  push({ seq: seq++, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }], message: { role: 'user', content: [{ type: 'text', text: '继续' }] } } })
  push({ seq: seq++, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '完成' }] } } })
  const session = {
    id: 's-breaker',
    requestHeader: () => ({ config: { provider: '', model: '', maxTokens: 0 } }),
    surface: { nodes },
    eventAt: s => events.get(s),
    deriveEventMessage: e => e.data.message,
    snapshotEvents: () => [...events.values()],
    append(type, data, meta) { appended.push({ type, data, meta }); return { seq: seq++, type, data } },
  }
  return { session, appended }
}

async function makeHost({ tokens = null, sessionOpts = {}, withEngine = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-breaker-host-'))
  const { session } = makeSession(sessionOpts)
  const meterState = { tokens }
  const calls = { maybeStart: [], noteSucceeded: [] }
  const fakePrecompact = {
    maybeStart(args) { calls.maybeStart.push(args) },
    noteCompactionSucceeded(id) { calls.noteSucceeded.push(id) },
    status: () => ({ cooldown: false }),
    dispose() {}, invalidate() {},
  }
  const engine = withEngine ? {
    config: { thresholdRatio: 0.8, maxTokens: 65536 },
    async summarize() { return { summary: [{ type: 'text', text: 'NATIVE' }] } },
    async compactNow() { return { compacted: true } },
  } : null
  const ctx = {
    registry: { values: () => (engine ? [{ fibers: [{ ctx: { get: n => (n === 'compaction' ? engine : undefined) } }] }] : []) },
    get(name) {
      if (name === 'tokenMeter') return {
        measure: () => (meterState.tokens === null ? { contextWindow: 200000 } : { tokens: meterState.tokens, contextWindow: 200000 }),
        estimateMessage: m => Math.ceil(JSON.stringify(m?.content ?? '').length / 3),
      }
      return undefined
    },
    on() { return () => {} },
    effect(fn) { const dispose = fn(); return () => { dispose?.() } },
  }
  const live = { compactThresholdPercent: 50, compactThresholdTokens: 0, precompactBackground: true, compactReplaceNative: true, toolPruneKeepRecent: 1, toolPruneKeepTokens: 0 }
  const warnings = []
  const host = createHostPrecompact({ ctx, dataDirOf: () => dir, getLive: () => live, handoffHost: {}, warn: m => warnings.push(m), precompact: fakePrecompact })
  return { host, dir, session, engine, meterState, calls, warnings, async cleanup() { host.compactionOverride.dispose(); await fs.rm(dir, { recursive: true, force: true }) } }
}

describe('#42 压缩熔断 host 接线', () => {
  it('提交后 verify + 下次实测 usage 仍≥预算→挂起并通过 agent.followup 通知用户一次，后续重复 tick 不重复通知', async () => {
    const h = await makeHost({ tokens: 120000 })
    try {
      saveBreakerState(h.dir, h.session.id, createCompactionBreaker({ phase: 'verify', budgetTokens: 100000, windowTokens: 200000 }))
      const notes = []
      const agent = { session: h.session, followup: async (message) => { notes.push(message) } }
      await h.host.precompactTick(agent)
      assert.equal(notes.length, 1)
      const text = notes[0].content.map(b => b.text).join('')
      assert.match(text, /熔断|挂起/u)
      assert.match(text, /手动压缩仍可用/u)
      assert.match(text, /实测/u)
      assert.equal(loadBreakerState(h.dir, h.session.id).phase, 'suspended')
      assert.equal(h.calls.maybeStart.length, 0, '挂起时 maybeStart 不启动')
      await h.host.precompactTick(agent)
      assert.equal(notes.length, 1, '重复触发只通知一次')
      assert.equal(h.calls.maybeStart.length, 0)
    } finally { await h.cleanup() }
  })

  it('无实测 usage 用插件估算兜底并在通知中注明估算/无实测', async () => {
    const h = await makeHost({ tokens: null, sessionOpts: { bigUserChars: 300000 } })
    try {
      saveBreakerState(h.dir, h.session.id, createCompactionBreaker({ phase: 'verify', budgetTokens: 100000, windowTokens: 200000 }))
      const notes = []
      await h.host.precompactTick({ session: h.session, followup: async (message) => { notes.push(message) } })
      assert.equal(notes.length, 1)
      const text = notes[0].content.map(b => b.text).join('')
      assert.match(text, /估算/u)
      assert.match(text, /无实测/u)
      const state = loadBreakerState(h.dir, h.session.id)
      assert.equal(state.phase, 'suspended')
      assert.equal(state.suspendedUsageSource, 'estimate')
    } finally { await h.cleanup() }
  })

  it('手动压缩不受挂起影响并复位熔断状态', async () => {
    const h = await makeHost({ tokens: 120000, withEngine: true })
    try {
      saveBreakerState(h.dir, h.session.id, createCompactionBreaker({ phase: 'suspended', budgetTokens: 100000, windowTokens: 200000, suspendedTokens: 120000, suspendedAt: 1000 }))
      const result = await h.engine.compactNow(h.session)
      assert.equal(result.compacted, true, '手动压缩照常完成')
      assert.equal(loadBreakerState(h.dir, h.session.id).phase, 'idle', '手动压缩复位熔断')
      assert.equal(h.calls.noteSucceeded.includes(h.session.id), true)
    } finally { await h.cleanup() }
  })
})

describe('#3 熔断通知来源标记', () => {
  it('host notifyUser 注入的通知消息 source.kind 为 plugin:kt-rewind-notice', async () => {
    const h = await makeHost({ tokens: 120000 })
    try {
      saveBreakerState(h.dir, h.session.id, createCompactionBreaker({ phase: 'verify', budgetTokens: 100000, windowTokens: 200000 }))
      const notes = []
      await h.host.precompactTick({ session: h.session, followup: async (message) => { notes.push(message) } })
      assert.equal(notes.length, 1)
      assert.equal(notes[0].source?.kind, 'plugin:kt-rewind-notice')
    } finally { await h.cleanup() }
  })
})
