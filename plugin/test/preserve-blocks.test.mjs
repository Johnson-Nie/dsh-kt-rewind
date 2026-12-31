// test/preserve-blocks.test.mjs — 用户硬规则原话区块与代码机械实时清单（纯函数）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  KT_META_COMMENT_PREFIX,
  renderMetaComment,
  parseMetaFromText,
  stripMetaComment,
  hasExplicitKeepLine,
  collectHardRulesBlock,
  collectMechanicalBlocks,
} from '../lib/preserve-blocks.mjs'

function userEvent(seq, text, kind = 'user', contentBlocks) {
  return {
    seq,
    time: seq * 1000,
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      source: { kind },
      content: contentBlocks ?? [{ type: 'text', text }],
    },
  }
}

function compactEvent(seq, summaryText, meta, kind = 'plugin:kt-rewind-compact') {
  return userEvent(seq, summaryText + (meta !== undefined ? renderMetaComment(meta) : ''), kind)
}

function assistantCallEvent(seq, calls) {
  return {
    seq,
    time: seq * 1000,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: calls.map(call => ({
          type: 'tool-call',
          id: call.id,
          name: call.name,
          arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {}),
        })),
      },
    },
  }
}

function toolCallEvent(seq, callId, name, args) {
  return {
    seq,
    time: seq * 1000,
    type: 'tool/call',
    surfaceOp: 'append',
    data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args ?? {}) },
  }
}

function toolResultEvent(seq, callId, text, isError = false) {
  return {
    seq,
    time: seq * 1000,
    type: 'tool/result',
    surfaceOp: 'append',
    data: {
      message: {
        role: 'tool',
        toolCallId: callId,
        content: [{ type: 'text', text }],
        source: { kind: 'tool', callId },
        isError,
      },
    },
  }
}

/** 同时构造助手 tool-call + tool/call + tool/result 三件套（模拟真实 surface 上同一调用多处出现）。 */
function fullToolCallEvents(startSeq, callId, name, args, resultText, isError = false) {
  return [
    assistantCallEvent(startSeq, [{ id: callId, name, args }]),
    toolCallEvent(startSeq + 1, callId, name, args),
    toolResultEvent(startSeq + 2, callId, resultText, isError),
  ]
}

describe('元数据注释工具', () => {
  it('renderMetaComment / parseMetaFromText / stripMetaComment round-trip（含嵌套对象）', () => {
    assert.equal(KT_META_COMMENT_PREFIX, '<!-- kt-rewind-meta:')
    const meta = { ruleSeqs: [3, 10, 25], readFiles: ['/a.ts'], modifiedFiles: ['/b.ts'], extra: { nested: { ok: true } } }
    const comment = renderMetaComment(meta)
    assert.equal(comment, '\n\n<!-- kt-rewind-meta:' + JSON.stringify(meta) + ' -->')
    const full = '这是上一轮交接摘要正文。\n第二行' + comment
    assert.deepEqual(parseMetaFromText(full), meta)
    assert.equal(stripMetaComment(full), '这是上一轮交接摘要正文。\n第二行')
  })

  it('多个注释取最后一个；缺失或 JSON 损坏容错返回 null', () => {
    const multi = 'a' + renderMetaComment({ ruleSeqs: [1] }) + '\n正文\n' + renderMetaComment({ ruleSeqs: [7, 9] })
    assert.deepEqual(parseMetaFromText(multi), { ruleSeqs: [7, 9] })
    assert.equal(parseMetaFromText('没有任何注释'), null)
    assert.equal(parseMetaFromText('<!-- kt-rewind-meta:{not valid json} -->'), null)
    assert.equal(parseMetaFromText('<!-- kt-rewind-meta:[1,2] -->'), null)
    assert.equal(parseMetaFromText(''), null)
    assert.equal(parseMetaFromText(null), null)
    assert.equal(stripMetaComment('纯文本正文'), '纯文本正文')
  })
})

describe('hasExplicitKeepLine（显式必须保留标记，不做关键词猜测）', () => {
  it('只认行首「必须保留：/MUST KEEP:」（允许列表符号与缩进），普通含“必须/严禁/不要”的话不误判', () => {
    const yes = ['必须保留：上线前跑回归', '  - 必须保留: 旧接口', '1. MUST KEEP: release notes', '* MUST-KEEP：concurrency guard']
    for (const text of yes) assert.equal(hasExplicitKeepLine(text), true, `应命中：${text}`)
    const no = ['你必须保留这个规则', '严禁修改 index.mjs 文件', '不要自己派单子代理干活', '优先使用最小实现方案', 'You must run tests first', '记住：只准改这四个文件', '前半句 必须保留：不是行首', '', null, undefined]
    for (const text of no) assert.equal(hasExplicitKeepLine(text), false, `不应命中：${String(text)}`)
  })
})

