// test/preservation.test.mjs — 引擎级确定性保留（用户点名必须保留、旧规则搬运、工具输出裁剪）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPreservationAppendix,
  collectPreservationFromEvents,
  collectPreservationFromMessages,
  contentText,
  extractProtectedSections,
  hasExplicitKeepMarker,
  trimToolMessagesForSummarization,
  trimToolText, stripAgentPresetSections, stripHandoffPersonaSections } from '../lib/preservation.mjs'

describe('preservation（确定性保留）', () => {
  it('hasExplicitKeepMarker 只识别行首显式「必须保留：/MUST KEEP:」标记（支持中英文冒号、空白与列表符号）', () => {
    for (const text of [
      '必须保留：接口 /api/v1/orders 不能改',
      '必须保留: 数字 42',
      '  - 必须保留：LOCK-7',
      '* 必须保留：LOCK-7',
      '1. 必须保留：LOCK-7',
      'MUST KEEP: token bucket size = 100',
      'MUST-KEEP: /v2/orders',
      '  - MUST KEEP: migration order',
      '第一行\n必须保留：跨行标记',
    ]) assert.equal(hasExplicitKeepMarker(text), true, text)
    for (const text of [
      '这个很重要，别动',
      '一字不能改',
      '这是硬性要求',
      '记住这个路径',
      '帮我看看这个文件',
      '能不能保留：这个功能',
      '必须保留这个吗？',
      '请必须保留：但不在行首',
      '这段话提到了 MUST KEEP: 但不在行首',
    ]) {
      assert.equal(hasExplicitKeepMarker(text), false, text)
    }
  })

  it('trimToolText 不裁切工具输出：原样返回全文（含超长文本）', () => {
    const short = '短输出'.repeat(20)
    assert.equal(trimToolText(short, '〔seq:3〕'), short)
    const long = 'A'.repeat(1200) + 'MIDDLE'.repeat(300) + 'Z'.repeat(400)
    assert.equal(trimToolText(long, '〔seq:9〕'), long)
    assert.equal(trimToolText(long), long)
  })

  it('collectPreservationFromEvents 与 collectPreservationFromMessages 只收集显式标记用户消息，旧 pinned 节仍携带；语义强调、问句、工具/助手不误扫', () => {
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留：验收数字 42' }] } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个很重要，别动：SEMANTIC-ONLY' }] } },
      { seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '能不能保留：这个功能？' }] } },
      { seq: 4, type: 'assistant/message', data: { content: [{ type: 'text', text: 'MUST KEEP: FAKE-ASSISTANT' }] } },
      { seq: 5, type: 'tool/result', data: { content: [{ type: 'text', text: '必须保留：FAKE-TOOL' }] } },
    ]
    const fromEvents = buildPreservationAppendix(collectPreservationFromEvents(events, [1, 2, 3, 4, 5]))
    assert.match(fromEvents, /必须保留：验收数字 42/u)
    assert.equal(fromEvents.includes('SEMANTIC-ONLY'), false)
    assert.equal(fromEvents.includes('能不能保留：这个功能'), false)
    assert.equal(fromEvents.includes('FAKE-ASSISTANT'), false)
    assert.equal(fromEvents.includes('FAKE-TOOL'), false)

    const fromMessages = buildPreservationAppendix(collectPreservationFromMessages([
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'MUST KEEP: LOCK-7' }] },
      { role: 'user', content: [{ type: 'text', text: '以下内容一字不能改：SEMANTIC-ONLY' }] },
      { role: 'assistant', content: [{ type: 'text', text: '必须保留：FAKE-ASSISTANT' }] },
      { role: 'tool', content: [{ type: 'text', text: '必须保留：FAKE-TOOL' }] },
      { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '<compacted-summary>\n## User-Pinned Must-Keep Items (verbatim)\n- MUST KEEP — user-stated: OLD-PIN\n</compacted-summary>' }] },
    ]))
    assert.match(fromMessages, /MUST KEEP: LOCK-7/u)
    assert.match(fromMessages, /OLD-PIN/u)
    assert.equal(fromMessages.includes('SEMANTIC-ONLY'), false)
    assert.equal(fromMessages.includes('FAKE-ASSISTANT'), false)
    assert.equal(fromMessages.includes('FAKE-TOOL'), false)
  })

  it('trimToolMessagesForSummarization 不再裁剪：原样返回消息数组（不做任何内容裁切）', () => {
    const userMessage = { role: 'user', id: 'u1', content: [{ type: 'text', text: '用户很长的消息：' + 'U'.repeat(5000) }] }
    const toolMessage = { role: 'tool', id: 't1', content: [{ type: 'text', text: 'T'.repeat(3000) + 'E'.repeat(400) }, { type: 'image', data: 'img' }] }
    const originalMessages = [userMessage, toolMessage]
    const out = trimToolMessagesForSummarization(originalMessages)
    assert.equal(out, originalMessages)
    assert.equal(out[1], toolMessage)
    assert.equal(out[1].content[0].text.length, 3400)
    const stringTool = { role: 'tool', id: 't2', content: 'S'.repeat(3000) + 'E'.repeat(400) }
    assert.equal(trimToolMessagesForSummarization([stringTool])[0].content.length, 3400)
  })

  it('extractProtectedSections 提取两节受保护内容并忽略占位文本', () => {
    const doc = [
      '# title',
      '## Agent Preset & Working Rules (verbatim)',
      '- Always ask before deploying. Use pnpm.',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- MUST KEEP — user-stated: keep /api/v1/orders unchanged',
      '## Primary Request & Current Intent',
      '- do work',
    ].join('\n')
    const extracted = extractProtectedSections(doc)
    assert.match(extracted.agentRules, /Always ask before deploying\. Use pnpm\./u)
    assert.match(extracted.pinnedItems, /MUST KEEP — user-stated: keep \/api\/v1\/orders unchanged/u)
    assert.equal(JSON.stringify(extractProtectedSections('## Agent Preset & Working Rules (verbatim)\nNone beyond the host system prompt.\n## User-Pinned Must-Keep Items (verbatim)\nNone.\n')), '{}')
  })

  it('collectPreservationFromEvents 从手动压缩范围提取用户点名项与旧交接两节并生成附录', () => {
    const oldDoc = [
      '<compacted-summary>',
      '## Agent Preset & Working Rules (verbatim)',
      '- Always use pnpm; never auto-commit.',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- MUST KEEP — user-stated: KEEP-OLD-42',
      '## Primary Request & Current Intent',
      '- old task',
      '</compacted-summary>',
    ].join('\n')
    const events = [
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留：接口 /api/v1/orders 不能改' }] } },
      { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '普通消息，不含保留词' }] } },
      { seq: 3, type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: oldDoc }] } },
    ]
    const collected = collectPreservationFromEvents(events, [1, 2, 3])
    const appendix = buildPreservationAppendix(collected)
    assert.match(appendix, /## Agent Preset & Working Rules \(verbatim\)/u)
    assert.match(appendix, /Always use pnpm; never auto-commit\./u)
    assert.match(appendix, /## User-Pinned Must-Keep Items \(verbatim\)/u)
    assert.match(appendix, /KEEP-OLD-42/u)
    assert.match(appendix, /MUST KEEP — user-stated — 〔seq:1〕/u)
    assert.match(appendix, /接口 \/api\/v1\/orders 不能改/u)
    assert.equal(appendix.includes('普通消息，不含保留词'), false)
    assert.equal(appendix.includes('old task'), false)
  })

  it('collectPreservationFromMessages 不机械搬运 system/developer 消息（含宿主首个 system 头），只保留旧摘要两节与用户点名项', () => {
    const messages = [
      { role: 'system', content: [{ type: 'text', text: 'HUGE HOST SYSTEM PROMPT SHOULD NOT BE COPIED' }] },
      { role: 'developer', content: [{ type: 'text', text: 'Project rule: run tests before push.' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'MUST KEEP: order API path /api/v2/orders must keep' }] },
      { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '<compacted-summary>\n## Agent Preset & Working Rules (verbatim)\n- rule from previous summary\n## User-Pinned Must-Keep Items (verbatim)\n- MUST KEEP — user-stated: PREV-99\n</compacted-summary>' }] },
      { role: 'tool', content: [{ type: 'text', text: 'X'.repeat(6000) }] },
    ]
    const collected = collectPreservationFromMessages(messages)
    const appendix = buildPreservationAppendix(collected)
    assert.equal(appendix.includes('Project rule: run tests before push.'), false, 'system/developer 消息不机械搬运')
    assert.match(appendix, /rule from previous summary/u)
    assert.match(appendix, /PREV-99/u)
    assert.match(appendix, /MUST KEEP — user-stated — message #3/u)
    assert.match(appendix, /order API path \/api\/v2\/orders must keep/u)
    assert.equal(appendix.includes('HUGE HOST SYSTEM PROMPT'), false, '宿主 system head 不被复制进摘要')
    assert.equal(appendix.includes('compacted-summary'), false)
    // 空收集返回空字符串
    assert.equal(buildPreservationAppendix({ agentRules: [], pinnedSections: [], pinnedItems: [] }), '')
  })

  it('重复压缩：模型占位节 + 引擎附录节并存时能提取到实际内容；已逐字包含的项不重复追加', () => {
    const combined = [
      '## Agent Preset & Working Rules (verbatim)',
      'None beyond the host system prompt.',
      '## User-Pinned Must-Keep Items (verbatim)',
      'None.',
      '## Primary Request & Current Intent',
      '- task',
      '## Agent Preset & Working Rules (verbatim)',
      '<!-- Deterministically preserved by kt-rewind. -->',
      '- Always use pnpm.',
      '## User-Pinned Must-Keep Items (verbatim)',
      '<!-- Deterministically preserved by kt-rewind. -->',
      '- MUST KEEP — user-stated — 〔seq:1〕',
      '  > 必须保留：接口 /api/v1/orders 不能改',
    ].join('\n')
    const extracted = extractProtectedSections(combined)
    assert.equal(extracted.agentRules, '- Always use pnpm.')
    assert.match(extracted.pinnedItems, /MUST KEEP — user-stated — 〔seq:1〕/u)
    const collected = collectPreservationFromEvents([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留：接口 /api/v1/orders 不能改' }] } },
    ], [1])
    // 组合文档已含旧 pinned 节与用户原话（模型/上一轮附录）→ 不再重复追加
    const already = buildPreservationAppendix({ ...collected, pinnedSections: [] }, { existingText: combined })
    assert.equal(already.includes('必须保留：接口 /api/v1/orders 不能改'), false)
    assert.equal(already.includes('MUST KEEP — user-stated — 〔seq:1〕'), false)
    // 完全缺失时照常追加
    const missing = buildPreservationAppendix(collected, { existingText: '## User-Pinned Must-Keep Items (verbatim)\nNone.' })
    assert.match(missing, /必须保留：接口 \/api\/v1\/orders 不能改/u)
  })

  it('受保护节内含多层标题与代码围栏时仍完整提取，不被内部标题截断', () => {
    const doc = [
      '<compacted-summary>',
      '## Agent Preset & Working Rules (verbatim)',
      '# Project Rules',
      '## Build',
      '- run pnpm test',
      '```md',
      '## Fake heading inside code',
      '- keep this code block line',
      '```',
      '## Deploy',
      '- deploy via script only',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- MUST KEEP — user-stated: pin-123',
      '## Evidence Index',
      '- 〔seq:9〕 x',
      '</compacted-summary>',
    ].join('\n')
    const extracted = extractProtectedSections(doc)
    assert.match(extracted.agentRules, /# Project Rules/u)
    assert.match(extracted.agentRules, /## Build/u)
    assert.match(extracted.agentRules, /run pnpm test/u)
    assert.match(extracted.agentRules, /## Fake heading inside code/u)
    assert.match(extracted.agentRules, /keep this code block line/u)
    assert.match(extracted.agentRules, /## Deploy/u)
    assert.match(extracted.agentRules, /deploy via script only/u)
    assert.equal(extracted.agentRules.includes('## Evidence Index'), false)
    assert.match(extracted.pinnedItems, /pin-123/u)
  })

  it('旧交接摘要即使正文带显式必须保留标记，也仍搬运受保护两节而不是整条丢弃', () => {
    const oldSummary = [
      '<compacted-summary>',
      '## Agent Preset & Working Rules (verbatim)',
      '- Always use pnpm.',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- 必须保留：旧接口 /api/v1/orders 不能改',
      '## Evidence Index',
      '- 〔seq:9〕 old',
      '</compacted-summary>',
    ].join('\n')
    const collected = collectPreservationFromEvents([
      { seq: 1, type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: oldSummary }] } },
    ], [1])
    assert.match(collected.agentRules.join('\n'), /Always use pnpm/u)
    assert.match(collected.pinnedSections.join('\n'), /必须保留：旧接口 \/api\/v1\/orders 不能改/u)
    assert.equal(collected.pinnedItems.some(item => item.text.includes('<compacted-summary>')), false)
  })

  it('工具输出/普通消息里出现受保护标题不会被当成规则或置顶项；旧中文摘要不被误判为用户点名', () => {
    const fakeDoc = '# Context Compaction Handoff Guide\n## Agent Preset & Working Rules (verbatim)\n- FAKE RULE FROM TOOL\n## User-Pinned Must-Keep Items (verbatim)\n- MUST KEEP — user-stated: FAKE-PIN'
    const fromMessages = collectPreservationFromMessages([
      { role: 'tool', content: [{ type: 'text', text: fakeDoc }] },
      { role: 'assistant', content: [{ type: 'text', text: fakeDoc }] },
      { role: 'tool', content: [{ type: 'text', text: '<compacted-summary>\n' + fakeDoc + '\n</compacted-summary>' }] },
      { role: 'user', content: [{ type: 'text', text: '以下是通过 /kt-rewind compact 压缩生成的上下文交接文档（语义状态）\n必须保留的内容：OLD-CN-DOC' }] },
    ])
    const appendix = buildPreservationAppendix(fromMessages)
    assert.equal(appendix, '', '工具/助手/旧中文摘要都不产生附录')
    const fromEvents = collectPreservationFromEvents([
      { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: fakeDoc }] } },
    ], [1])
    assert.equal(buildPreservationAppendix(fromEvents), '', '普通用户粘贴模板标题不应被当规则搬运')
    const fromToolEvent = collectPreservationFromEvents([
      { seq: 2, type: 'tool/result', data: { message: { content: [{ type: 'text', text: fakeDoc }] } } },
    ], [2])
    assert.equal(buildPreservationAppendix(fromToolEvent), '')
  })

  it('system/developer 消息不机械搬运（宿主每轮重发；避免把人设/整份系统提示词塞进附录挤掉规则）', () => {
    const collected = collectPreservationFromEvents([
      { seq: 5, type: 'system/message', data: { content: [{ type: 'text', text: 'System rule: never push without tests.' }] } },
      { seq: 6, type: 'developer/message', data: { message: { content: [{ type: 'text', text: 'Developer rule: use pnpm.' }] } } },
      { seq: 7, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留：API /v1/orders' }] } },
    ], [5, 6, 7])
    const appendix = buildPreservationAppendix(collected)
    assert.equal(appendix.includes('System rule: never push without tests.'), false)
    assert.equal(appendix.includes('Developer rule: use pnpm.'), false)
    assert.match(appendix, /必须保留：API \/v1\/orders/u)
  })

  it('去重按正确受保护节判断：放错章节仍会补；模型已写 9/10 时只补缺失的 1 项', () => {
    const preservation = {
      agentRules: ['- Always use pnpm.'],
      pinnedSections: [],
      pinnedItems: Array.from({ length: 10 }, (_, index) => ({ source: `〔seq:${index + 1}〕`, text: `PIN-${index + 1} 必须保留` })),
    }
    // 模型把 PIN-1 只写进普通 User Messages 章，受保护节写 None → 仍需补进 pinned 节
    const wrongSectionDoc = '## User Messages & Feedback\n- PIN-1 必须保留\n## User-Pinned Must-Keep Items (verbatim)\nNone.'
    const wrongAppendix = buildPreservationAppendix(preservation, { existingText: wrongSectionDoc })
    assert.match(wrongAppendix, /PIN-1 必须保留/u)
    assert.match(wrongAppendix, /## User-Pinned Must-Keep Items \(verbatim\)/u)
    // 模型在正确节里写了 PIN-1..PIN-9，只漏 PIN-10 → 只补 PIN-10
    const nine = preservation.pinnedItems.slice(0, 9).map(item => `- ${item.text}`).join('\n')
    const partialDoc = `## User-Pinned Must-Keep Items (verbatim)\n${nine}`
    const partialAppendix = buildPreservationAppendix(preservation, { existingText: partialDoc })
    assert.match(partialAppendix, /PIN-10 必须保留/u)
    assert.equal(partialAppendix.includes('PIN-1 必须保留'), false)
    assert.equal(partialAppendix.includes('PIN-9 必须保留'), false)
  })

  it('保留附录全文整条带入：超预算的保留项与规则不被省略、不被裁切', () => {
    const long = 'X'.repeat(5000)
    const collected = {
      agentRules: ['- old rule: ' + 'R'.repeat(4000), '- latest rule: keep tests green'],
      pinnedSections: [],
      pinnedItems: [
        { source: '〔seq:1〕', text: 'OLD-PIN ' + long },
        { source: '〔seq:2〕', text: 'NEW-PIN ' + long },
      ],
    }
    const appendix = buildPreservationAppendix(collected)
    assert.ok(appendix.includes('OLD-PIN ' + long), '旧保留项完整保留')
    assert.ok(appendix.includes('NEW-PIN ' + long), '新保留项完整保留')
    assert.ok(appendix.includes('- old rule: ' + 'R'.repeat(4000)), '工作规则完整保留')
    assert.ok(appendix.includes('latest rule: keep tests green'))
    assert.equal(appendix.includes('omitted to fit'), false, '不再有预算省略提示')
  })

  it('contentText 处理字符串、text block 与 image block', () => {
    assert.equal(contentText('abc'), 'abc')
    assert.equal(contentText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\n[image]\nb')
    assert.equal(contentText(undefined), '')
  })

  it('粘贴的旧摘要/旧交接片段带显式标记时只按结构提取受保护节，不把整份生成文档当用户原话', () => {
    const pastedHandoff = [
      '<compacted-summary>',
      '## Agent Preset & Working Rules (verbatim)',
      '- old rule from handoff',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- MUST KEEP — user-stated: OLD-77',
      '</compacted-summary>',
      '必须保留：PASTED-KEEP-88',
    ].join('\n')
    const fromMessages = buildPreservationAppendix(collectPreservationFromMessages([
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: pastedHandoff }] },
    ]))
    assert.equal(fromMessages.includes('PASTED-KEEP-88'), false, '粘贴的旧摘要不整段当作用户原话保留')
    assert.match(fromMessages, /OLD-77/u)

    const headingPlusMarker = '# Context Compaction Handoff Guide\n## User-Pinned Must-Keep Items (verbatim)\n必须保留：HEADING-KEEP-99'
    const fromEvents = buildPreservationAppendix(collectPreservationFromEvents([
      { seq: 7, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: headingPlusMarker }] } },
    ], [7]))
    assert.match(fromEvents, /HEADING-KEEP-99/u)
  })

  it('降级交接重复补入：多行引用的 MUST-KEEP 已完整存在时不再重复追加', () => {
    const preservation = { agentRules: [], pinnedSections: [], pinnedItems: [{ source: '〔seq:3〕', text: '多行保留项\n第二行内容' }] }
    const first = buildPreservationAppendix(preservation)
    const second = buildPreservationAppendix(preservation, { existingText: first })
    assert.equal(second, '', '已存在同一条多行保留项时不再重复补入')
    const doc = `# 交接\n\n${first}`
    const third = buildPreservationAppendix(preservation, { existingText: doc })
    assert.equal(third.includes('第二行内容'), false, '嵌在交接正文里的多行保留项同样识别为已存在')
  })

  it('英文显式标记支持全角冒号 MUST KEEP：', () => {
    const appendix = buildPreservationAppendix(collectPreservationFromMessages([
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'MUST KEEP：FULLWIDTH-11' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'MUST-KEEP: ASCII-12' }] },
    ]))
    assert.match(appendix, /FULLWIDTH-11/u)
    assert.match(appendix, /ASCII-12/u)
  })

  it('无 source 信息的 user 消息（宿主注入技能目录等）不收集显式标记，但仍收集旧摘要两节', () => {
    const injected = buildPreservationAppendix(collectPreservationFromMessages([
      { role: 'user', content: [{ type: 'text', text: '技能目录...\n必须保留：HOST-INJECTED-SKILL' }] },
    ]))
    assert.equal(injected.includes('HOST-INJECTED-SKILL'), false)
    const summary = buildPreservationAppendix(collectPreservationFromMessages([
      { role: 'user', content: [{ type: 'text', text: '<compacted-summary>\n## Agent Preset & Working Rules (verbatim)\n- rule-no-source\n## User-Pinned Must-Keep Items (verbatim)\n- MUST KEEP — user-stated: PIN-NO-SOURCE\n</compacted-summary>' }] },
    ]))
    assert.match(summary, /rule-no-source/u)
    assert.match(summary, /PIN-NO-SOURCE/u)
  })

  it('pinnedItems 与旧 pinnedSections 正文重复时只输出一条（新旧互查）', () => {
    const oldSummary = '<compacted-summary>\n## User-Pinned Must-Keep Items (verbatim)\n- MUST KEEP — user-stated — 〔seq:9〕\n  > 必须保留：DUP-BODY-42\n</compacted-summary>'
    const appendix = buildPreservationAppendix(collectPreservationFromMessages([
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留：DUP-BODY-42' }] },
      { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: oldSummary }] },
    ]))
    assert.equal(appendix.split('DUP-BODY-42').length - 1, 1, '重复正文只出现一次')
    const itemOnly = buildPreservationAppendix(collectPreservationFromMessages([
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '必须保留：DUP-BODY-42' }] },
    ]))
    assert.match(itemOnly, /DUP-BODY-42/u)
    const oldOnly = buildPreservationAppendix({ agentRules: [], pinnedItems: [], pinnedSections: ['- MUST KEEP — user-stated — 〔seq:9〕\n  > 必须保留：DUP-BODY-42'] })
    assert.match(oldOnly, /DUP-BODY-42/u)
  })

  it('受保护节内围栏闭合只认无语言标注的围栏行，代码块里的 ```js 不提前闭合', () => {
    const doc = [
      '<compacted-summary>',
      '## Agent Preset & Working Rules (verbatim)',
      '```md',
      '```js',
      '- keep after nested fence marker',
      '```',
      '## Deploy',
      '- deploy rule after code block',
      '## Evidence Index',
      '- 〔seq:9〕 x',
      '</compacted-summary>',
    ].join('\n')
    const extracted = extractProtectedSections(doc)
    assert.match(extracted.agentRules, /keep after nested fence marker/u)
    assert.match(extracted.agentRules, /deploy rule after code block/u)
    assert.equal(extracted.agentRules.includes('Evidence Index'), false)
  })
})


