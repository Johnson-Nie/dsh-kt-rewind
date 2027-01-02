// test/compaction-team-hint-strip.test.mjs — issue #47 剩余接线：压缩/摘要素材剥旧 team_hint（不改变原始事件）。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { serializeEventsForSummary } from '../lib/compaction.mjs'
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

const ANGLE_HINT = '<team-hint>\n可派发(1): task-9\n</team-hint>'
const BRACKET_HINT = '[team_hint]\n可派发(1): task-8\n[/team_hint]'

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
    id: 's-team-hint',
    requestHeader: () => ({ config: { provider: '', model: '', maxTokens: 0 } }),
    surface: { nodes: events.map(e => e.seq) },
    eventAt: seq => bySeq.get(seq),
    deriveEventMessage: e => e.data?.message,
    snapshotEvents: () => [...events],
  }
}

describe('#47 压缩/摘要素材剥旧 team_hint', () => {
  it('serializeEventsForSummary 剥掉工具结果里的 <team-hint> 与 [team_hint] 历史格式，保留普通内容，原文事件不变', () => {
    const events = [
      user(1, '开始'),
      assistant(2, '', [{ id: 'c1', name: 'send_message', arguments: '{}' }]),
      toolResult(3, `已通知成员 A\n${ANGLE_HINT}`, 'c1'),
      assistant(4, '', [{ id: 'c2', name: 'team_task_update', arguments: '{}' }]),
      toolResult(5, `task-8 已更新\n${BRACKET_HINT}\n后续行`, 'c2'),
      assistant(6, '', [{ id: 'c3', name: 'bash', arguments: '{}' }]),
      toolResult(7, '普通输出 <team-hint> 没有闭合标签不剥，按原文保留', 'c3'),
    ]
    const originals = events.map(e => JSON.stringify(e))
    const transcript = serializeEventsForSummary(events, [1, 2, 3, 4, 5, 6, 7])
    assert.ok(transcript.includes('已通知成员 A'), '非 hint 回执正文保留')
    assert.ok(!transcript.includes('可派发(1): task-9'), 'team-hint 内容不进入摘要素材')
    assert.ok(transcript.includes('task-8 已更新'), '历史格式回执正文保留')
    assert.ok(!transcript.includes('[team_hint]'), '[team_hint] 历史格式不进入摘要素材')
    assert.ok(!transcript.includes('可派发(1): task-8'), '历史格式 team_hint 内容不进入摘要素材')
    assert.ok(transcript.includes('后续行'), 'hint 之后的普通内容保留')
    assert.ok(transcript.includes('普通输出 <team-hint> 没有闭合标签不剥，按原文保留'), '非 hint 文本原样保留')
    assert.deepEqual(events.map(e => JSON.stringify(e)), originals, '原始事件不被修改')
  })

  it('buildCompactDocument 产物不残留 team_hint（进度摘要与保留附录两条来源都剥）', async () => {
    const events = [
      user(1, '必须保留：团队协作规则 A\n' + ANGLE_HINT),
      assistant(2, '已收到'),
    ]
    const session = makeSession(events)
    const host = hostWith()
    const doc = await host.buildCompactDocument({
      session,
      progressMarkdown: `## Task Overview\n团队协作 <team-hint>\n可派发(1): task-9\n</team-hint>\n保留正文\n\n## Progress\n- 进度 [team_hint]\n可派发(1): task-8\n[/team_hint]\n继续`,
    })
    assert.ok(doc.includes('团队协作'), '普通正文保留')
    assert.ok(doc.includes('保留正文'), 'hint 之后的普通内容保留')
    assert.ok(doc.includes('团队协作规则 A'), '必须保留内容保留')
    assert.ok(!doc.includes('<team-hint>'), '产物不含 <team-hint>')
    assert.ok(!doc.includes('[team_hint]'), '产物不含 [team_hint]')
    assert.ok(!doc.includes('task-9'), '产物不含旧 hint 清单内容')
    assert.ok(!doc.includes('task-8'), '产物不含旧 hint 历史清单内容')
    assert.equal(events[0].data.content[0].text.includes('<team-hint>'), true, '原始事件不被修改')
  })

  it('无 team_hint 的普通内容在 buildCompactDocument 中原样保留', async () => {
    const events = [user(1, '普通用户消息'), assistant(2, '普通最终回复')]
    const session = makeSession(events)
    const host = hostWith()
    const doc = await host.buildCompactDocument({ session, progressMarkdown: '## Task Overview\n做 X' })
    assert.ok(doc.includes('做 X'))
    assert.ok(!doc.includes('<team-hint>'))
    assert.ok(!doc.includes('[team_hint]'))
  })
})