describe('collectHardRulesBlock', () => {
  it('只从 surfaceEvents 的真实用户消息取材；被回退规则、插件标记、压缩摘要正文、系统/宿主注入均不捞', () => {
    const e1 = userEvent(1, '首条任务消息：帮我优化这个插件的上下文占用')
    const e2 = userEvent(2, '已回退旧规则：必须保留：严禁修改 legacy.mjs 文件')
    const e3 = userEvent(3, '必须保留：现有导出名称')
    const e4 = userEvent(4, '回退标记说明里出现 必须保留： 字样但不是用户话', 'plugin:kt-rewind-marker')
    const e5 = compactEvent(5, '上一轮摘要正文提到 必须保留： 但不是用户原话')
    const e6 = userEvent(6, '宿主注入技能目录：必须保留：以下说明', 'skill-catalog')
    const e7 = userEvent(7, '', 'user', [
      { type: 'text', text: '必须保留：第一条要求' },
      { type: 'image', data: 'ignored' },
      { type: 'text', text: '必须保留：第二条要求' },
    ])
    const allEvents = [e1, e2, e3, e4, e5, e6, e7]
    const surfaceEvents = [e1, e3, e4, e5, e6, e7] // seq 2 已被回退移出 surface

    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents })
    assert.ok(text.startsWith('<user-hard-rules>\n以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：\n'))
    assert.ok(text.endsWith('\n</user-hard-rules>'))
    assert.ok(text.includes(e1.data.content[0].text), '首条真实用户消息即使无标记也保底纳入')
    assert.ok(text.includes(e3.data.content[0].text))
    assert.ok(text.includes('第一条要求') && text.includes('第二条要求'), '多 text 块按换行拼成完整原话')
    assert.ok(!text.includes('严禁修改 legacy.mjs'), '被回退移出 surface 的规则不被捞取')
    assert.ok(!text.includes('回退标记说明'), '插件标记消息不纳入')
    assert.ok(!text.includes('上一轮摘要正文'), '压缩摘要正文本身不作为用户原话')
    assert.ok(!text.includes('宿主注入技能目录'), '非 user source.kind 不纳入')
    assert.deepEqual(ruleSeqs, [1, 3, 7])
  })

  it('普通含约束词但无显式标记的后续用户消息不被硬规则块误判（交给摘要模型语义判断），系统提示词同样不纳入', () => {
    const e1 = userEvent(1, '初始任务：帮我做重构')
    const e2 = userEvent(2, '严禁修改 legacy.mjs 文件')
    const e3 = userEvent(3, '不要自己 merge 其他分支')
    const sys = { seq: 4, type: 'system/message', surfaceOp: 'append', data: { content: [{ type: 'text', text: '必须保留：系统提示词规则' }] } }
    const injected = userEvent(5, '技能目录：必须保留：技能列表', 'skill-catalog')
    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents: [e1, e2, e3, sys, injected], surfaceEvents: [e1, e2, e3, sys, injected] })
    assert.ok(text.includes(e1.data.content[0].text))
    assert.ok(!text.includes('严禁修改 legacy.mjs'), '关键词猜测不再触发纳入')
    assert.ok(!text.includes('不要自己 merge'), '关键词猜测不再触发纳入')
    assert.ok(!text.includes('系统提示词规则'), '系统提示词消息不纳入硬规则块')
    assert.ok(!text.includes('技能目录'), '宿主注入非真实用户消息不纳入')
    assert.deepEqual(ruleSeqs, [1])
  })

  it('仍挂在 surface 的有效压缩文档 ruleSeqs 回源 allEvents 早期规则（去重，过滤非用户/不存在 seq）', () => {
    const e1 = userEvent(1, '必须保留：早期被折叠的硬规则，压缩后首条消息完整')
    const e2 = userEvent(2, '上一轮重点强调过的特殊要求补充说明')
    const assistant = assistantCallEvent(4, [{ id: 'x1', name: 'bash', args: { command: 'ls' } }])
    const compact = compactEvent(5, '第一轮压缩交接文档', { ruleSeqs: [2, 1, 1, 4, 999] })
    const allEvents = [e1, e2, assistant, compact]
    const surfaceEvents = [compact]

    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents })
    assert.ok(text.includes(e1.data.content[0].text))
    assert.ok(text.includes(e2.data.content[0].text))
    assert.ok(!text.includes('第一轮压缩交接文档'))
    assert.deepEqual(ruleSeqs, [1, 2], 'ruleSeqs 回源去重且不包含不存在或非真实用户消息的 seq')

    const hostCompact = userEvent(6, 'host summary' + renderMetaComment({ ruleSeqs: [1] }), 'compact-checkpoint')
    const fromHost = collectHardRulesBlock({ allEvents: [...allEvents, hostCompact], surfaceEvents: [hostCompact] })
    assert.ok(fromHost.text.includes(e1.data.content[0].text))
    assert.deepEqual(fromHost.ruleSeqs, [1])
  })

  it('压缩文档被撤销/回退移出 surface 后，其中的旧 ruleSeqs 不再重复进入', () => {
    const e1 = userEvent(1, '必须保留：早期硬规则，压缩后不能丢失')
    const compact = compactEvent(5, '被回退的压缩交接文档', { ruleSeqs: [1] })
    const e6 = userEvent(6, '必须保留：只准保留当前 surface 上的规则')
    const allEvents = [e1, compact, e6]
    const surfaceEvents = [e6]

    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents })
    assert.ok(!text.includes('必须保留：早期硬规则，压缩后不能丢失'), '旧压缩文档移出 surface 后不再回源其 ruleSeqs')
    assert.ok(!ruleSeqs.includes(1))
    assert.ok(text.includes(e6.data.content[0].text))
    assert.deepEqual(ruleSeqs, [6])

    const c1 = compactEvent(7, '文档1', { ruleSeqs: [1] })
    const c2 = compactEvent(8, '文档2', { ruleSeqs: [1] })
    const merged = collectHardRulesBlock({ allEvents, surfaceEvents: [c1, c2, e6] })
    assert.equal(merged.text.split('必须保留：早期硬规则，压缩后不能丢失').length - 1, 1)
    assert.deepEqual(merged.ruleSeqs, [1, 6])
  })

  it('相同原话规范化首尾空白后去重，保留最小原始 seq 供引用', () => {
    const early = userEvent(5, '必须保留：规则甲统一缩进为两个空格')
    const first = userEvent(1, '任务起点：开发一个上下文管理插件')
    const dupLater = userEvent(10, '\n  必须保留：规则甲统一缩进为两个空格  \n')
    const other = userEvent(20, '必须保留：规则乙严禁打印密钥到日志')
    const { text, ruleSeqs } = collectHardRulesBlock({
      allEvents: [first, early, dupLater, other],
      surfaceEvents: [first, early, dupLater, other],
    })
    assert.equal(text.split('必须保留：规则甲统一缩进为两个空格').length - 1, 1, '相同原话只输出一次')
    assert.deepEqual(ruleSeqs, [1, 5, 20], '重复文本只保留最小 seq（5），不重复收录 10')
  })


  it('链式压缩承接旧 <user-hard-rules> 块时去掉一层列表符号并去重，重复承接不叠加 - 前缀', () => {
    const ruleText = '以后回答都用中文'
    const ev1 = userEvent(1, '任务开场')
    const ev2 = userEvent(2, `必须保留：${ruleText}`)
    const doc = compactEvent(5, `## Task Overview\n...\n<user-hard-rules>\n以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：\n- ${ruleText}\n- 任务开场\n</user-hard-rules>`)
    const first = collectHardRulesBlock({ allEvents: [ev1, ev2, doc], surfaceEvents: [ev1, ev2, doc] })
    const count = (text) => text.split(ruleText).length - 1
    assert.equal(count(first.text), 1, '原用户消息与旧块同一条规则只输出一次')
    assert.equal(first.text.includes('- - '), false, '不叠加列表符号')
    const nextDoc = compactEvent(6, first.text)
    const second = collectHardRulesBlock({ allEvents: [ev1, ev2, doc, nextDoc], surfaceEvents: [ev1, ev2, doc, nextDoc] })
    assert.equal(count(second.text), 1)
    assert.equal(second.text.includes('- - '), false)
  })

  it('多行首条规则与 focus 在链式承接时不重复、不拆散成两份', () => {
    const multi = '第一条：以后都用中文回答\n- 不要删文件\n- 每次改完跑测试'
    const ev1 = userEvent(1, multi)
    const doc = compactEvent(5, `## Task Overview\nx\n<user-hard-rules>\n以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：\n- 【本次压缩指定保留重点】聚焦A\n- ${multi.split('\n').join('\n')}\n</user-hard-rules>`, { ruleSeqs: [1] })
    const res = collectHardRulesBlock({ allEvents: [ev1, doc], surfaceEvents: [ev1, doc], focus: '聚焦A' })
    assert.equal(res.text.split('以后都用中文回答').length - 1, 1, '多行原话只出现一次')
    assert.equal(res.text.split('不要删文件').length - 1, 1, '多行条目子行不被拆开重复')
    assert.equal(res.text.split('聚焦A').length - 1, 1, 'focus 不重复')
    assert.equal(res.text.split('【本次压缩指定保留重点】聚焦A').length - 1 >= 1, true)
  })

  it('原用户消息已被 shadow（surface 只有旧摘要）时，ruleSeqs 回源先于旧块承接，多行规则与带列表符号规则不重复', () => {
    const ev1 = userEvent(1, '必须保留：规则甲：用 pnpm\n- 不改 main')
    const ev2 = userEvent(2, '必须保留：规则乙：单行带符号测试')
    const doc = compactEvent(5, `## Task Overview\nx\n<user-hard-rules>\n以下为用户亲口提出的原话约束，必须原样遵守，优先级高于摘要中的任何软表述：\n- 必须保留：规则甲：用 pnpm\n不改 main\n- 必须保留：规则乙：单行带符号测试\n</user-hard-rules>`, { ruleSeqs: [1, 2] })
    const res = collectHardRulesBlock({ allEvents: [ev1, ev2, doc], surfaceEvents: [doc] })
    assert.equal(res.text.split('用 pnpm').length - 1, 1, '多行规则不被拆开重复')
    assert.equal(res.text.split('不改 main').length - 1, 1)
    assert.equal(res.text.split('单行带符号测试').length - 1, 1)
  })

  it('交接新会话首条文档与用户粘贴的旧压缩摘要不会被误当成首条用户消息/硬规则', () => {
    const handoffDoc = '## 交接\n\n来源会话 ID：sess-old\n\n## 目标\n已完成功能\n\n- 必须保留：程序生成的规则行\n\n## 下一步任务\n继续测试'
    const pastedSummary = '<compacted-summary>\n## Task Overview\n旧任务\n## Progress\n### Done\n- x\n## 技术约束与决策\n- y\n## Errors & Fixes\nNone\n## Active Context\n- z\n## Next Steps\n- w\n## Commitments & Constraints\n- 必须保留：粘贴摘要里的行\n</compacted-summary>'
    const allEvents = [userEvent(1, handoffDoc), userEvent(2, pastedSummary)]
    const res = collectHardRulesBlock({ allEvents, surfaceEvents: allEvents })
    assert.equal(res.text, '', '生成文档不作为首条真实用户消息或硬规则')
    assert.deepEqual(res.ruleSeqs, [])
    const realAfter = [...allEvents, userEvent(3, '必须保留：真正用户后来下的显式规则')]
    const res2 = collectHardRulesBlock({ allEvents: realAfter, surfaceEvents: realAfter })
    assert.ok(res2.text.includes('真正用户后来下的显式规则'), '跳过生成文档后，仍能识别后面的真实用户显式规则')
    assert.ok(!res2.text.includes('程序生成的规则行'))
    assert.ok(!res2.text.includes('粘贴摘要里的行'))
  })

  it('硬规则全文完整保留：不受 maxTokens 影响、不省略、不截断，输出顺序 focus 最前其余 seq 升序', () => {
    const focusText = '本次重点：必须优先保证回滚数据不丢失'
    const firstText = '第一条用户消息只是普通任务开场白'
    const r2 = '必须保留：规则二较老但超长' + '甲'.repeat(8000)
    const r3 = '必须保留：规则三严禁删除任何现有测试用例'
    const r4 = '必须保留：规则四不要自己合并其他分支代码'
    const allEvents = [userEvent(1, firstText), userEvent(2, r2), userEvent(3, r3), userEvent(4, r4)]
    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents: allEvents, focus: focusText, maxTokens: 1, estimateTokens: () => 99999 })
    assert.ok(text.includes(focusText), 'focus 原话完整')
    assert.ok(text.includes('本次压缩指定保留重点'))
    assert.ok(text.includes(firstText))
    assert.ok(text.includes(r2), '超长硬规则全文保留，不因预算被省略或截断')
    assert.ok(text.includes(r3) && text.includes(r4))
    assert.equal(text.includes('预算未展开'), false, '不再有预算省略提示')
    assert.ok(text.indexOf(focusText) < text.indexOf(firstText), 'focus 排最前')
    assert.ok(text.indexOf(firstText) < text.indexOf(r2) && text.indexOf(r2) < text.indexOf(r3) && text.indexOf(r3) < text.indexOf(r4), '其余条目按原始 seq 升序输出')
    assert.deepEqual(ruleSeqs, [1, 2, 3, 4])
  })

  it('focus 与首条消息保底；空 focus 不生成标注；无候选返回空字符串与空数组；非首条闲聊不纳入', () => {
    const focusText = '手填重点：优先保留数据库迁移约束'
    const firstText = '初始任务：写一个插件工具函数'
    const ruleText = '必须保留：后来的硬规则严禁改动生产环境配置'
    const allEvents = [userEvent(1, firstText), userEvent(2, ruleText)]
    const { text, ruleSeqs } = collectHardRulesBlock({ allEvents, surfaceEvents: allEvents, focus: `  ${focusText}  ` })
    assert.ok(text.includes(focusText) && text.includes(firstText) && text.includes(ruleText))
    assert.deepEqual(ruleSeqs, [1, 2])

    const blankFocus = collectHardRulesBlock({ allEvents, surfaceEvents: allEvents, focus: '   ' })
    assert.ok(!blankFocus.text.includes('本次压缩指定保留重点'))

    assert.deepEqual(collectHardRulesBlock({ allEvents: [], surfaceEvents: [] }), { text: '', ruleSeqs: [] })

    const smallTalk = [userEvent(8, '第一条普通任务描述'), userEvent(9, '好的')]
    const chatRes = collectHardRulesBlock({ allEvents: smallTalk, surfaceEvents: smallTalk })
    assert.ok(!chatRes.text.includes('好的'), '非首条且无显式标记的闲聊不纳入')
    assert.deepEqual(chatRes.ruleSeqs, [8])
  })
})

