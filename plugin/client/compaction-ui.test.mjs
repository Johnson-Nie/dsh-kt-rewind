import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatCompactionStatsLine as libFormatStatsLine,
  buildCompactionStatsViewModel as libBuildStatsViewModel,
} from '../lib/compaction-stats.mjs'
import {
  compactProgressText as libProgressText,
  normalizeCompactCancelFeedback as libNormalizeCancelFeedback,
  buildCompactStatusViewModel as libBuildCompactStatusViewModel,
} from '../lib/compact-flow.mjs'

await import('./index.js')
const core = globalThis.__ktRewindInternals

test('client 账目行与 lib/compaction-stats 逐例同输出（k/M 一位小数、预写命中、旧日志）', () => {
  const cases = [
    { mode: 'manual', stepsSummarized: 12, tokensBefore: 182000, tokensAfter: 24000, summaryTokens: 3100, durationMs: 4200 },
    { mode: 'auto', stepsSummarized: 3, tokensBefore: 999, tokensAfter: 999999, summaryTokens: 500, durationMs: 60000 },
    { mode: 'precompact-hit', stepsSummarized: 7, tokensBefore: 1500, tokensAfter: 1500, summaryTokens: 900, durationMs: 61900 },
    { mode: 'manual', stepsSummarized: 0, tokensBefore: 0, tokensAfter: 0, summaryTokens: 0, durationMs: 0 },
    { mode: 'auto', stepsSummarized: 4, tokensBefore: 1234567, durationMs: 138499 },
    { mode: 'manual', stepsSummarized: 2, tokensBefore: 2100, tokensAfter: 1000, durationMs: 950 },
    null,
    undefined,
    {},
    { mode: 'bogus', stepsSummarized: 1, tokensBefore: 10, durationMs: 10 },
    { mode: 'manual', stepsSummarized: 1, tokensBefore: 10 },
    { mode: 'manual', stepsSummarized: -1, tokensBefore: 10, durationMs: 10 },
  ]
  for (const stats of cases) {
    assert.equal(core.compactFormatStatsLine(stats), libFormatStatsLine(stats), JSON.stringify(stats))
    assert.deepEqual(core.compactStatsViewModel(stats), libBuildStatsViewModel(stats), JSON.stringify(stats))
  }
  assert.equal(core.compactFormatTokenCount(999), '999')
  assert.equal(core.compactFormatTokenCount(1500), '1.5k')
  assert.equal(core.compactFormatTokenCount(1234567), '1.2M')
  const prewrite = core.compactStatsViewModel({ mode: 'precompact-hit', stepsSummarized: 1, tokensBefore: 2000, durationMs: 1500 })
  assert.equal(prewrite.visible, true)
  assert.equal(prewrite.prewrite, true)
  assert.match(prewrite.line, /· 预写命中$/u)
  assert.deepEqual(core.compactStatsViewModel(null), { visible: false, line: '', prewrite: false })
})

test('隐藏区间账目行：手动 marker 与自动 compact-checkpoint 有 stats 才出条目，旧日志/无 stats 不占位', () => {
  const manualStats = { mode: 'manual', stepsSummarized: 12, tokensBefore: 182000, tokensAfter: 24000, summaryTokens: 3100, durationMs: 4200 }
  const autoStats = { mode: 'auto', stepsSummarized: 5, tokensBefore: 91000, tokensAfter: 12000, durationMs: 30000 }
  const projection = {
    hidden: [
      { startSeq: 1, endSeq: 10, markerSeq: 11, stats: manualStats },
      { startSeq: 20, endSeq: 30, markerSeq: 31, stats: autoStats },
      { startSeq: 40, endSeq: 45, markerSeq: 46 },
      { startSeq: 50, endSeq: 55, markerSeq: 56, stats: { mode: 'manual' } },
    ],
  }
  const ranges = core.extractHiddenRanges(projection)
  assert.deepEqual(ranges[0].stats, manualStats)
  const entries = core.compactStatsEntries(projection)
  assert.equal(entries.length, 2)
  assert.deepEqual(entries.map(e => e.markerSeq), [11, 31])
  assert.equal(entries[0].line, '12 步已摘要 · 上下文 182.0k → ~24.0k（摘要 3.1k）· 耗时 4.2s')
  assert.equal(entries[1].line, '5 步已摘要 · 上下文 91.0k → ~12.0k· 耗时 30s')
  assert.equal(entries[0].prewrite, false)
  assert.equal(core.compactStatsLineForMarker(projection, 11).line, entries[0].line)
  assert.equal(core.compactStatsLineForMarker(projection, '31').line, entries[1].line)
  assert.equal(core.compactStatsLineForMarker(projection, 46), null)
  assert.equal(core.compactStatsLineForMarker(projection, 56), null)
  assert.deepEqual(core.compactStatsEntries({ hidden: [{ startSeq: 1, endSeq: 2, markerSeq: 3 }] }), [])
  assert.deepEqual(core.compactStatsEntries(null), [])
})

