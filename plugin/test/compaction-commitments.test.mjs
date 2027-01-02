// test/compaction-commitments.test.mjs — #35 Commitments 段机械过滤（纯函数 + 内核接线）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { runProgressSummary } from '../lib/compaction-host.mjs'
import { filterCommitments, parseCommitments } from '../lib/summary-commitments.mjs'

const kUser = (seq, text) => ({ type: 'user/message', seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const kAssistant = (seq, text) => ({
  type: 'assistant/message', seq,
  data: { message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p-kernel', model: 'm-kernel' } } },
})

const EVENTS = [
  kUser(2, '请保持简洁，继续实现登录页，不要改接口'),
  kAssistant(3, '好的，我会补上单元测试，然后跑一遍验证'),
]

const MD = [
  '## Task Overview', '- 实现登录页', '',
  '## Progress', '### Done', '- 完成分析', '### In Progress', '- 编码', '### Blocked', 'None.', '',
  '## 技术约束与决策', '- 选方案 A (user: "编造在别的段落的引文")', '',
  '## Errors & Fixes', '- 修复导入错误', '',
  '## Active Context', '- src/x.ts', '',
  '## Next Steps', '- 主 Agent 派成员 A 实现', '',
  '## Commitments & Constraints',
  '- 用户偏好简洁 (user: "请保持简洁")',
  '- 用户要求保留旧数据 (user: "永远不要删除旧数据")',
  '- 助手承诺补测试 (assistant promised: "我会补上单元测试")',
  '- 助手承诺发版 (assistant promised: "我今晚就发布到生产")',
].join('\n')

describe('#35 Commitments 机械过滤纯函数', () => {
  it('parseCommitments 识别 Commitments 段并列出条目；中英标题变体兼容', () => {
    const parsed = parseCommitments(MD)
    assert.equal(parsed.found, true)
    assert.equal(parsed.items.length, 4)
    for (const heading of ['## Commitments & Constraints', '## Commitments', '## 承诺与约束', '## 用户承诺', '### 承诺与限制']) {
      const md = `${heading}\n- 用户偏好简洁 (user: "请保持简洁")\n\n## Next Steps\n- 继续`
      assert.equal(parseCommitments(md).found, true, heading)
      assert.equal(filterCommitments(md, EVENTS).includes('- 用户偏好简洁 (user: "请保持简洁")'), true, heading)
    }
    assert.equal(parseCommitments('## 技术约束与决策\n- 选方案 A').found, false, '技术约束与决策不是 Commitments 段')
    assert.equal(parseCommitments('没有承诺段落的文本').found, false)
  })

  it('编造承诺被删、真承诺保留，且只过滤 Commitments 段', () => {
    const out = filterCommitments(MD, EVENTS)
    assert.ok(out.includes('- 用户偏好简洁 (user: "请保持简洁")'), '真实用户引文保留')
    assert.ok(out.includes('- 助手承诺补测试 (assistant promised: "我会补上单元测试")'), '真实助手引文保留')
    assert.equal(out.includes('永远不要删除旧数据'), false, '编造的用户引文整条删除')
    assert.equal(out.includes('我今晚就发布到生产'), false, '编造的助手引文整条删除')
    assert.ok(out.includes('- 选方案 A (user: "编造在别的段落的引文")'), '其他段落的行不受过滤影响')
    assert.ok(out.includes('## Next Steps\n- 主 Agent 派成员 A 实现'))
  })

  it('全部被删空时写 - none；原本就是 - none 时保持不变', () => {
    const allFake = [
      '## Task Overview', '- 实现登录页', '',
      '## Progress', '### Done', '- 完成分析', '### In Progress', '- 编码', '### Blocked', 'None.', '',
      '## 技术约束与决策', '- 选方案 A', '',
      '## Errors & Fixes', '- 修复导入错误', '',
      '## Active Context', '- src/x.ts', '',
      '## Next Steps', '- 继续', '',
      '## Commitments & Constraints',
      '- 用户要求保留旧数据 (user: "永远不要删除旧数据")',
      '- 助手承诺发版 (assistant promised: "我今晚就发布到生产")',
    ].join('\n')
    const out = filterCommitments(allFake, EVENTS)
    assert.ok(out.endsWith('## Commitments & Constraints\n- none'), out)
    assert.equal(out.includes('永远不要删除旧数据'), false)
    const alreadyNone = '## Commitments & Constraints\n- none'
    assert.equal(filterCommitments(alreadyNone, EVENTS), alreadyNone)
  })

  it('认不出 Commitments 段时原样放行 fail-open', () => {
    const md = '## Task Overview\n- 实现 X (user: "不存在的引文")\n\n## Random Notes\n- 编造 (user: "也不存在")'
    assert.equal(filterCommitments(md, EVENTS), md)
    assert.equal(filterCommitments('', EVENTS), '')
  })

  it('小写+空白归一化后匹配；引文不足 2 rune 或无引文标记的条目删除', () => {
    const events = [kUser(2, 'Please  Keep   The   API Stable\nand 中文 保留'), kAssistant(3, 'ok')]
    const md = [
      '## Commitments & Constraints',
      '- 保持接口稳定 (user: "please keep the api stable and 中文 保留")',
      '- 大小写空白归一 (user: "PLEASE   keep the API   Stable")',
      '- 单字符引文 (user: "P")',
      '- 无引文旧格式条目',
    ].join('\n')
    const out = filterCommitments(md, events)
    assert.ok(out.includes('please keep the api stable and 中文 保留'))
    assert.ok(out.includes('PLEASE   keep the API   Stable'))
    assert.equal(out.includes('单字符引文'), false, '<2 rune 的引文删除')
    assert.equal(out.includes('无引文旧格式条目'), false, '无引文标记的承诺条目删除')
  })

  it('旧摘要事件与压缩标记不进来源池', () => {
    const oldSummary = {
      type: 'user/message', seq: 4, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
      data: {
        role: 'user', source: { kind: 'plugin:kt-rewind-compact' },
        content: [{ type: 'text', text: '<compacted-summary>\n## Task Overview\n- 旧摘要引文 (user: "旧摘要里的引文")\n</compacted-summary>' }],
      },
    }
    const checkpoint = {
      type: 'user/message', seq: 5,
      data: { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: '旧检查点 (user: "旧检查点里的引文")' }] },
    }
    const marker = {
      type: 'user/message', seq: 6,
      data: { role: 'user', source: { kind: 'plugin:kt-rewind' }, content: [{ type: 'text', text: '标记 (user: "标记里的引文")' }] },
    }
    const events = [...EVENTS, oldSummary, checkpoint, marker]
    const md = [
      '## Commitments & Constraints',
      '- 旧摘要承诺 (user: "旧摘要里的引文")',
      '- 旧检查点承诺 (user: "旧检查点里的引文")',
      '- 标记承诺 (user: "标记里的引文")',
      '- 真实承诺 (user: "请保持简洁")',
    ].join('\n')
    const out = filterCommitments(md, events)
    assert.equal(out.includes('旧摘要里的引文'), false, '旧摘要事件不进来源池')
    assert.equal(out.includes('旧检查点里的引文'), false)
    assert.equal(out.includes('标记里的引文'), false)
    assert.ok(out.includes('真实承诺 (user: "请保持简洁")'))
  })
})

const SEVEN_MD = [
  '## Task Overview', '- 实现 X', '',
  '## Progress', '### Done', '- 完成分析', '### In Progress', '- 编码', '### Blocked', 'None.', '',
  '## 技术约束与决策', '- 选方案 A', '',
  '## Errors & Fixes', '- 曾遇到编译错误，修正导入', '',
  '## Active Context', '- src/x.ts', '',
  '## Next Steps', '- 主 Agent 用 send_message 派成员 A 实现', '',
  '## Commitments & Constraints', '- 用户偏好简洁',
].join('\n')

const MODEL_MD = SEVEN_MD.replace('- 用户偏好简洁', [
  '- 用户偏好简洁 (user: "请保持简洁")',
  '- 用户要求保留旧数据 (user: "永远不要删除旧数据")',
  '- 助手承诺补测试 (assistant promised: "我会补上单元测试")',
  '- 助手承诺发版 (assistant promised: "我今晚就发布到生产")',
].join('\n'))

const EXPECTED_MD = SEVEN_MD.replace('- 用户偏好简洁', [
  '- 用户偏好简洁 (user: "请保持简洁")',
  '- 助手承诺补测试 (assistant promised: "我会补上单元测试")',
].join('\n'))

function makeKernelLlm(onCall) {
  const streamCalls = []
  const llm = {
    streamCalls,
    stream(options) {
      const callIndex = streamCalls.length
      streamCalls.push(options)
      return (async function* () {
        const result = await onCall(options, callIndex)
        const text = result?.text ?? ''
        if (text !== '') {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        }
        yield { type: 'finish', reason: result?.finish ?? { kind: 'stop' } }
      })()
    },
  }
  return llm
}

function makeKernelCtx(llm) {
  return {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p-kernel', model: 'm-kernel' }) }
      return undefined
    },
    registry: { values: () => [] },
  }
}

