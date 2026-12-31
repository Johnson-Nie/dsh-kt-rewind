// test/hardrules-idempotence.test.mjs — 硬规则/保留块的结构化性质测试：链路幂等、无重复、无丢失、无多余列表符。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { collectHardRulesBlock, renderMetaComment } from '../lib/preserve-blocks.mjs'
import { SUMMARY_SECTION_HEADINGS, buildCompactionPrompt } from '../lib/compaction.mjs'
import { buildPreservationAppendix, collectPreservationFromEvents, extractProtectedSections } from '../lib/preservation.mjs'
import { composeHandoffFirstMessage } from '../lib/handoff.mjs'

function uiMessage(seq, text, kind = 'user') {
  return { seq, type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text }] } }
}

function skeleton(body) {
  return SUMMARY_SECTION_HEADINGS.map(heading => `${heading}\n（略）`).join('\n\n') + '\n\n' + body
}

function compactDoc(seq, body, meta) {
  return uiMessage(seq, `<compacted-summary>\n${skeleton(body)}\n${meta ? renderMetaComment(meta) : ''}\n</compacted-summary>`, 'compact-checkpoint')
}

function countOf(haystack, needle) {
  return haystack.split(needle).length - 1
}

function assertCleanBlock(text) {
  assert.ok(text.startsWith('<user-hard-rules>\n'), '块头完整')
  assert.ok(text.endsWith('\n</user-hard-rules>'), '块尾完整且无截断')
  assert.equal(countOf(text, '<user-hard-rules>'), 1, '开标签只出现一次')
  assert.equal(countOf(text, '</user-hard-rules>'), 1, '闭标签只出现一次')
  assert.equal(text.replace(/<\/?user-hard-rules>/gu, '').includes('user-hard-rules'), false, '没有半截标签')
  for (const line of text.split('\n')) {
    assert.equal(/^\s*[-*+•]\s+[-*+•]\s+/u.test(line), false, `没有多加列表符：${line}`)
  }
}

