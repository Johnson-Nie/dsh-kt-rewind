import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { mountPlugin, appendUserMessage, settle } from './helpers/ctx-harness.mjs'
import {
  buildContextPanel,
  normalizePanelCompactionStats,
  extractHardRulesBlockTexts,
  measurePanelTextTokens,
  COMPACT_STATS_LOG_TYPE,
} from '../lib/context-panel.mjs'

/** 按字符数计 token 的确定性 tokenMeter：摘要占用 = 全文长度，硬规则占用 = 各块长度之和。 */
const charTokenMeter = {
  estimateMessage(message) {
    const block = Array.isArray(message?.content) ? message.content[0] : null
    return typeof block?.text === 'string' ? block.text.length : 0
  },
}

function summaryEvent(seq, text, sourceKind = 'plugin:kt-rewind-compact') {
  return {
    type: 'user/message',
    seq,
    data: { id: `m${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: sourceKind } },
    surfaceOp: { op: 'replace', startSeq: seq - 2, endSeq: seq - 1 },
  }
}

function statsRecord(seq, markerSeq, stats) {
  return { type: COMPACT_STATS_LOG_TYPE, seq, ignorable: true, data: { markerSeq, startSeq: 1, endSeq: 2, stats } }
}

const SAMPLE_USAGE = {
  sessionId: 's1',
  pressureTokens: 96000,
  contextWindow: 128000,
  contextBreakdown: { systemTokens: 12000, toolsTokens: 18000, messageTokens: 66000 },
  thresholdMode: 'tokens',
  thresholdPercent: 0,
  thresholdTokens: 130000,
  effectiveThresholdTokens: 111616,
  headroomTokens: 16384,
  thresholdTruncated: true,
}

const SUMMARY_ONE = '摘要一\n<user-hard-rules>\n- 永远中文回答\n- 不改主仓\n</user-hard-rules>\n其余交接内容'
const SUMMARY_TWO = '摘要二（原生）\n没有硬规则'

describe('#14 Context 面板 — 账目容错与账本折叠', () => {
  it('normalizePanelCompactionStats：完整账目照收，缺字段只保留合法字段，空/损坏返回 null', () => {
    const full = { stepsSummarized: 12, tokensBefore: 153600, tokensAfter: 31200, summaryTokens: 4200, durationMs: 1234, mode: 'manual' }
    assert.deepEqual(normalizePanelCompactionStats(full), full)
    assert.deepEqual(normalizePanelCompactionStats({ tokensBefore: '153600', tokensAfter: 31200, mode: ' auto ' }), { tokensBefore: 153600, tokensAfter: 31200, mode: 'auto' })
    assert.deepEqual(normalizePanelCompactionStats({ mode: 'manual' }), { mode: 'manual' })
    assert.equal(normalizePanelCompactionStats({ stepsSummarized: -1, tokensBefore: 'oops', durationMs: NaN }), null)
    assert.equal(normalizePanelCompactionStats({}), null)
    assert.equal(normalizePanelCompactionStats(null), null)
    assert.equal(normalizePanelCompactionStats('broken'), null)
    assert.equal(normalizePanelCompactionStats([]), null)
  })

  it('extractHardRulesBlockTexts：抽出多个闭合块（含标签），忽略未闭合残块', () => {
    const text = 'A<user-hard-rules>一</user-hard-rules>B<user-hard-rules>二</user-hard-rules>C<user-hard-rules>残'
    assert.deepEqual(extractHardRulesBlockTexts(text), ['<user-hard-rules>一</user-hard-rules>', '<user-hard-rules>二</user-hard-rules>'])
    assert.deepEqual(extractHardRulesBlockTexts('无硬规则'), [])
    assert.deepEqual(extractHardRulesBlockTexts(''), [])
  })

  it('measurePanelTextTokens：优先 tokenMeter，不可用时按字符数降级', () => {
    assert.equal(measurePanelTextTokens(charTokenMeter, '12345'), 5)
    assert.equal(measurePanelTextTokens(null, '12345'), Math.ceil(5 / 3))
    assert.equal(measurePanelTextTokens({ estimateMessage() { throw new Error('boom') } }, '123'), 1)
    assert.equal(measurePanelTextTokens(charTokenMeter, ''), 0)
  })

  it('分类占用、阈值与 usage 同值；阈值线百分比 = 生效阈值 / 上下文窗口', () => {
    const panel = buildContextPanel({ usage: SAMPLE_USAGE, events: [], tokenMeter: charTokenMeter })
    assert.equal(panel.sessionId, 's1')
    assert.deepEqual(panel.usage, SAMPLE_USAGE)
    assert.equal(panel.breakdownAvailable, true)
    assert.deepEqual(panel.breakdown, SAMPLE_USAGE.contextBreakdown)
    assert.deepEqual(panel.threshold, {
      mode: 'tokens',
      percent: 0,
      tokens: 130000,
      effectiveThresholdTokens: 111616,
      effectivePercent: 87.2,
      headroomTokens: 16384,
      thresholdTruncated: true,
      contextWindow: 128000,
    })
    assert.deepEqual(panel.compaction, {
      count: 0,
      hasHistory: false,
      latest: null,
      currentSummary: { available: false, seq: null, tokens: 0, hardRulesTokens: 0 },
    })
  })

  it('provider 未上报 breakdown 时清零并标记不可用，不虚构分类数字', () => {
    const usage = { sessionId: 's2', pressureTokens: 5000, contextWindow: 32000, thresholdMode: 'percent', thresholdPercent: 40, thresholdTokens: 0, effectiveThresholdTokens: 12800, headroomTokens: 0, thresholdTruncated: false }
    const panel = buildContextPanel({ usage, events: [] })
    assert.equal(panel.breakdownAvailable, false)
    assert.deepEqual(panel.breakdown, { systemTokens: 0, toolsTokens: 0, messageTokens: 0 })
    assert.equal(panel.threshold.effectivePercent, 40)
    assert.equal(panel.threshold.thresholdTruncated, false)
  })

  it('压缩账本：累计次数、最近一次账目来自伴生记录 stats、当前摘要全文占用与硬规则块占用', () => {
    const events = [
      summaryEvent(10, SUMMARY_ONE),
      statsRecord(11, 10, { stepsSummarized: 4, tokensBefore: 90000, tokensAfter: 30000, summaryTokens: 4000, durationMs: 900, mode: 'manual' }),
      { type: 'assistant/message', seq: 15, data: { content: [{ type: 'text', text: '继续干活' }] } },
    ]
    const panel = buildContextPanel({ usage: SAMPLE_USAGE, events, surfaceNodes: [15, 10], tokenMeter: charTokenMeter })
    assert.equal(panel.compaction.count, 1)
    assert.equal(panel.compaction.hasHistory, true)
    assert.equal(panel.compaction.latest.seq, 10)
    assert.deepEqual(panel.compaction.latest.stats, { stepsSummarized: 4, tokensBefore: 90000, tokensAfter: 30000, summaryTokens: 4000, durationMs: 900, mode: 'manual' })
    assert.equal(panel.compaction.currentSummary.available, true)
    assert.equal(panel.compaction.currentSummary.seq, 10)
    assert.equal(panel.compaction.currentSummary.tokens, SUMMARY_ONE.length)
    const hardRules = '<user-hard-rules>\n- 永远中文回答\n- 不改主仓\n</user-hard-rules>'
    assert.equal(panel.compaction.currentSummary.hardRulesTokens, hardRules.length)
    assert.ok(panel.compaction.currentSummary.hardRulesTokens < panel.compaction.currentSummary.tokens)
  })

  it('两次压缩后 count+1、最近账目与当前摘要更新为第二次记录', () => {
    const secondStats = { stepsSummarized: 2, tokensBefore: 42000, tokensAfter: 18000, summaryTokens: 2100, durationMs: 300, mode: 'auto' }
    const events = [
      summaryEvent(10, SUMMARY_ONE),
      statsRecord(11, 10, { stepsSummarized: 4, tokensBefore: 90000, tokensAfter: 30000, summaryTokens: 4000, durationMs: 900, mode: 'manual' }),
      summaryEvent(20, SUMMARY_TWO, 'compact-checkpoint'),
      statsRecord(21, 20, secondStats),
    ]
    const panel = buildContextPanel({ usage: SAMPLE_USAGE, events, surfaceNodes: [20], tokenMeter: charTokenMeter })
    assert.equal(panel.compaction.count, 2)
    assert.equal(panel.compaction.latest.seq, 20)
    assert.deepEqual(panel.compaction.latest.stats, secondStats)
    assert.deepEqual(panel.compaction.currentSummary, { available: true, seq: 20, tokens: SUMMARY_TWO.length, hardRulesTokens: 0 })
  })

  it('projection hidden.stats 在伴生记录缺失时可用；伴生记录优先且坏的 stats 不覆盖已有账目', () => {
    const projectionStats = { stepsSummarized: 3, tokensBefore: 80000, tokensAfter: 20000, summaryTokens: 3000, durationMs: 650, mode: 'manual' }
    const events = [
      summaryEvent(10, SUMMARY_ONE),
      statsRecord(11, 10, { tokensBefore: 'bad', durationMs: -5 }),
      summaryEvent(20, SUMMARY_TWO, 'compact-checkpoint'),
      statsRecord(21, 20, { tokensBefore: 42000, tokensAfter: 18000, mode: 'auto' }),
    ]
    const panel = buildContextPanel({
      usage: SAMPLE_USAGE,
      events,
      surfaceNodes: [20],
      projectionHidden: [{ startSeq: 1, endSeq: 2, markerSeq: 10, stats: projectionStats }],
      tokenMeter: charTokenMeter,
    })
    assert.deepEqual(panel.compaction.latest.stats, { tokensBefore: 42000, tokensAfter: 18000, mode: 'auto' })
    const onlyProjection = buildContextPanel({
      usage: SAMPLE_USAGE,
      events: [summaryEvent(10, SUMMARY_ONE), statsRecord(11, 10, { tokensBefore: 'bad' })],
      surfaceNodes: [10],
      projectionHidden: [{ markerSeq: 10, stats: projectionStats }],
      tokenMeter: charTokenMeter,
    })
    assert.deepEqual(onlyProjection.compaction.latest.stats, projectionStats)
  })

  it('旧日志只有压缩标记、没有 stats：仍计入次数并按旧文档算摘要占用，最近账目为 null 不报错', () => {
    const events = [summaryEvent(10, SUMMARY_ONE), { type: 'user/message', seq: 12, data: { role: 'user', content: [{ type: 'text', text: '普通消息' }], source: { kind: 'user' } }, surfaceOp: 'append' }]
    const panel = buildContextPanel({ usage: SAMPLE_USAGE, events, surfaceNodes: [10, 12], tokenMeter: charTokenMeter })
    assert.equal(panel.compaction.count, 1)
    assert.equal(panel.compaction.hasHistory, true)
    assert.deepEqual(panel.compaction.latest, { seq: 10, stats: null })
    assert.equal(panel.compaction.currentSummary.available, true)
    assert.equal(panel.compaction.currentSummary.tokens, SUMMARY_ONE.length)
    assert.ok(panel.compaction.currentSummary.hardRulesTokens > 0)
  })

  it('无压缩历史：回退标记/普通消息不计入，当前摘要不可用且占用为 0', () => {
    const events = [
      { type: 'user/message', seq: 1, data: { role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }, surfaceOp: 'append' },
      { type: 'user/message', seq: 5, data: { role: 'user', content: [{ type: 'text', text: '已回退到这里' }], source: { kind: 'plugin:kt-rewind' } }, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 } },
    ]
    const panel = buildContextPanel({ usage: SAMPLE_USAGE, events, surfaceNodes: [1, 5], tokenMeter: charTokenMeter })
    assert.equal(panel.compaction.count, 0)
    assert.equal(panel.compaction.hasHistory, false)
    assert.equal(panel.compaction.latest, null)
    assert.deepEqual(panel.compaction.currentSummary, { available: false, seq: null, tokens: 0, hardRulesTokens: 0 })
  })

  it('摘要已被回退移出 surface：次数保留但当前摘要占用归零', () => {
    const events = [summaryEvent(10, SUMMARY_ONE)]
    const panel = buildContextPanel({ usage: SAMPLE_USAGE, events, surfaceNodes: [1], tokenMeter: charTokenMeter })
    assert.equal(panel.compaction.count, 1)
    assert.equal(panel.compaction.latest.seq, 10)
    assert.deepEqual(panel.compaction.currentSummary, { available: false, seq: null, tokens: 0, hardRulesTokens: 0 })
  })
})

describe('#14 Context 面板 — Host tidyCall contextPanelGet', () => {
  async function setup(t, options = {}) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-context-panel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    let hidden = []
    const usageProjection = {
      values: {
        contextPressure: { pressureTokens: SAMPLE_USAGE.pressureTokens, contextWindow: SAMPLE_USAGE.contextWindow },
        contextBreakdown: { ...SAMPLE_USAGE.contextBreakdown },
      },
    }
    const app = await mountPlugin({
      config: { dataDir, compactThresholdTokens: 130000, compactThresholdPercent: 0, ...options.config },
      projections: false,
      services: {
        sessionProjections: {
          getProjections(session, keys) {
            if (Array.isArray(keys) && keys.includes('kt-rewind')) return { values: { 'kt-rewind': { version: 1, hidden } } }
            return usageProjection
          },
        },
        tokenMeter: {
          contextPressure: () => ({ pressureTokens: SAMPLE_USAGE.pressureTokens, contextWindow: SAMPLE_USAGE.contextWindow }),
          estimateMessage: charTokenMeter.estimateMessage,
        },
      },
    })
    t.after(() => app.dispose())
    const remote = app.root.get('ktRewind')
    return {
      app,
      remote,
      session: app.session,
      setHidden(next) { hidden = next },
    }
  }

  async function panelOf(remote) {
    const out = await remote.tidyCall(JSON.stringify({ op: 'contextPanelGet' }))
    assert.equal(out.ok, true, out.error)
    return JSON.parse(out.json)
  }

  it('面板数字与 contextUsageGet/compactSettingsGet 同源；无历史时为 0 且阈值/截断标记一致', async (t) => {
    const { remote } = await setup(t)
    const usageOut = await remote.tidyCall(JSON.stringify({ op: 'contextUsageGet' }))
    assert.equal(usageOut.ok, true, usageOut.error)
    const usage = JSON.parse(usageOut.json)
    const settingsOut = await remote.tidyCall(JSON.stringify({ op: 'compactSettingsGet' }))
    assert.equal(settingsOut.ok, true, settingsOut.error)
    const settings = JSON.parse(settingsOut.json)
    const panel = await panelOf(remote)

    assert.deepEqual(panel.usage, usage, '面板 usage 与 contextUsageGet 完全一致')
    assert.deepEqual(panel.breakdown, usage.contextBreakdown, '分类占用与 usage.contextBreakdown 一致')
    assert.equal(panel.breakdownAvailable, true)
    assert.equal(settings.usage.pressureTokens, usage.pressureTokens)
    assert.equal(settings.usage.contextBreakdown.systemTokens, panel.breakdown.systemTokens)
    assert.equal(panel.threshold.mode, settings.usage.thresholdMode)
    assert.equal(panel.threshold.percent, settings.usage.thresholdPercent)
    assert.equal(panel.threshold.tokens, settings.usage.thresholdTokens)
    assert.equal(panel.threshold.effectiveThresholdTokens, usage.effectiveThresholdTokens)
    assert.equal(panel.threshold.effectiveThresholdTokens, settings.usage.effectiveThresholdTokens)
    assert.equal(panel.threshold.headroomTokens, usage.headroomTokens)
    assert.equal(panel.threshold.thresholdTruncated, true)
    assert.equal(panel.threshold.thresholdTruncated, usage.thresholdTruncated)
    assert.equal(panel.threshold.effectiveThresholdTokens, 128000 - 16384)
    assert.equal(panel.threshold.effectivePercent, 87.2)
    assert.equal(usage.contextWindow, 128000)
    assert.deepEqual(panel.compaction, {
      count: 0,
      hasHistory: false,
      latest: null,
      currentSummary: { available: false, seq: null, tokens: 0, hardRulesTokens: 0 },
    })
  })

  it('真实会话追加压缩标记后：账本 +1、最近账目可读、摘要占用更新；再压一次数值更新', async (t) => {
    const { remote, session } = await setup(t)
    const first = appendUserMessage(session, '第一轮问题')
    const firstSummary = appendUserMessage(session, SUMMARY_ONE, {
      sourceKind: 'plugin:kt-rewind-compact',
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq },
      sourceEventSeqs: [first.seq],
    })
    const firstStats = { stepsSummarized: 3, tokensBefore: 90000, tokensAfter: 30000, summaryTokens: 4000, durationMs: 900, mode: 'manual' }
    appendPluginRecord(session, COMPACT_STATS_LOG_TYPE, { markerSeq: firstSummary.seq, startSeq: first.seq, endSeq: first.seq, stats: firstStats })
    await settle()

    let panel = await panelOf(remote)
    assert.equal(panel.compaction.count, 1)
    assert.equal(panel.compaction.hasHistory, true)
    assert.equal(panel.compaction.latest.seq, firstSummary.seq)
    assert.deepEqual(panel.compaction.latest.stats, firstStats)
    assert.equal(panel.compaction.currentSummary.available, true)
    assert.equal(panel.compaction.currentSummary.seq, firstSummary.seq)
    assert.equal(panel.compaction.currentSummary.tokens, SUMMARY_ONE.length)
    assert.ok(panel.compaction.currentSummary.hardRulesTokens > 0 && panel.compaction.currentSummary.hardRulesTokens < SUMMARY_ONE.length)

    const nextUser = appendUserMessage(session, '第二轮问题')
    const secondSummary = appendUserMessage(session, SUMMARY_TWO, {
      sourceKind: 'plugin:kt-rewind-compact',
      surfaceOp: { op: 'replace', startSeq: nextUser.seq, endSeq: nextUser.seq },
      sourceEventSeqs: [nextUser.seq],
    })
    const secondStats = { stepsSummarized: 2, tokensBefore: 42000, tokensAfter: 18000, summaryTokens: 2100, durationMs: 300, mode: 'auto' }
    appendPluginRecord(session, COMPACT_STATS_LOG_TYPE, { markerSeq: secondSummary.seq, startSeq: nextUser.seq, endSeq: nextUser.seq, stats: secondStats })
    await settle()

    panel = await panelOf(remote)
    assert.equal(panel.compaction.count, 2, '第二次压缩后累计次数 +1')
    assert.equal(panel.compaction.latest.seq, secondSummary.seq)
    assert.deepEqual(panel.compaction.latest.stats, secondStats)
    assert.equal(panel.compaction.currentSummary.seq, secondSummary.seq)
    assert.equal(panel.compaction.currentSummary.tokens, SUMMARY_TWO.length, '摘要占用换成第二次摘要文档')
    assert.equal(panel.compaction.currentSummary.hardRulesTokens, 0)
    assert.notEqual(panel.compaction.currentSummary.tokens, SUMMARY_ONE.length)
  })

  it('旧日志（标记无 stats、无伴生记录）与 projection hidden.stats 回退均可读', async (t) => {
    const { remote, session, setHidden } = await setup(t)
    const first = appendUserMessage(session, '旧会话消息')
    const marker = appendUserMessage(session, SUMMARY_ONE, {
      sourceKind: 'plugin:kt-rewind-compact',
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq },
      sourceEventSeqs: [first.seq],
    })
    await settle()
    let panel = await panelOf(remote)
    assert.equal(panel.compaction.count, 1)
    assert.deepEqual(panel.compaction.latest, { seq: marker.seq, stats: null })
    assert.equal(panel.compaction.currentSummary.tokens, SUMMARY_ONE.length)

    const projectionStats = { stepsSummarized: 5, tokensBefore: 91000, tokensAfter: 28000, summaryTokens: 3900, durationMs: 800, mode: 'manual' }
    setHidden([{ startSeq: first.seq, endSeq: first.seq, markerSeq: marker.seq, stats: projectionStats }])
    panel = await panelOf(remote)
    assert.deepEqual(panel.compaction.latest.stats, projectionStats, '#11 合入后 projection hidden.stats 直接可读')
  })

  it('损坏的伴生 stats 被忽略并保持旧日志容错', async (t) => {
    const { remote, session, setHidden } = await setup(t)
    const first = appendUserMessage(session, '问题')
    const marker = appendUserMessage(session, SUMMARY_TWO, {
      sourceKind: 'plugin:kt-rewind-compact',
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq },
      sourceEventSeqs: [first.seq],
    })
    appendPluginRecord(session, COMPACT_STATS_LOG_TYPE, { markerSeq: marker.seq, stats: { stepsSummarized: 'x', tokensBefore: -1, durationMs: null, mode: '' } })
    await settle()
    setHidden([])
    const panel = await panelOf(remote)
    assert.equal(panel.compaction.count, 1)
    assert.deepEqual(panel.compaction.latest, { seq: marker.seq, stats: null })
    assert.equal(panel.compaction.currentSummary.tokens, SUMMARY_TWO.length)
  })

  it('显式 sessionId 与活跃会话选择沿用 contextUsageGet；未知 id 不报错', async (t) => {
    const { remote, app } = await setup(t)
    const other = (await app.makeSession()).session
    appendUserMessage(other, '别的会话')
    await settle()
    const usage = JSON.parse((await remote.tidyCall(JSON.stringify({ op: 'contextUsageGet' }))).json)
    const panel = await panelOf(remote)
    assert.deepEqual(panel.usage, usage)
    const explicit = await remote.tidyCall(JSON.stringify({ op: 'contextPanelGet', sessionId: app.session.id }))
    assert.equal(explicit.ok, true, explicit.error)
    assert.equal(JSON.parse(explicit.json).sessionId, app.session.id)
  })
})