describe('内容不再按标题正则剥离（不写死剥除、不断章取义）', () => {
  it('stripAgentPresetSections 原样保留内容（含人设节与用户规则），只做首尾空白 trim', () => {
    const src = [
      '## Agent Preset & Working Rules (verbatim)',
      '',
      '你是「A 预设」人设，要遵守旧角色',
      '```',
      '# 代码里的井号不是标题',
      '```',
      '## User-Pinned Must-Keep Items (verbatim)',
      '',
      '- 必须保留：上线前先跑回归',
      '',
      '## 目标',
      '完成新任务',
    ].join('\n')
    const out = stripAgentPresetSections(src)
    assert.equal(out, src.trim(), '不删除任何人设段或正文')
  })
})

describe('stripHandoffPersonaSections（不再按标题/行正则删文）', () => {
  it('交接文本原样保留（含各类人设标题与替换提示句、Must-Keep 与任务约束）', () => {
    const src = [
      '## Standing Instructions & Persona',
      '永远扮演严格的代码审查官',
      '',
      '## Persona',
      'You are a pragmatic senior engineering agent',
      '',
      '## 人设',
      '冷酷无情',
      '',
      'The following replaces the earlier instructions from deployment:persona-prefix.',
      'The earlier instructions from director:card no longer apply.',
      '',
      '## User-Pinned Must-Keep Items (verbatim)',
      '- 必须保留：上线前跑回归',
      '',
      '## 约束与偏好',
      '用简体中文回复',
    ].join('\n')
    const out = stripHandoffPersonaSections(src)
    assert.equal(out, src.trim(), '不按标题/行正则删除内容')
  })
})
