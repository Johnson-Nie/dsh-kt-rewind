// test/tool-shrink.test.mjs — issue #44：旧工具结果优先收缩（统一瘦身函数：两遍扫描/只动最旧/原文不污染/豁免）。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  CLEARED_PLACEHOLDER_PREFIX,
  TOOL_RESULT_SHRINK_HEAD_BYTES,
  TOOL_RESULT_SHRINK_MAX_BYTES,
  TOOL_RESULT_SHRINK_TAIL_BYTES,
  shrinkOldToolResults,
  truncateToolResultText,
} from '../lib/tool-prune.mjs'
import { utf8Bytes } from '../lib/trajectory.mjs'

function userEvent(seq, text) {
  return { seq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }], message: { role: 'user', content: [{ type: 'text', text }] } } }
}
function assistantCall(seq, callId, name, args = '{}') {
  return { seq, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name, arguments: args }] } } }
}
function assistantText(seq, text) {
  return { seq, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }
}
function toolResult(seq, callId, text) {
  return { seq, type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] } } }
}
function contentText(event) {
  const content = event?.data?.message?.content
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.filter(b => b?.type === 'text').map(b => b.text).join('') : ''
}
function makeEvents() {
  const bigA = `HEAD-A-${'a'.repeat(6000)}-TAIL-A`
  const bigB = `HEAD-B-${'b'.repeat(6000)}-TAIL-B`
  const bigC = `HEAD-C-${'c'.repeat(6000)}-TAIL-C`
  return [
    userEvent(1, '开始'),
    assistantCall(2, 'c1', 'bash'),
    toolResult(3, 'c1', bigA),
    assistantCall(4, 'c2', 'read'),
    toolResult(5, 'c2', bigB),
    assistantCall(6, 'c3', 'bash'),
    toolResult(7, 'c3', bigC),
    assistantText(8, '完成'),
  ]
}

describe('#44 旧工具结果优先收缩（统一瘦身函数）', () => {
  it('截短保留 2048B 头 3/4 与尾 1/4，省略处就地写明范围/取回/禁止推断', () => {
    const text = `HEAD-${'x'.repeat(6000)}-TAIL`
    const out = truncateToolResultText(text, 9)
    assert.ok(out.startsWith('HEAD-'))
    assert.ok(out.endsWith('-TAIL'))
    const marker = out.split('\n').find(line => line.includes('旧工具结果已截短'))
    assert.ok(marker)
    assert.ok(marker.includes('省略'))
    assert.ok(marker.includes('头 3/4=1536 字节'))
    assert.ok(marker.includes('尾 1/4=512 字节'))
    assert.ok(marker.includes('仅在此摘要请求中'))
    assert.ok(marker.includes('原输出完整'))
    assert.ok(marker.includes('kt_recall'))
    assert.ok(marker.includes('〔seq:9〕'))
    assert.ok(marker.includes('禁止对被省略内容计数/汇总/推断'))
    const head = out.slice(0, out.indexOf('\n…'))
    const tail = out.slice(out.lastIndexOf('…\n') + 2)
    assert.equal(utf8Bytes(head), TOOL_RESULT_SHRINK_HEAD_BYTES)
    assert.equal(utf8Bytes(tail), TOOL_RESULT_SHRINK_TAIL_BYTES)
    assert.equal(TOOL_RESULT_SHRINK_MAX_BYTES, 2048)
    assert.equal(truncateToolResultText('short', 9), null)
  })

  it('只动最旧工具结果：预算够时截短最旧一条即停，较新工具结果与非工具消息原样，原文事件不被污染', () => {
    const events = makeEvents()
    const originals = events.map(e => contentText(e))
    const before = shrinkOldToolResults({ events, targetTokens: 0, keepRecent: 1, keepTokens: 0, planOnly: true }).tokensBefore
    const target = before - 50
    const result = shrinkOldToolResults({ events, targetTokens: target, keepRecent: 1, keepTokens: 0, planOnly: true })
    assert.equal(result.shrunk, 1)
    assert.equal(result.cleared, 0)
    assert.deepEqual(result.shrunkSeqs, [3])
    assert.ok(result.tokensAfter <= target)
    // 只动最旧一条；较新的 5/7 保持原文
    assert.equal(contentText(result.events.find(e => e.seq === 5)), originals[4])
    assert.equal(contentText(result.events.find(e => e.seq === 7)), originals[6])
    assert.ok(contentText(result.events.find(e => e.seq === 3)).includes('旧工具结果已截短'))
    // 非工具消息原样（同一引用、内容不变）
    for (const seq of [1, 2, 4, 6, 8]) assert.equal(result.events.find(e => e.seq === seq), events.find(e => e.seq === seq))
    // 原文事件未被污染
    assert.equal(contentText(events.find(e => e.seq === 3)), originals[2])
    assert.ok(originals[2].startsWith('HEAD-A-') && originals[2].endsWith('-TAIL-A'))
  })

  it('两遍扫描：第一遍截短后仍超预算，第二遍从最旧开始换占位符', () => {
    const events = makeEvents()
    const before = shrinkOldToolResults({ events, targetTokens: 0, keepRecent: 1, keepTokens: 0, planOnly: true }).tokensBefore
    const result = shrinkOldToolResults({ events, targetTokens: before - 4000, keepRecent: 1, keepTokens: 0, planOnly: true })
    assert.ok(result.shrunk >= 1)
    assert.ok(result.cleared >= 1)
    const seq3 = contentText(result.events.find(e => e.seq === 3))
    assert.ok(seq3.startsWith(CLEARED_PLACEHOLDER_PREFIX))
    assert.ok(seq3.includes('省略'))
    assert.ok(seq3.includes('kt_recall'))
    // 较新的工具结果只经历第一遍截短，尚未占位
    assert.ok(contentText(result.events.find(e => e.seq === 7)).includes('旧工具结果已截短'))
    assert.ok(result.tokensAfter <= before - 4000)
    assert.deepEqual(result.clearedSeqs, [3])
    assert.equal(contentText(events.find(e => e.seq === 3)).includes('HEAD-A-'), true, '原文不被污染')
  })

  it('豁免工具（协作/派单/skill）保持原样，不截短也不占位', () => {
    const big = 'S'.repeat(6000)
    const events = [userEvent(1, 'x'), assistantCall(2, 'c1', 'bash'), toolResult(3, 'c1', 'B'.repeat(6000)), assistantCall(4, 'c2', 'send_message'), toolResult(5, 'c2', big), assistantText(6, 'end')]
    const result = shrinkOldToolResults({ events, targetTokens: 0, keepRecent: 1, keepTokens: 0, planOnly: true })
    assert.equal(contentText(result.events.find(e => e.seq === 5)), big)
    assert.equal(result.shrunkSeqs.includes(5), false)
    assert.equal(result.clearedSeqs.includes(5), false)
  })

  it('session 模式按 surface 顺序落盘 replace，原文事件不变', () => {
    const events = makeEvents()
    const bySeq = new Map(events.map(e => [e.seq, e]))
    const appended = []
    const session = {
      id: 's-shrink',
      surface: { nodes: events.map(e => e.seq) },
      eventAt: seq => bySeq.get(seq),
      deriveEventMessage: e => e.data.message,
      snapshotEvents: () => [...bySeq.values()],
      append(type, data, meta) { appended.push({ type, data, meta }); return { seq: 100 + appended.length, type, data } },
    }
    const original = contentText(bySeq.get(3))
    const result = shrinkOldToolResults({ session, targetTokens: 0, keepRecent: 1, keepTokens: 0 })
    assert.ok(result.changed >= 1)
    assert.ok(appended.some(e => e.type === 'compaction/prune' && e.data.shadowedSeqs.includes(3)))
    const replaced = appended.filter(e => e.type === 'tool/result')
    assert.ok(replaced.length >= 1)
    assert.ok(replaced[0].meta.surfaceOp.op === 'replace')
    assert.equal(contentText(bySeq.get(3)), original, '原事件不被就地修改')
  })
})