test('压缩状态行 view-model 与 lib/compact-flow 同输出（手动计时、自动无取消、一次性回显）', () => {
  const cases = [
    {},
    { running: null, nowMs: 1000 },
    { running: { source: 'manual', startedAt: 1000 }, nowMs: 1000 },
    { running: { source: 'manual', startedAt: 1000 }, nowMs: 6999 },
    { running: { source: 'manual', startedAt: 1000 }, nowMs: 500 },
    { running: { source: 'auto', startedAt: 1000 }, nowMs: 4500 },
    { cancelFeedback: { ok: true, message: '已取消，上下文未变' }, nowMs: 5000 },
    { cancelFeedback: { ok: false, error: '压缩已提交，不可取消' }, nowMs: 5000 },
    { cancelFeedback: { ok: true } },
    { cancelFeedback: { ok: false } },
    { running: { source: 'manual', startedAt: 0 }, nowMs: 1200, cancelFeedback: { ok: true, text: '已取消，上下文未变' } },
  ]
  for (const input of cases) {
    assert.deepEqual(core.compactStatusViewModel(input), libBuildCompactStatusViewModel(input), JSON.stringify(input))
  }
  assert.equal(core.compactProgressText({ source: 'manual', startedAt: 1000, nowMs: 6300 }), libProgressText({ source: 'manual', startedAt: 1000, nowMs: 6300 }))
  assert.equal(core.compactProgressText({ source: 'manual', startedAt: 1000, nowMs: 6300 }), '压缩中… 5s')
  assert.equal(core.compactProgressText({ source: 'auto', startedAt: 1000, nowMs: 6300 }), '自动压缩中… 5s')
  const manual = core.compactStatusViewModel({ running: { source: 'manual', startedAt: 1000 }, nowMs: 3000 })
  assert.deepEqual(manual.action, { id: 'compactCancel', label: '取消', enabled: true })
  assert.equal(manual.text, '压缩中… 2s')
  const auto = core.compactStatusViewModel({ running: { source: 'auto', startedAt: 1000 }, nowMs: 3000 })
  assert.equal(auto.visible, true)
  assert.equal(auto.action, null)
  assert.equal(auto.text, '自动压缩中… 2s')
  const okFeedback = core.compactStatusViewModel({ cancelFeedback: { ok: true, message: '已取消，上下文未变' }, nowMs: 3000 })
  assert.equal(okFeedback.state, 'feedback')
  assert.equal(okFeedback.tone, 'success')
  assert.equal(okFeedback.text, '已取消，上下文未变')
  assert.equal(okFeedback.action, null)
  const errFeedback = core.compactStatusViewModel({ cancelFeedback: { ok: false, error: '压缩已提交，不可取消' }, nowMs: 3000 })
  assert.equal(errFeedback.tone, 'error')
  assert.equal(errFeedback.text, '压缩已提交，不可取消')
})

test('normalizeCompactCancelFeedback 与 lib 同输出', () => {
  const cases = [
    { ok: true, message: '已取消，上下文未变' },
    { ok: true },
    { ok: false, error: '压缩已提交，不可取消' },
    { ok: false },
    null,
    undefined,
  ]
  for (const input of cases) {
    assert.deepEqual(core.compactNormalizeCancelFeedback(input), libNormalizeCancelFeedback(input), JSON.stringify(input))
  }
})

