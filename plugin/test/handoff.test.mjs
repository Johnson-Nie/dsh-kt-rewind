// test/handoff.test.mjs — lib/handoff.mjs 纯函数。

import { describe, it, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  currentSurfaceSeqs,
  HANDOFF_DEFAULT_MAX_BYTES,
  buildFallbackHandoff,
  buildHandoffBasePrompt,
  buildHandoffSourceMaterial,
  buildHandoffSummaryPrompt,
  checkHandoffSourceHeader,
  clampUtf8Bytes,
  composeHandoffFirstMessage,
  composeHandoffTitle,
  normalizeRequestedTitle,
  redactSecrets,
  transcriptFromEvents,
} from '../lib/handoff.mjs'
import { SUMMARY_SECTION_HEADINGS } from '../lib/compaction.mjs'
import { projectTrajectory, renderFallbackExcerpt } from '../lib/trajectory.mjs'

const user = (text, seq = 1, source = 'user', surfaceOp = 'append') => ({
  type: 'user/message', seq, time: 1000 + seq,
  data: { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: source } },
  surfaceOp,
})
const assistant = (text, seq = 2, extra = []) => ({
  type: 'assistant/message', seq, time: 1000 + seq,
  data: { turn: 1, step: 1, message: { id: 'a' + seq, role: 'assistant', content: [{ type: 'text', text }, ...extra], source: { kind: 'model' } }, stream: [] },
  surfaceOp: 'append',
})