describe('硬规则结构化性质：连续压缩链幂等', () => {
  const FOCUS = '- 聚焦A：先修根因\n再补测试'
  const FOCUS_BODY = '聚焦A：先修根因\n再补测试'
  const FIRST_RAW = '- 必须保留：所有回答用中文\n不要删测试\n每次改完跑 npm run verify'
  const FIRST_DISPLAY = '必须保留：所有回答用中文\n不要删测试\n每次改完跑 npm run verify'
  const BULLET_RAW = '- MUST KEEP: 禁止 force push'
  const BULLET_DISPLAY = 'MUST KEEP: 禁止 force push'
  const EXPLICIT_RAW = '必须保留：不要动生产配置'
  const EXPLICIT_DISPLAY = '必须保留：不要动生产配置'

  function initialEvents() {
    const e1 = uiMessage(1, FIRST_RAW)
    const e2 = uiMessage(2, BULLET_RAW)
    const oldBlock = [
      '<user-hard-rules>',
      '以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：',
      '- 必须保留：所有回答用中文',
      '不要删测试',
      '每次改完跑 npm run verify',
      '- MUST KEEP: 禁止 force push',
      '</user-hard-rules>',
    ].join('\n')
    const oldDoc = compactDoc(4, oldBlock, { ruleSeqs: [1, 2] })
    const e3 = uiMessage(5, EXPLICIT_RAW)
    return { allEvents: [e1, e2, oldDoc, e3], surfaceEvents: [oldDoc, e3] }
  }

  for (const rounds of [2, 3, 4, 5]) {
    it(`连续 ${rounds} 轮压缩：每条规则恰好一次、不丢不增、块可复识别且幂等`, () => {
      const seedEvents = initialEvents()
      const { allEvents, surfaceEvents } = seedEvents
      let result = collectHardRulesBlock({ allEvents, surfaceEvents, focus: FOCUS })
      assertCleanBlock(result.text)
      const firstText = result.text
      for (const expected of [FIRST_DISPLAY, BULLET_DISPLAY, EXPLICIT_DISPLAY]) {
        assert.equal(countOf(result.text, expected), 1, `首轮 ${expected} 恰好出现一次\n${result.text}`)
      }
      assert.equal(countOf(result.text, FOCUS_BODY.split('\n')[0]), 1, 'focus 首行恰好一次')
      assert.equal(countOf(result.text, '【本次压缩指定保留重点】'), 1, 'focus 标记恰好一次')

      let seq = 10
      let latestDoc
      for (let round = 1; round <= rounds; round += 1) {
        latestDoc = compactDoc(seq++, result.text, { ruleSeqs: result.ruleSeqs })
        allEvents.push(latestDoc)
        result = collectHardRulesBlock({ allEvents, surfaceEvents: [latestDoc], focus: FOCUS })
        assertCleanBlock(result.text)
        assert.equal(result.text, firstText, `第 ${round} 轮压缩后块文本与首轮完全一致（幂等）`)
        for (const expected of [FIRST_DISPLAY, BULLET_DISPLAY, EXPLICIT_DISPLAY]) {
          assert.equal(countOf(result.text, expected), 1, `第 ${round} 轮 ${expected} 恰好一次\n${result.text}`)
        }
        assert.equal(countOf(result.text, FOCUS_BODY.split('\n')[0]), 1, `第 ${round} 轮 focus 恰好一次`)
        assert.equal(countOf(result.text, '【本次压缩指定保留重点】'), 1, `第 ${round} 轮 focus 标记恰好一次`)
        assert.equal(result.text.includes('\n- 不要删测试'), false, `第 ${round} 轮多行规则内部行没有被拆成独立条目前多加列表符`)
        assert.equal(result.text.includes('\n- 再补测试'), false, `第 ${round} 轮多行 focus 内部行没有被拆成独立条目`)
        // 块本身可被再次识别为原样块（重新包进文档后仍稳定）。
        const probeDoc = compactDoc(900, result.text, { ruleSeqs: result.ruleSeqs })
        const probe = collectHardRulesBlock({ allEvents: [...seedEvents.allEvents, probeDoc], surfaceEvents: [probeDoc], focus: FOCUS })
        assert.equal(probe.text, result.text, `第 ${round} 轮块可被再次识别`)
        assert.deepEqual(probe.ruleSeqs, result.ruleSeqs, `第 ${round} 轮 ruleSeqs 稳定回源`)
      }
    })
  }

  it('重复 focus（focus 与首条真实用户原话相同、带/不带列表符）只保留一条且置于最前', () => {
    const msg = '聚焦A：先修根因\n再补测试'
    const ev = uiMessage(1, `- ${msg}`)
    const first = collectHardRulesBlock({ allEvents: [ev], surfaceEvents: [ev], focus: FOCUS })
    assertCleanBlock(first.text)
    assert.equal(countOf(first.text, FOCUS_BODY.split('\n')[0]), 1, 'focus 去重后只出现一次')
    assert.equal(countOf(first.text, '【本次压缩指定保留重点】'), 1, '只有 focus 条带标记')
    assert.equal(countOf(first.text, '再补测试'), 1, '多行 focus 整体一条')
    assert.equal(first.text.split('\n')[2], '- 【本次压缩指定保留重点】聚焦A：先修根因', 'focus 在最前且没有嵌套列表符')
    let result = first
    let doc
    for (let round = 1; round <= 5; round += 1) {
      doc = compactDoc(20 + round, result.text, { ruleSeqs: result.ruleSeqs })
      result = collectHardRulesBlock({ allEvents: [doc], surfaceEvents: [doc], focus: FOCUS })
      assertCleanBlock(result.text)
      assert.equal(result.text, first.text, `focus 链第 ${round} 轮幂等`)
    }
  })
})