test('从聊天快照识别压缩进行态：仅手动命令带取消态；自动接管无取消；compact cancel 不算压缩', () => {
  const command = (over) => ({
    kind: 'command',
    key: 'command:cmd-1',
    data: { kind: 'command', commandId: 'cmd-1', name: 'kt-rewind', args: 'compact 聚焦协议', time: 5000, outcome: null, ...over },
  })
  const snapshotOf = (...nodes) => ({ nodes: new Map(nodes.map((n, i) => [String(n.key || i), n])) })

  const manual = core.detectCompactRunningFromSnapshot(snapshotOf(command({})))
  assert.deepEqual(manual, { source: 'manual', key: 'command:cmd-1', startedAt: 5000 })
  assert.equal(core.detectCompactRunningFromSnapshot(snapshotOf(command({ args: ' compact ' }))).source, 'manual')
  assert.equal(core.detectCompactRunningFromSnapshot(snapshotOf(command({ outcome: { kind: 'success', text: 'ok' } }))), null)
  assert.equal(core.detectCompactRunningFromSnapshot(snapshotOf(command({ args: 'compact cancel' }))), null)
  assert.equal(core.detectCompactRunningFromSnapshot(snapshotOf(command({ args: ' tidy' }))), null)
  assert.equal(core.detectCompactRunningFromSnapshot(snapshotOf(command({ name: 'other', args: 'compact' }))), null)

  const autoNode = { kind: 'compaction', key: 'auto-node', data: { kind: 'compaction-progress', status: 'running' } }
  const auto = core.detectCompactRunningFromSnapshot(snapshotOf(autoNode))
  assert.equal(auto.source, 'auto')
  assert.equal(auto.key, 'auto:auto-node')
  assert.equal(core.detectCompactRunningFromSnapshot(snapshotOf({ kind: 'compaction', key: 'ended', data: { kind: 'compaction-progress', status: 'ended' } })), null)

  const both = core.detectCompactRunningFromSnapshot(snapshotOf(autoNode, command({})))
  assert.equal(both.source, 'manual', '手动压缩提交阶段同时出现自动进度节点时仍归手动态')
  assert.equal(core.detectCompactRunningFromSnapshot(null), null)
  assert.equal(core.detectCompactRunningFromSnapshot({ nodes: new Map() }), null)
})

test('取消调用参数走 tidyCall(op compactCancel, sessionId)，成功/拒绝回显归一化', () => {
  const payload = core.compactCancelTidyPayload('session-42')
  assert.deepEqual(JSON.parse(payload), { op: 'compactCancel', sessionId: 'session-42' })
  assert.equal(typeof payload, 'string')

  const successRaw = { ok: true, value: { ok: true, json: JSON.stringify({ ok: true, code: 'cancelled', message: '已取消，上下文未变' }) } }
  assert.deepEqual(core.compactCancelFeedbackFromTidyResult(successRaw), { ok: true, text: '已取消，上下文未变' })

  const committedRaw = { ok: true, value: { ok: false, error: '压缩已提交，不可取消' } }
  assert.deepEqual(core.compactCancelFeedbackFromTidyResult(committedRaw), { ok: false, text: '压缩已提交，不可取消' })

  const topLevelError = { ok: false, error: '压缩已提交，不可取消' }
  assert.deepEqual(core.compactCancelFeedbackFromTidyResult(topLevelError), { ok: false, text: '压缩已提交，不可取消' })

  const notRunning = { ok: true, value: { ok: true, json: JSON.stringify({ ok: false, error: '当前没有进行中的手动压缩；自动接管压缩不提供取消' }) } }
  assert.equal(core.compactCancelFeedbackFromTidyResult(notRunning).ok, false)

  const okFeedback = core.compactCancelFeedbackFromTidyResult(successRaw)
  const okViewModel = core.compactStatusViewModel({ cancelFeedback: { ok: okFeedback.ok, message: okFeedback.text }, nowMs: 9000 })
  assert.equal(okViewModel.visible, true)
  assert.equal(okViewModel.text, '已取消，上下文未变')
  assert.equal(okViewModel.tone, 'success')
  const failFeedback = core.compactCancelFeedbackFromTidyResult(committedRaw)
  const failViewModel = core.compactStatusViewModel({ cancelFeedback: { ok: failFeedback.ok, message: failFeedback.text }, nowMs: 9000 })
  assert.equal(failViewModel.tone, 'error')
  assert.equal(failViewModel.text, '压缩已提交，不可取消')
})

test('回显超时常量存在且取消按钮文案为「取消」', () => {
  assert.equal(core.KT_COMPACT_FEEDBACK_TIMEOUT_MS, 6000)
  const vm = core.compactStatusViewModel({ running: { source: 'manual', startedAt: 0 }, nowMs: 0 })
  assert.equal(vm.action.label, '取消')
  assert.equal(vm.action.enabled, true)
})