describe('collectMechanicalBlocks', () => {
  it('read/modified 去重与 modified 优先（改过的不进 read）；path/file_path/filePath 与 str_replace_editor 映射；同 callId 只计一次', () => {
    const assistant = assistantCallEvent(1, [
      { id: 'c1', name: 'read', args: { path: '/src/a.mjs' } },
      { id: 'c2', name: 'read', args: { file_path: '/src/b.mjs' } },
      { id: 'c3', name: 'read', args: { filePath: '/src/c.mjs' } },
    ])
    const surface = [
      assistant,
      // 同一 callId c1 的 tool/call 重复出现，即便名字/参数不同也只计首次一次。
      toolCallEvent(2, 'c1', 'write', { path: '/should/not/count.mjs' }),
      toolResultEvent(3, 'c1', 'file content a'),
      ...fullToolCallEvents(10, 'c4', 'write', { path: '/src/d.mjs' }, 'ok'),
      ...fullToolCallEvents(20, 'c5', 'edit', { path: '/src/a.mjs' }, 'ok'), // a.mjs 改过 → 从 read 移除
      ...fullToolCallEvents(30, 'c6', 'apply_patch', { file_path: '/src/e.patch' }, 'ok'),
      ...fullToolCallEvents(40, 'c7', 'str_replace_editor', { command: 'view', path: '/src/view.mjs' }, 'viewed'),
      ...fullToolCallEvents(50, 'c8', 'str_replace_editor', { command: 'str_replace', path: '/src/b.mjs' }, 'ok'), // b.mjs 改过
      ...fullToolCallEvents(60, 'c9', 'str_replace_editor', { command: 'insert', path: '/src/ins.mjs' }, 'ok'),
      ...fullToolCallEvents(70, 'c10', 'str_replace_editor', { command: 'create', filePath: '/src/new.mjs' }, 'ok'),
      ...fullToolCallEvents(80, 'c11', 'bash', { command: 'cat /src/should-not-count.mjs' }, 'out'), // bash 不猜路径
      ...fullToolCallEvents(90, 'c12', 'read', { path: '' }, 'empty'), // 空路径忽略
      ...fullToolCallEvents(100, 'c13', 'str_replace_editor', { command: 'undo_edit', path: '/src/undo.mjs' }, 'ok'), // 未列入的 command 忽略
    ]
    const result = collectMechanicalBlocks({ surfaceEvents: surface })
    assert.deepEqual(result.modifiedFiles, ['/src/a.mjs', '/src/b.mjs', '/src/d.mjs', '/src/e.patch', '/src/ins.mjs', '/src/new.mjs'])
    assert.deepEqual(result.readFiles, ['/src/c.mjs', '/src/view.mjs'])
    assert.equal(result.filesText.split('/src/c.mjs').length - 1, 1, '去重后每个文件在文本里只出现一次')
    assert.ok(result.filesText.includes('<read-files>\n/src/c.mjs\n/src/view.mjs\n</read-files>'))
    assert.ok(result.filesText.includes('<modified-files>\n' + result.modifiedFiles.join('\n') + '\n</modified-files>'))
    assert.ok(!result.filesText.includes('/should/not/count.mjs'))
    assert.ok(!result.filesText.includes('should-not-count.mjs'))
    assert.equal(result.activeTasksText, '')
    assert.equal(result.text, result.filesText)
  })

  it('prevMechanical 跨轮累积并兼容 surface 压缩文档元数据里的清单，modified 并集从 read 扣除', () => {
    const compact = compactEvent(50, '上轮摘要', {
      readFiles: ['/meta/read.mjs'],
      modifiedFiles: ['/meta/mod.mjs'],
    })
    const editNow = assistantCallEvent(60, [{ id: 'e1', name: 'edit', args: { path: '/prev/changed.mjs' } }])
    const result = collectMechanicalBlocks({
      surfaceEvents: [compact, editNow],
      prevMechanical: { readFiles: ['/prev/read.mjs', '/prev/changed.mjs'], modifiedFiles: ['/prev/mod.mjs'] },
    })
    assert.deepEqual(result.readFiles, ['/meta/read.mjs', '/prev/read.mjs'])
    assert.deepEqual(result.modifiedFiles, ['/meta/mod.mjs', '/prev/changed.mjs', '/prev/mod.mjs'])
    assert.ok(result.filesText.includes('/meta/read.mjs') && result.filesText.includes('/prev/mod.mjs'))

    assert.deepEqual(collectMechanicalBlocks({ surfaceEvents: [] }), {
      readFiles: [],
      modifiedFiles: [],
      activeTasksText: '',
      filesText: '',
      text: '',
    })
  })

  it('超过 maxItems（默认 200）时保留前 N 个并注明总数，绝不截断单个路径字符串', () => {
    const calls = Array.from({ length: 205 }, (_, i) => ({
      id: `r${i}`,
      name: 'read',
      args: { path: `/project/src/modules/feature/components/long_component_name_${String(i).padStart(3, '0')}.mjs` },
    }))
    const result = collectMechanicalBlocks({ surfaceEvents: [assistantCallEvent(1, calls)] })
    assert.equal(result.readFiles.length, 205, '返回的 readFiles 数组保留全量供下一轮元数据继续累积')
    assert.ok(result.filesText.includes('共 205 个，仅列前 200'))
    assert.ok(result.filesText.includes(calls[0].args.path))
    assert.ok(result.filesText.includes(calls[199].args.path))
    assert.ok(!result.filesText.includes('long_component_name_200.mjs'), '第 201 条起不列出')

    const custom = collectMechanicalBlocks({
      surfaceEvents: [assistantCallEvent(1, calls.slice(0, 8))],
      maxItems: 5,
    })
    assert.ok(custom.filesText.includes('共 8 个，仅列前 5'))
    assert.ok(custom.filesText.includes(calls[4].args.path))
    assert.ok(!custom.filesText.includes('long_component_name_005.mjs'))
  })

  it('team_task_create/update(complete/reopen/claim/reassign) 与 subagent 汇总生成 activeTasks，完成项不列，总数受控', () => {
    const surface = [
      ...fullToolCallEvents(1, 'tc1', 'team_task_create', { subject: '实现硬规则保留模块' }, '{"task_id":"task_101"}'),
      ...fullToolCallEvents(10, 'tc2', 'team_task_create', { subject: '实现工具裁剪模块' }, 'created: task_id: task_102'),
      // 只有 tool/call + tool/result 没有 assistant 块的情况也支持，结果拿不到 id 用 callId。
      toolCallEvent(20, 'tc3', 'team_task_create', { subject: '独立验收代码改动' }),
      toolResultEvent(21, 'tc3', 'ok created'),
      ...fullToolCallEvents(30, 'u1', 'team_task_update', { task_id: 'task_101', action: 'claim', owner: 'impl-agent' }, '{}'),
      ...fullToolCallEvents(40, 'u2', 'team_task_update', { taskId: 'task_102', action: 'complete' }, '{}'),
      ...fullToolCallEvents(50, 'u3', 'team_task_update', { task_id: 'tc3', action: 'reassign', owner: 'reviewer-agent' }, '{}'),
      ...fullToolCallEvents(60, 's1', 'subagent', { name: 'worker-a', description: '实现子任务A' }, 'started'),
      ...fullToolCallEvents(70, 's2', 'subagent', { description: '子任务B描述失败项' }, '启动失败：已取消', true),
    ]
    const result = collectMechanicalBlocks({ surfaceEvents: surface })
    assert.ok(result.activeTasksText.startsWith('<active-tasks>\n以下实时任务与协作列表由插件根据最新工具记录生成，与摘要正文不一致时以此列表为准：\n'))
    assert.ok(result.activeTasksText.endsWith('\n</active-tasks>'))
    assert.ok(result.activeTasksText.includes('实现硬规则保留模块') && result.activeTasksText.includes('impl-agent'))
    assert.ok(!result.activeTasksText.includes('实现工具裁剪模块'), 'complete 的任务不列出')
    assert.ok(result.activeTasksText.includes('独立验收代码改动') && result.activeTasksText.includes('reviewer-agent'))
    assert.ok(result.activeTasksText.includes('worker-a'))
    assert.ok(!result.activeTasksText.includes('子任务B描述失败项'), '失败/取消的子代理不列为进行中')
    assert.equal(result.filesText, '')
    assert.equal(result.text, result.activeTasksText)

    const withFiles = collectMechanicalBlocks({
      surfaceEvents: [...surface, ...fullToolCallEvents(300, 'f1', 'read', { path: '/src/x.mjs' }, 'ok')],
    })
    assert.ok(withFiles.filesText !== '' && withFiles.activeTasksText !== '')
    assert.equal(withFiles.text, `${withFiles.filesText}\n\n${withFiles.activeTasksText}`)

    // reopen 后重新出现。
    const reopened = collectMechanicalBlocks({
      surfaceEvents: [...surface, ...fullToolCallEvents(80, 'u4', 'team_task_update', { task_id: 'task_102', action: 'reopen' }, '{}')],
    })
    assert.ok(reopened.activeTasksText.includes('实现工具裁剪模块'), 'reopen 后重新列为未完成')

    // 全部任务 complete/delete 且无活跃子代理 → activeTasksText 为 ''。
    const doneOnly = collectMechanicalBlocks({
      surfaceEvents: [
        ...fullToolCallEvents(1, 'd1', 'team_task_create', { subject: '做完的任务标题' }, '{"taskId":"t_done"}'),
        ...fullToolCallEvents(10, 'd2', 'team_task_update', { task_id: 't_done', action: 'complete' }, '{}'),
        ...fullToolCallEvents(20, 'd3', 'team_task_create', { subject: '被删除的任务标题' }, '{"taskId":"t_del"}'),
        ...fullToolCallEvents(30, 'd4', 'team_task_update', { taskId: 't_del', action: 'delete' }, '{}'),
      ],
    })
    assert.equal(doneOnly.activeTasksText, '')
    assert.equal(doneOnly.text, '')

    // 子代理最多列最近 20 条并注明总数。
    const manySubs = Array.from({ length: 25 }, (_, i) =>
      fullToolCallEvents(100 + i * 10, `sub${i}`, 'subagent', { name: `sub_${String(i).padStart(2, '0')}` }, 'started'),
    ).flat()
    const subsRes = collectMechanicalBlocks({ surfaceEvents: manySubs })
    assert.ok(subsRes.activeTasksText.includes('子代理共 25 个') && subsRes.activeTasksText.includes('仅列最近 20 个'))
    assert.ok(subsRes.activeTasksText.includes('sub_24') && subsRes.activeTasksText.includes('sub_05'))
    assert.ok(!subsRes.activeTasksText.includes('sub_04'))
  })
})
