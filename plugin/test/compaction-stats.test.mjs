import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCompactionStats, normalizeCompactionStats, countSummarizedSteps, measureSummaryTokens,
  pickTokensBefore, pickTokensAfter, formatTokenCount, formatDuration,
  formatCompactionStatsLine, buildCompactionStatsViewModel,
} from '../lib/compaction-stats.mjs'

test('账目内核：手动/自动/预写命中统一规整', () => {
  const manual = buildCompactionStats({
    mode: 'manual', stepsSummarized: 12, tokensBefore: 182400, tokensAfter: 31200, summaryTokens: 5100, durationMs: 48000,
  })
  assert.deepEqual(manual, { mode: 'manual', stepsSummarized: 12, tokensBefore: 182400, tokensAfter: 31200, summaryTokens: 5100, durationMs: 48000 })
  const auto = buildCompactionStats({ mode: 'auto', stepsSummarized: 3, tokensBefore: 100000, tokensAfter: 42000, summaryTokens: 900, durationMs: 1500 })
  assert.equal(auto.mode, 'auto')
  const hit = buildCompactionStats({ mode: 'precompact-hit', stepsSummarized: 3, tokensBefore: 100000, tokensAfter: 42000, summaryTokens: 900, durationMs: 300 })
  assert.equal(hit.mode, 'precompact-hit')
  // 缺必填字段/非法 mode/负值 → 不产出账目
  assert.equal(buildCompactionStats({ mode: 'manual', stepsSummarized: 1, tokensBefore: 10 }), undefined)
  assert.equal(buildCompactionStats({ mode: 'bogus', stepsSummarized: 1, tokensBefore: 10, durationMs: 1 }), undefined)
  assert.equal(buildCompactionStats({ mode: 'manual', stepsSummarized: -1, tokensBefore: 10, durationMs: 1 }), undefined)
  assert.equal(buildCompactionStats(undefined), undefined)
  // 可选字段非法时省略而不拖垮账目
  const partial = normalizeCompactionStats({ mode: 'auto', stepsSummarized: 2, tokensBefore: 500, tokensAfter: NaN, summaryTokens: -5, durationMs: 20 })
  assert.deepEqual(partial, { mode: 'auto', stepsSummarized: 2, tokensBefore: 500, durationMs: 20 })
})

test('账目内核：token 取同源读数（前 pressure 优先、后 projected 优先）', () => {
  assert.equal(pickTokensBefore({ pressureTokens: 182400, projectedTokens: 190000 }), 182400)
  assert.equal(pickTokensBefore({ projectedTokens: 190000 }), 190000)
  assert.equal(pickTokensBefore({}), undefined)
  assert.equal(pickTokensAfter({ pressureTokens: 182400, projectedTokens: 31200 }), 31200)
  assert.equal(pickTokensAfter({ pressureTokens: 31200 }), 31200)
  assert.equal(pickTokensAfter(null), undefined)
})

test('账目内核：步数按 assistant/message + tool/result 且只统计被摘要区间', () => {
  const events = [
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'assistant/message' },
    { seq: 3, type: 'tool/result' },
    { seq: 4, type: 'assistant/message' },
    { seq: 5, type: 'user/message' },
    { seq: 6, type: 'assistant/message' },
  ]
  assert.equal(countSummarizedSteps(events, [1, 2, 3, 4]), 3)
  assert.equal(countSummarizedSteps(events, new Set([2, 6])), 2)
  assert.equal(countSummarizedSteps(events, []), 0)
})

test('账目内核：summaryTokens 用 tokenMeter 测摘要文档，缺失时降级估算', () => {
  let seen
  const meter = { estimateMessage: (msg) => { seen = msg; return 1234 } }
  assert.equal(measureSummaryTokens(meter, '摘要正文'), 1234)
  assert.deepEqual(seen, { role: 'user', content: [{ type: 'text', text: '摘要正文' }] })
  assert.equal(measureSummaryTokens(undefined, 'abcdef'), 2)
  assert.equal(measureSummaryTokens({ estimateMessage: () => { throw new Error('boom') } }, 'abcdef'), 2)
  assert.equal(measureSummaryTokens(meter, ''), 0)
})

test('客户端 view-model：k/M 一位小数、整秒、预写标记', () => {
  assert.equal(formatTokenCount(999), '999')
  assert.equal(formatTokenCount(1000), '1.0k')
  assert.equal(formatTokenCount(182400), '182.4k')
  assert.equal(formatTokenCount(1250000), '1.3M')
  assert.equal(formatDuration(48000), '48s')
  assert.equal(formatDuration(1500), '1.5s')
  assert.equal(formatDuration(65000), '1m05s')

  const line = formatCompactionStatsLine({ mode: 'manual', stepsSummarized: 12, tokensBefore: 182400, tokensAfter: 31200, summaryTokens: 5100, durationMs: 48000 })
  assert.equal(line, '12 步已摘要 · 上下文 182.4k → ~31.2k（摘要 5.1k）· 耗时 48s')
  const autoLine = formatCompactionStatsLine({ mode: 'auto', stepsSummarized: 4, tokensBefore: 80000, tokensAfter: 12000, summaryTokens: 2000, durationMs: 40000 })
  assert.equal(autoLine, '4 步已摘要 · 上下文 80.0k → ~12.0k（摘要 2.0k）· 耗时 40s')
  assert.ok(!autoLine.includes('预写'))
  const hitLine = formatCompactionStatsLine({ mode: 'precompact-hit', stepsSummarized: 4, tokensBefore: 80000, tokensAfter: 12000, summaryTokens: 2000, durationMs: 700 })
  assert.equal(hitLine, '4 步已摘要 · 上下文 80.0k → ~12.0k（摘要 2.0k）· 耗时 0.7s · 预写命中')
})

test('客户端 view-model：旧日志无 stats 时 visible=false 不渲染', () => {
  assert.equal(formatCompactionStatsLine(undefined), '')
  assert.equal(formatCompactionStatsLine({}), '')
  assert.deepEqual(buildCompactionStatsViewModel(undefined), { visible: false, line: '', prewrite: false })
  const vm = buildCompactionStatsViewModel({ mode: 'precompact-hit', stepsSummarized: 2, tokensBefore: 12000, tokensAfter: 3000, summaryTokens: 800, durationMs: 400 })
  assert.equal(vm.visible, true)
  assert.equal(vm.prewrite, true)
  assert.equal(vm.mode, 'precompact-hit')
  assert.equal(vm.line, '2 步已摘要 · 上下文 12.0k → ~3.0k（摘要 800）· 耗时 0.4s · 预写命中')
})