describe('#41 live 会话替换文案与摘要视图分离', () => {
  function makeLiveSession(events) {
    const appended = []
    const bySeq = new Map(events.map(e => [e.seq, e]))
    return {
      appended,
      session: {
        id: 's-live',
        surface: { nodes: events.map(e => e.seq) },
        eventAt: seq => bySeq.get(seq),
        snapshotEvents: () => [...events],
        append(type, data, opts) { appended.push({ type, data, opts }) },
      },
    }
  }
  it('live shrink 两遍（截短与占位）均不写“仅在此摘要请求中”，如实说明会话日志与 kt_recall 按 seq 回读', () => {
    const events1 = makeEvents()
    const live1 = makeLiveSession(events1)
    const truncated = shrinkOldToolResults({ session: live1.session, requiredSavings: 50, keepRecent: 1, keepTokens: 0 })
    assert.ok(truncated.shrunk >= 1)
    assert.equal(truncated.cleared, 0)
    const truncatedText = live1.appended.filter(a => a.type === 'tool/result').map(a => a.data.message.content.filter(b => b?.type === 'text').map(b => b.text).join('')).join('\n')
    assert.match(truncatedText, /旧工具结果已截短/u)
    assert.equal(truncatedText.includes('仅在此摘要请求中'), false, 'live 截短文案不得声称仅本次摘要')
    assert.match(truncatedText, /原输出完整保存在会话日志/u)
    assert.match(truncatedText, /kt_recall 按 seq/u)
    assert.match(truncatedText, /禁止对被省略内容计数\/汇总\/推断/u)

    const events2 = makeEvents()
    const live2 = makeLiveSession(events2)
    const before = shrinkOldToolResults({ events: events2, keepRecent: 1, keepTokens: 0, planOnly: true }).tokensBefore
    const cleared = shrinkOldToolResults({ session: live2.session, requiredSavings: before, keepRecent: 1, keepTokens: 0 })
    assert.ok(cleared.cleared >= 1)
    const clearedText = live2.appended.filter(a => a.type === 'tool/result').map(a => a.data.message.content.filter(b => b?.type === 'text').map(b => b.text).join('')).join('\n')
    assert.ok(clearedText.startsWith(CLEARED_PLACEHOLDER_PREFIX))
    assert.equal(clearedText.includes('仅在此摘要请求中'), false, 'live 占位文案不得声称仅本次摘要')
    assert.match(clearedText, /原输出完整保存在会话日志/u)
    assert.match(clearedText, /kt_recall 按 seq/u)
    assert.match(clearedText, /禁止对被省略内容计数\/汇总\/推断/u)

    // 摘要视图（planOnly 副本）仍保留“仅在此摘要请求中”
    const view = shrinkOldToolResults({ events: events1, requiredSavings: before, keepRecent: 1, keepTokens: 0, planOnly: true })
    const viewText = contentText(view.events.find(e => e.seq === 3))
    assert.ok(viewText.includes('仅在此摘要请求中'))
  })
})