describe('transcriptFromEvents', () => {
  it('只取真实用户消息、助手文本与工具活动，跳过注入/标记/忽略记录；不产生空壳助手行', () => {
    const events = [
      { type: 'turn/start', seq: 0, data: {} },
      user('你是运行时注入', 1, 'runtime-context'),
      user('用户第一条', 2),
      assistant('助手第一条', 3, [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{}' }]),
      { type: 'tool/result', seq: 4, data: { message: { role: 'tool', content: [{ type: 'text', text: '工具输出' }] } } },
      { type: 'user/message', seq: 5, data: { id: 'm5', role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' } }, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } },
      { type: 'plugin:kt-rewind/handoff', seq: 6, ignorable: true, data: { to: 'session-new' } },
      user('用户第二条', 7),
      assistant('', 8, [{ type: 'tool-call', id: 'call-2', name: 'read' }]),
    ]
    const transcript = transcriptFromEvents(events)
    assert.match(transcript, /用户：用户第一条/u)
    assert.match(transcript, /〔seq:2〕 用户：用户第一条/u)
    assert.match(transcript, /〔seq:3〕 助手：助手第一条\n\n〔seq:3〕 \[Tool call\] bash/u)
    assert.match(transcript, /〔seq:4〕 \[Tool result\] <untrusted_tool_result>\n工具输出\n<\/untrusted_tool_result>/u)
    assert.match(transcript, /用户：用户第二条/u)
    assert.equal(transcript.includes('运行时注入'), false)
    assert.equal(transcript.includes('已回退'), false)
    assert.equal(transcript.includes('用户：') && transcript.includes('session-new'), false)
    assert.equal(/助手：（调用工具/u.test(transcript), false)
    const traj = projectTrajectory(events)
    assert.equal(traj.stats.droppedShellTurns, 1, 'seq 8 为纯 tool-call 空壳轮次')
  })

  it('可证伪判据：尾部 N 个纯 tool-call 块不再线性产生「助手：（调用工具 …）」空壳行', () => {
    for (const n of [1, 5, 20]) {
      const events = [
        user('用户原始诉求', 1),
        assistant('助手已定位错误', 2, [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"run"}' }]),
        { type: 'tool/result', seq: 3, data: { message: { role: 'tool', content: [{ type: 'text', text: 'Error: failed; fixed' }] } } },
        ...Array.from({ length: n }, (_, i) => assistant('', 10 + i, [{ type: 'tool-call', id: `c${i}`, name: 'bash', arguments: '{}' }])),
      ]
      const transcript = transcriptFromEvents(events)
      const traj = projectTrajectory(events)
      const excerpt = renderFallbackExcerpt(traj, 6000)
      assert.equal((transcript.match(/（调用工具/gu) ?? []).length, 0, `N=${n} transcript 空壳行归零`)
      assert.equal((excerpt.match(/（调用工具/gu) ?? []).length, 0, `N=${n} 降级节选空壳行归零`)
      assert.equal(traj.stats.droppedShellTurns, n, `N=${n} 空壳轮次统计`)
      assert.ok(excerpt.includes('用户原始诉求') && excerpt.includes('助手已定位错误'), '有效正文保留')
      assert.ok(excerpt.includes('〔seq:3〕') && excerpt.includes('Error: failed'), '关键结果与指针保留')
    }
  })

  it('空会话返回空串；预算按 Entry 整条取舍并标注省略，不硬切消息', () => {
    assert.equal(transcriptFromEvents([]), '')
    assert.equal(transcriptFromEvents([user('', 1)]), '')
    const events = [user('A'.repeat(50), 1), user('B'.repeat(50), 2)]
    // 最新一条整条装不下 → 只留省略标记（禁止对最终字符串做尾部硬切）
    const tiny = transcriptFromEvents(events, { maxChars: 40 })
    assert.match(tiny, /^（更早的对话已省略/u)
    assert.equal(tiny.includes('BBBB'), false)
    // 最新一条能完整装下 → 整条保留 + 省略标记
    const trimmed = transcriptFromEvents(events, { maxChars: 120 })
    assert.match(trimmed, /^（更早的对话已省略/u)
    assert.equal(trimmed.includes('B'.repeat(50)), true)
    assert.equal(trimmed.includes('A'.repeat(50)), false)
  })

  it('A′ 统一出口：交接素材与提示词字段清洗隐形/双向控制符并脱敏密钥', () => {
    const events = [
      { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '目标\u200b\u202e password=supersecret' }] } },
      { type: 'user/message', seq: 2, surfaceOp: 'append', data: { role: 'user', source: { kind: 'plugin:kt-rewind-compact' }, content: [{ type: 'text', text: '摘要\u202e sk-abcdefghijklmnopqrstuv' }] } },
    ]
    const material = buildHandoffSourceMaterial(events, { surfaceSeqs: [1, 2], firstMessageChars: 200 })
    assert.equal(material.firstUserText.includes('\u200b'), false)
    assert.equal(material.firstUserText.includes('\u202e'), false)
    assert.equal(material.firstUserText.includes('supersecret'), false)
    assert.equal(material.priorSummaries.includes('\u202e'), false)
    assert.equal(material.priorSummaries.includes('sk-abcdefghijklmnopqrstuv'), false)
    const { user: prompt } = buildHandoffBasePrompt({
      title: '标题\u202e', transcript: '〔seq:1〕 用户：hi', focus: '重点\u200b',
      firstUserText: '目标\u202e password=supersecret',
      priorSummaries: '摘要 sk-abcdefghijklmnopqrstuv',
      precompactSummary: '进度\u200b password=supersecret',
    })
    assert.equal(prompt.includes('\u202e'), false)
    assert.equal(prompt.includes('\u200b'), false)
    assert.equal(prompt.includes('supersecret'), false)
    assert.equal(prompt.includes('sk-abcdefghijklmnopqrstuv'), false)
  })
})

describe('redactSecrets / clampUtf8Bytes', () => {
  it('脱敏常见密钥、Bearer、口令与私钥块', () => {
    const src = 'key sk-abcdefghijklmnop1234 password=hunter2 Authorization: Bearer abcdefghijklmnop API_KEY=12345678-----BEGIN RSA PRIVATE KEY-----\nsecret-----END RSA PRIVATE KEY-----'
    const out = redactSecrets(src)
    assert.equal(out.includes('sk-abcdefghijklmnop1234'), false)
    assert.equal(out.includes('hunter2'), false)
    assert.equal(out.includes('abcdefghijklmnop'), false)
    assert.equal(out.includes('12345678'), false)
    assert.equal(out.includes('secret'), false)
    assert.match(out, /\[已脱敏/u)
    const personal = redactSecrets('联系 alice@example.com 或手机 13812345678')
    assert.equal(personal.includes('alice@example.com'), false)
    assert.equal(personal.includes('13812345678'), false)
    assert.match(personal, /\[已脱敏：邮箱\]/u)
    assert.match(personal, /\[已脱敏：手机号\]/u)
  })

  it('clampUtf8Bytes 不超过字节上限、保持多字节字符完整并带截断标记', () => {
    const src = '你好世界'.repeat(50)
    const clamped = clampUtf8Bytes(src, 300)
    assert.equal(clamped.truncated, true)
    assert.equal(new TextEncoder().encode(clamped.text).length <= 300, true)
    assert.match(clamped.text, /已截断/u)
    assert.equal(clamped.text.includes('\uFFFD'), false)
    const short = clampUtf8Bytes('短文本', 60)
    assert.deepEqual(short, { text: '短文本', truncated: false })
  })

  it('截断提示可追溯：写明上限字节数与来源会话 ID', () => {
    const clamped = clampUtf8Bytes('你好世界'.repeat(4000), 4096, { sourceSessionId: 'session-trace-42' })
    assert.equal(clamped.truncated, true)
    assert.equal(new TextEncoder().encode(clamped.text).length <= 4096, true)
    assert.match(clamped.text, /交接正文超过 4096 字节上限，已截断/u)
    assert.match(clamped.text, /原文见来源会话 session-trace-42）/u)
    assert.match(clamped.text, /来源会话 session-trace-42）$/u, '提示落在文本末尾')
    assert.equal(clamped.text.includes('\uFFFD'), false)
  })

  it('没有来源会话 ID 时提示退化为不含 ID 的版本', () => {
    const clamped = clampUtf8Bytes('字'.repeat(2000), 512)
    assert.equal(clamped.truncated, true)
    assert.equal(new TextEncoder().encode(clamped.text).length <= 512, true)
    assert.match(clamped.text, /交接正文超过 512 字节上限，已截断）/u)
    assert.equal(clamped.text.includes('来源会话'), false)
  })

  it('未超限时不加任何截断提示', () => {
    assert.deepEqual(
      clampUtf8Bytes('正常长度', 4096, { sourceSessionId: 'session-trace-42' }),
      { text: '正常长度', truncated: false },
    )
  })

  it('上限小于提示文案字节时不加提示（保持原有边界行为）', () => {
    const clamped = clampUtf8Bytes('字'.repeat(100), 10, { sourceSessionId: 'session-trace-42' })
    assert.equal(clamped.truncated, true)
    assert.equal(new TextEncoder().encode(clamped.text).length <= 10, true)
    assert.equal(clamped.text.includes('截断'), false)
    assert.equal(clamped.text.includes('来源会话'), false)
  })
})

describe('prompt / fallback / first message / title', () => {
  it('摘要提示词走唯一 7 段骨架，含原标题、重点与带 〔seq:N〕 的对话记录', () => {
    const { system, user: prompt } = buildHandoffSummaryPrompt({ title: '原标题', transcript: '〔seq:2〕 用户：hi', focus: '继续写测试' })
    for (const heading of SUMMARY_SECTION_HEADINGS) {
      assert.ok(system.includes(heading), heading)
    }
    assert.equal(system.includes('## 已决事项'), false)
    assert.equal(system.includes('## 建议技能'), false)
    assert.match(prompt, /原标题：原标题/u)
    assert.match(prompt, /下一段对话的重点：继续写测试/u)
    assert.match(prompt, /对话记录（每条带 〔seq:N〕 来源会话原始事件序号，仅作追溯标识）：\n〔seq:2〕 用户：hi/u)
  })

  it('降级节选来自 A′ 结构化轨迹，纯字符串尾切过渡路径已移除', () => {
    assert.throws(
      () => buildFallbackHandoff({ title: 'T', transcript: 'X'.repeat(100) + 'END', focus: 'F', maxChars: 20 }),
      /trajectory/u,
      '不再接受纯 transcript 字符串尾切路径',
    )
    const events = [
      user('用户第一条', 1),
      assistant('助手正文结论', 2),
      ...Array.from({ length: 5 }, (_, i) => assistant('', 10 + i, [{ type: 'tool-call', id: `c${i}`, name: 'bash', arguments: '{}' }])),
    ]
    const fallback = buildFallbackHandoff({ title: 'T', trajectory: projectTrajectory(events), focus: 'F', maxChars: 6000 })
    assert.match(fallback, /自动摘要不可用/u)
    assert.match(fallback, /原标题：T/u)
    assert.match(fallback, /下一段对话的重点：F/u)
    assert.match(fallback, /〔seq:1〕 用户：用户第一条/u)
    assert.match(fallback, /〔seq:2〕 助手：助手正文结论/u)
    assert.equal((fallback.match(/（调用工具/gu) ?? []).length, 0)
  })

  it('首条消息：交接 + 下一步任务；仅 task 也可；保留全文不按字节截断；脱敏', () => {
    const full = composeHandoffFirstMessage({ handoff: '## 目标\n完成功能', task: '继续跑测试', maxBytes: 4096 })
    assert.equal(full.truncated, false)
    assert.equal(full.text, '## 交接\n\n## 目标\n完成功能\n\n## 下一步任务\n\n继续跑测试')
    const taskOnly = composeHandoffFirstMessage({ task: '只给任务' })
    assert.equal(taskOnly.text, '## 下一步任务\n\n只给任务')
    const withSource = composeHandoffFirstMessage({ handoff: '## 目标\n完成功能', task: '继续跑测试', sourceSessionId: 'session-abc', maxBytes: 4096 })
    assert.equal(withSource.text, '## 交接\n\n来源会话 ID：session-abc\n\n## 目标\n完成功能\n\n## 下一步任务\n\n继续跑测试')
    const taskWithSource = composeHandoffFirstMessage({ task: '只给任务', sourceSessionId: 'session-xyz' })
    assert.equal(taskWithSource.text, '## 交接\n\n来源会话 ID：session-xyz\n\n## 下一步任务\n\n只给任务')
    const longWithSource = composeHandoffFirstMessage({ handoff: '字'.repeat(8000), sourceSessionId: 'session-keep-id', maxBytes: HANDOFF_DEFAULT_MAX_BYTES })
    assert.equal(longWithSource.truncated, false)
    assert.equal(longWithSource.exceededMaxBytes, true)
    assert.match(longWithSource.text, /^## 交接\n\n来源会话 ID：session-keep-id\n\n/u, '来源会话 ID 保留在开头')
    assert.ok(longWithSource.text.includes('字'.repeat(8000)), '正文完整不截断')
    assert.equal(composeHandoffFirstMessage({ handoff: '  ', task: '' }).text, '')
    const secret = composeHandoffFirstMessage({ handoff: '密码 password=supersecret 结束', maxBytes: 4096 })
    assert.equal(secret.text.includes('supersecret'), false)
    const long = composeHandoffFirstMessage({ handoff: '字'.repeat(8000), maxBytes: HANDOFF_DEFAULT_MAX_BYTES })
    assert.equal(long.truncated, false)
    assert.equal(long.exceededMaxBytes, true)
    assert.ok(long.text.includes('字'.repeat(8000)))
  })

  it('标题：交接 · 原标题；原标题空用时间；不截断原标题；工具传入标题规范化', () => {
    const now = Date.UTC(2026, 11, 22, 1, 2)
    assert.equal(composeHandoffTitle('老对话', now), '交接 · 老对话')
    assert.equal(composeHandoffTitle('   ', now), '交接 · 2026-12-22 01:02')
    const longTitle = composeHandoffTitle('x'.repeat(300), now)
    assert.equal(longTitle, `交接 · ${'x'.repeat(300)}`, '标题完整不裁切')
    assert.equal(normalizeRequestedTitle('y'.repeat(300)), 'y'.repeat(300))
    assert.equal(normalizeRequestedTitle('  新标题  '), '新标题')
    assert.equal(normalizeRequestedTitle('   '), undefined)
    assert.equal(normalizeRequestedTitle(42), undefined)
  })

  it('来源限制：子代理/侧边会话拒绝，普通会话允许', () => {
    assert.equal(checkHandoffSourceHeader({}).ok, true)
    assert.equal(checkHandoffSourceHeader({ origin: 'side' }).ok, false)
    assert.equal(checkHandoffSourceHeader({ origin: 'subagent' }).ok, false)
  })
})

test('currentSurfaceSeqs + surfaceSeqs 过滤：被回退/删除隐藏的消息不进入交接摘要', () => {
  const events = [
    { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '被删掉的内容' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '被删掉的回复' }] } } },
    { type: 'user/message', seq: 3, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: '保留的问题' }], source: { kind: 'user' } } },
    { type: 'user/message', seq: 4, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, data: { role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' } } },
  ]
  const surfaceSeqs = currentSurfaceSeqs(events)
  assert.deepEqual(surfaceSeqs, [4, 3])
  const transcript = transcriptFromEvents(events, { surfaceSeqs })
  assert.equal(transcript.includes('保留的问题'), true)
  assert.equal(transcript.includes('被删掉的内容'), false)
  assert.equal(transcript.includes('已回退'), false)
})