describe('硬规则旧摘要承接：缺 ruleSeqs 不拆散多行规则', () => {
  const MULTI_RAW = '第一条：先读根因\n不要删测试\n- 每次改完跑 verify'
  const MULTI_DISPLAY = '第一条：先读根因\n不要删测试\n- 每次改完跑 verify'

  it('旧渲染块把续行写成了独立 "- " 行：借助历史中的原话完整并成一条，不拆分、不重复', () => {
    const original = uiMessage(1, MULTI_RAW)
    const legacyBlock = [
      '<user-hard-rules>',
      '以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：',
      '- 第一条：先读根因',
      '- 不要删测试',
      '- 每次改完跑 verify',
      '</user-hard-rules>',
    ].join('\n')
    // 旧摘要没有 ruleSeqs 元数据，且原始用户消息已被遮蔽不在 surface。
    const oldDoc = compactDoc(4, legacyBlock)
    const result = collectHardRulesBlock({ allEvents: [original, oldDoc], surfaceEvents: [oldDoc] })
    assertCleanBlock(result.text)
    assert.equal(result.text.includes(MULTI_DISPLAY), true, `多行规则完整保留为一条原话\n${result.text}`)
    assert.equal(countOf(result.text, '不要删测试'), 1, '续行不丢不重')
    assert.equal(countOf(result.text, '每次改完跑 verify'), 1, '列表符续行不丢不重')
    // 链上再压缩 2 次仍不拆。
    let current = result
    const all = [original, oldDoc]
    for (let round = 1; round <= 2; round += 1) {
      const doc = compactDoc(10 + round, current.text)
      all.push(doc)
      current = collectHardRulesBlock({ allEvents: all, surfaceEvents: [doc] })
      assertCleanBlock(current.text)
      assert.equal(current.text.includes(MULTI_DISPLAY), true, `第 ${round} 次承接连仍完整一条\n${current.text}`)
      assert.equal(countOf(current.text, '不要删测试'), 1)
    }
  })

  it('旧渲染块含非列表符续行：整条规则完整承接，不把续行升级为独立条目', () => {
    const original = uiMessage(1, '第一条：先读根因\n不要删测试')
    const legacyBlock = [
      '<user-hard-rules>',
      '以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：',
      '- 第一条：先读根因',
      '不要删测试',
      '</user-hard-rules>',
    ].join('\n')
    const oldDoc = compactDoc(4, legacyBlock)
    const result = collectHardRulesBlock({ allEvents: [original, oldDoc], surfaceEvents: [oldDoc] })
    assertCleanBlock(result.text)
    assert.equal(result.text.includes('第一条：先读根因\n不要删测试'), true, `续行没被拆成 "- 不要删测试"\n${result.text}`)
  })
})