describe('#35 内核接线：摘要产出后经 Commitments 过滤', () => {
  it('fake model 输出经 runProgressSummary 内核后带过滤结果', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-commit-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const llm = makeKernelLlm(async () => ({ text: MODEL_MD }))
    const events = [kUser(2, '请保持简洁，继续实现登录页'), kAssistant(3, '好的，我会补上单元测试'), kUser(4, '继续')]
    const res = await runProgressSummary({ ctx: makeKernelCtx(llm), dataDir, sessionId: 'sess-commit', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(llm.streamCalls.length, 1, '语言一致不触发翻译调用')
    assert.equal(res.markdown, EXPECTED_MD, '真承诺保留、编造承诺删除')
  })

  it('summarizeEngineWithGuide 经同一内核接线也带过滤结果', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-commit-engine-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const llm = makeKernelLlm(async () => ({ text: MODEL_MD }))
    const engine = { config: { provider: 'p-kernel', model: 'm-kernel', maxTokens: 4096, contextWindow: 128000 }, ctx: makeKernelCtx(llm) }
    const ctx = makeKernelCtx(llm)
    const input = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '请保持简洁，继续实现登录页' }] },
        { role: 'assistant', content: [{ type: 'text', text: '好的，我会补上单元测试' }] },
        { role: 'user', content: [{ type: 'text', text: '继续' }] },
      ],
    }
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-commit-engine', events: [kUser(2, '请保持简洁，继续实现登录页'), kAssistant(3, '好的，我会补上单元测试'), kUser(4, '继续')], plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.markdown, EXPECTED_MD)
    // engine 入口走同一内核：直接验证 summarizeEngineWithGuide 的产出同样被过滤
    const { summarizeEngineWithGuide } = await import('../lib/compaction-host.mjs')
    const engineRes = await summarizeEngineWithGuide({ ctx, engine, input, dataDir })
    assert.equal(engineRes.ok, true, engineRes.error)
    assert.equal(engineRes.result.summary[0].text, EXPECTED_MD)
  })
})

