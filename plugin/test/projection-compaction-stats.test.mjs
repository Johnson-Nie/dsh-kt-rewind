import test from 'node:test'
import assert from 'node:assert/strict'
import { applyKtRewindProjection, initKtRewindProjection, hiddenRangeSchema, ktRewindProjectionSchema } from '../lib/projection.mjs'
import { COMPACT_SOURCE_KIND, COMPACT_STATS_RECORD_TYPE } from '../lib/constants.mjs'

const manualMarker = {
  seq: 11, type: 'user/message', surfaceOp: { op: 'replace', startSeq: 5, endSeq: 10 },
  data: { source: { kind: COMPACT_SOURCE_KIND } },
}
const stats = { mode: 'manual', stepsSummarized: 12, tokensBefore: 182400, tokensAfter: 31200, summaryTokens: 5100, durationMs: 48000 }

test('proj 账目：旧日志无 stats 字段保持兼容（不渲染账目行）', () => {
  const state = applyKtRewindProjection(initKtRewindProjection(), manualMarker)
  assert.deepEqual(state.hidden, [{ startSeq: 5, endSeq: 10, markerSeq: 11 }])
  assert.equal('stats' in state.hidden[0], false)
  assert.equal(hiddenRangeSchema.parse(state.hidden[0]).stats, undefined)
  assert.deepEqual(ktRewindProjectionSchema.parse(state), state)
})

test('proj 账目：手动压缩标记 + 伴生 stats 记录合并进同一 hidden 区间', () => {
  let state = applyKtRewindProjection(initKtRewindProjection(), manualMarker)
  state = applyKtRewindProjection(state, {
    seq: 12, type: COMPACT_STATS_RECORD_TYPE, ignorable: true,
    data: { markerSeq: 11, startSeq: 5, endSeq: 10, stats },
  })
  assert.equal(state.hidden.length, 1)
  assert.deepEqual(state.hidden[0], { startSeq: 5, endSeq: 10, markerSeq: 11, stats })
  // wire schema 接受 stats
  assert.deepEqual(ktRewindProjectionSchema.parse(state).hidden[0].stats, stats)
})

test('proj 账目：自动接管（宿主 compact-checkpoint 原生区间）由 stats 记录带区间生成 hidden 并透传账目', () => {
  const autoStats = { mode: 'auto', stepsSummarized: 4, tokensBefore: 80000, tokensAfter: 12000, summaryTokens: 2000, durationMs: 40000 }
  const state = applyKtRewindProjection(initKtRewindProjection(), {
    seq: 30, type: COMPACT_STATS_RECORD_TYPE, ignorable: true,
    data: { markerSeq: 28, startSeq: 20, endSeq: 27, stats: autoStats },
  })
  assert.deepEqual(state.hidden, [{ startSeq: 20, endSeq: 27, markerSeq: 28, stats: autoStats }])
  // 预写命中同样走此路径并带 mode 标记
  const hitStats = { ...autoStats, mode: 'precompact-hit', durationMs: 700 }
  const hitState = applyKtRewindProjection(initKtRewindProjection(), {
    seq: 40, type: COMPACT_STATS_RECORD_TYPE, ignorable: true,
    data: { markerSeq: 38, startSeq: 31, endSeq: 37, stats: hitStats },
  })
  assert.equal(hitState.hidden[0].stats.mode, 'precompact-hit')
})

test('proj 账目：多次压缩各自携带账目，不串、不覆盖；hide-range 合并保留 stats', () => {
  let state = initKtRewindProjection()
  state = applyKtRewindProjection(state, { ...manualMarker, seq: 11, surfaceOp: { op: 'replace', startSeq: 5, endSeq: 10 } })
  state = applyKtRewindProjection(state, { seq: 12, type: COMPACT_STATS_RECORD_TYPE, ignorable: true, data: { markerSeq: 11, startSeq: 5, endSeq: 10, stats } })
  const secondStats = { mode: 'auto', stepsSummarized: 2, tokensBefore: 50000, tokensAfter: 9000, summaryTokens: 1200, durationMs: 2000 }
  state = applyKtRewindProjection(state, { ...manualMarker, seq: 23, surfaceOp: { op: 'replace', startSeq: 15, endSeq: 22 } })
  state = applyKtRewindProjection(state, { seq: 24, type: COMPACT_STATS_RECORD_TYPE, ignorable: true, data: { markerSeq: 23, startSeq: 15, endSeq: 22, stats: secondStats } })
  assert.deepEqual(state.hidden.map(r => r.markerSeq), [11, 23])
  assert.deepEqual(state.hidden[0].stats, stats)
  assert.deepEqual(state.hidden[1].stats, secondStats)
  // hide-range 记录合并到同一 markerSeq 时保留账目
  state = applyKtRewindProjection(state, {
    seq: 25, type: 'plugin:kt-rewind/hide-range', ignorable: true,
    data: { startSeq: 15, endSeq: 22, markerSeq: 23, seqs: [15, 16] },
  })
  assert.equal(state.hidden[1].markerSeq, 23)
  assert.deepEqual(state.hidden[1].stats, secondStats)
  assert.deepEqual(state.hidden[1].seqs, [15, 16])
})

test('proj 账目：坏 stats 记录忽略，不破坏旧区间', () => {
  let state = applyKtRewindProjection(initKtRewindProjection(), manualMarker)
  const before = state
  state = applyKtRewindProjection(state, { seq: 12, type: COMPACT_STATS_RECORD_TYPE, ignorable: true, data: { markerSeq: 11, stats: { mode: 'manual' } } })
  assert.equal(state, before)
  state = applyKtRewindProjection(state, { seq: 13, type: COMPACT_STATS_RECORD_TYPE, ignorable: true, data: null })
  assert.equal(state, before)
})