describe('交接链与保留块：硬规则、pinned 连续 2~5 次不丢不重', () => {
  const PIN = '必须保留：上线前先跑回归\n不要删测试'
  const RULE = '必须保留：所有回答用中文\n- 不要改配置文件'

  function chainHandoff(times) {
    const sourceRule = uiMessage(1, RULE)
    const sourcePin = uiMessage(2, PIN)
    const sourceNext = uiMessage(3, '聚焦保留重点')
    const seedEvents = [sourceRule, sourcePin, sourceNext]
    const pinned = collectPreservationFromEvents(seedEvents, [1, 2, 3])
    assert.equal(pinned.pinnedSections.length >= 1 || pinned.pinnedItems.length >= 1, true, '首轮 pinned 被收集')
    let current = collectHardRulesBlock({ allEvents: seedEvents, surfaceEvents: seedEvents, focus: '聚焦保留重点' })
    assertCleanBlock(current.text)
    let all = [...seedEvents]
    let seq = 10
    for (let round = 1; round <= times; round += 1) {
      const appendix = buildPreservationAppendix(round === 1 ? pinned : collectPreservationFromEvents([lastDoc], [lastDoc.seq]))
      const handoff = composeHandoffFirstMessage({
        handoff: `${current.text}\n\n${appendix}`,
        task: `第 ${round} 轮交接任务`,
        sourceSessionId: `s-${round}`,
      }).text
      lastDoc = uiMessage(seq++, handoff)
      all.push(lastDoc)
      current = collectHardRulesBlock({ allEvents: all, surfaceEvents: [lastDoc], focus: '聚焦保留重点' })
      assertCleanBlock(current.text)
      assert.equal(countOf(current.text, RULE.split('\n')[0]), 1, `第 ${round} 轮交接后硬规则首行恰好一次\n${current.text}`)
      assert.equal(countOf(current.text, '不要改配置文件'), 1, `第 ${round} 轮交接后硬规则续行恰好一次`)
      assert.equal(countOf(current.text, '聚焦保留重点'), 1, `第 ${round} 轮 handoff 后 focus 恰好一次\n${current.text}`)
      const extracted = extractProtectedSections(handoff)
      assert.ok(extracted.pinnedItems !== undefined, 'pinned 区可识别')
      const preserved = collectPreservationFromEvents([lastDoc], [lastDoc.seq])
      const rendered = buildPreservationAppendix(preserved)
      assert.equal(countOf(rendered, '上线前先跑回归'), 1, `第 ${round} 轮交接后 pinned 内容恰好一次\n${rendered}\n---handoff---\n${handoff}`)
      assert.equal(countOf(rendered, '不要删测试'), 1, 'pinned 多行内容恰好一次')
      assert.equal(rendered.includes('第 1 轮交接任务'), false, `第 ${round} 轮 pinned 区没有渗进下一步任务`)
      assert.equal(rendered.includes('user-hard-rules'), false, `第 ${round} 轮 pinned 区没有吞进硬规则块\n${rendered}`)
    }
  }
  let lastDoc
  for (const times of [2, 3, 5]) {
    it(`交接连续 ${times} 次：硬规则不丢不重，pinned 不丢不污染`, () => { chainHandoff(times) })
  }
})

describe('更新压缩：旧保留区不渗进上一轮摘要', () => {
  it('旧摘要前后的硬规则块、pinned/人设保留节、机械清单与元数据都被剥掉，只留 7 段正文', () => {
    const hardBlock = [
      '<user-hard-rules>',
      '以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：',
      '- 必须保留：所有回答用中文',
      '不要删测试',
      '<!-- /kt-hard-rule -->',
      '</user-hard-rules>',
    ].join('\n')
    const pinnedSection = [
      '## User-Pinned Must-Keep Items (verbatim)',
      '',
      '- MUST KEEP — user-stated — 〔seq:1〕',
      '  > 必须保留：上线前先跑回归',
      '  > 不要删测试',
    ].join('\n')
    const oldSummary = [
      'PREFIX-不该进入上一轮摘要',
      hardBlock,
      skeleton('SUMMARY_BODY_上一轮正文'),
      '<active-tasks>\n- 保留任务\n</active-tasks>',
      pinnedSection,
      '<read-files>\n- src/a.js\n</read-files>',
      renderMetaComment({ ruleSeqs: [1, 2] }),
    ].join('\n\n')
    const { user } = buildCompactionPrompt({ guide: 'GUIDE', transcript: 'TRANSCRIPT', mode: 'update', previousSummary: oldSummary })
    const match = user.match(/<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/)
    assert.ok(match, 'update prompt 带 previous-summary')
    const previous = match[1]
    assert.ok(previous.includes('SUMMARY_BODY_上一轮正文'), '7 段正文保留')
    for (const leaked of ['user-hard-rules', '必须保留：所有回答用中文', 'User-Pinned Must-Keep Items', '上线前先跑回归', 'active-tasks', 'read-files', 'kt-rewind-meta', 'PREFIX-不该进入上一轮摘要']) {
      assert.equal(previous.includes(leaked), false, `上一轮摘要不得包含旧保留区内容：${leaked}\n${previous}`)
    }
  })
})