describe('#35 NONE_LINE 收紧为整行匹配', () => {
  it('以「无」开头的真实承诺保留；纯 none/无/暂无/n/a 行仍被识别并移除', () => {
    const md = [
      '## Commitments & Constraints',
      '- 无需额外依赖 (user: "请保持简洁")',
      '- 无法在离线环境运行 (user: "不要改接口")',
      '- 用户偏好简洁 (user: "请保持简洁")',
      '- 暂无',
      '- None',
      '- N/A',
      '- 无。',
    ].join('\n')
    const out = filterCommitments(md, EVENTS)
    assert.ok(out.includes('- 无需额外依赖 (user: "请保持简洁")'), '「无」开头的真实承诺必须保留')
    assert.ok(out.includes('- 无法在离线环境运行 (user: "不要改接口")'), '「无法…」不得被当作 none 行')
    assert.ok(out.includes('- 用户偏好简洁 (user: "请保持简洁")'))
    assert.equal(/^-\s*(暂无|None|N\/A|无。)\s*$/mu.test(out), false, '纯 none 行应被移除')
    const noneOnly = filterCommitments('## Commitments & Constraints\n- 暂无\n- None\n', EVENTS)
    assert.ok(noneOnly.includes('- 暂无'))
    assert.equal(noneOnly.includes('- None'), false)
  })
})
