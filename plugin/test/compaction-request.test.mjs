// test/compaction-request.test.mjs — #39 语言锚点与请求尾提醒、字节预算预留（compaction-host 内核请求链）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import * as host from '../lib/compaction-host.mjs'

const { runProgressSummary, buildEngineCompactionInstruction } = host

const SEVEN_MD = [
  '## Task Overview', '- 实现 X', '',
  '## Progress', '### Done', '- 完成分析', '### In Progress', '- 编码', '### Blocked', 'None.', '',
  '## 技术约束与决策', '- 选方案 A', '',
  '## Errors & Fixes', '- 曾遇到编译错误，修正导入', '',
  '## Active Context', '- src/x.ts', '',
  '## Next Steps', '- 主 Agent 用 send_message 派成员 A 实现', '',
  '## Commitments & Constraints', '- 用户偏好简洁',
].join('\n')

function makeKernelLlm(onCall) {
  const streamCalls = []
  const llm = {
    streamCalls,
    stream(options) {
      const callIndex = streamCalls.length
      streamCalls.push(options)
      return (async function* () {
        const result = await onCall(options, callIndex)
        const text = result?.text ?? SEVEN_MD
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

function makeKernelCtx(llm, { engineConfig, defaultModel = { provider: 'p-kernel', model: 'm-kernel' } } = {}) {
  const engine = engineConfig ? { config: engineConfig, summarize() {} } : undefined
  return {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return { currentSelection: () => defaultModel }
      if (name === 'compaction') return engine
      return undefined
    },
    registry: { values: () => [] },
  }
}

const kUser = (seq, text) => ({ type: 'user/message', seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const kAssistant = (seq, text) => ({
  type: 'assistant/message', seq,
  data: { message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'p-kernel', model: 'm-kernel' } } },
})

const userTextOf = options => options.messages.at(-1).content[0].text

async function makeDataDir(t, prefix) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  return dataDir
}

describe('#39 语言锚点与请求尾提醒', () => {
  it('中文会话请求含最新用户消息锚点与短尾提醒，尾提醒位于请求最末尾', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-req-anchor-')
    const llm = makeKernelLlm(async () => ({ text: SEVEN_MD }))
    const ctx = makeKernelCtx(llm)
    const events = [
      kUser(2, '第一轮：实现登录页，不要改数据库'),
      kAssistant(3, '已记录'),
      kUser(4, '最新用户消息：把摘要写成中文，保留约束'),
      kAssistant(5, '好'),
    ]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-anchor', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(typeof host.SUMMARY_TAIL_REMINDER, 'string')
    assert.equal(typeof host.LANGUAGE_ANCHOR_BYTES, 'number')
    assert.equal(host.LANGUAGE_ANCHOR_BYTES, 200)
    const user = userTextOf(llm.streamCalls[0])
    // 最新用户消息不在被压缩区间里，只可能经语言锚点进入请求
    assert.ok(user.includes('最新用户消息：把摘要写成中文，保留约束'), '锚点必须带最新用户消息前 200 字节')
    assert.ok(user.includes('Language anchor'), '锚点块应可识别')
    assert.ok(user.includes(host.SUMMARY_TAIL_REMINDER), '请求必须含短尾提醒')
    assert.ok(user.endsWith(host.SUMMARY_TAIL_REMINDER), '尾提醒必须是请求的最后一块')
    assert.match(host.SUMMARY_TAIL_REMINDER, /not done/iu)
    assert.match(host.SUMMARY_TAIL_REMINDER, /unsupported|no support/iu)
    assert.match(host.SUMMARY_TAIL_REMINDER, /7[- ]section|7 headings|seven/iu)
  })

  it('语言锚点只取最新用户消息前 200 字节且不截断多字节字符', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-req-bytes-')
    const llm = makeKernelLlm(async () => ({ text: SEVEN_MD }))
    const ctx = makeKernelCtx(llm)
    const latest = 'ANCHOR-START ' + '中'.repeat(100) + '-TAIL-MARKER'
    const events = [kUser(2, '旧问题'), kAssistant(3, '旧回答'), kUser(4, latest)]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-anchor-bytes', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    const user = userTextOf(llm.streamCalls[0])
    // 'ANCHOR-START ' 13B + 62 个 '中' 186B = 199B；第 63 个会超 200B
    const expected = 'ANCHOR-START ' + '中'.repeat(62)
    assert.ok(user.includes(expected), '锚点应为 UTF-8 前 200 字节的完整字符前缀')
    assert.equal(Buffer.byteLength(expected, 'utf8'), 199)
    assert.equal(user.includes('中'.repeat(63)), false, '锚点不得越过 200 字节上限')
    assert.equal(user.includes('-TAIL-MARKER'), false, '锚点之后的原文不得进入请求')
  })

  it('请求字节预算预留尾提醒与锚点：超长 transcript 被裁进预算且仍以尾提醒结尾', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-req-budget-')
    const llm = makeKernelLlm(async () => ({ text: SEVEN_MD }))
    const ctx = makeKernelCtx(llm)
    const events = [
      kUser(2, '问题一 ' + '甲'.repeat(1400)),
      kAssistant(3, '回答一 ' + '乙'.repeat(1400)),
      kUser(4, '问题二 ' + '丙'.repeat(1400)),
      kAssistant(5, '回答二 ' + '丁'.repeat(1400)),
      kUser(6, '最新问题：收尾'),
    ]
    const batchTokens = 2000
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-budget', events, plan: { shadowedSeqs: [2, 3, 4, 5] }, batchTokens })
    assert.equal(res.ok, true, res.error)
    const user = userTextOf(llm.streamCalls[0])
    const byteBudget = batchTokens * host.SUMMARY_BYTES_PER_TOKEN
    const target = Math.floor(byteBudget * host.SUMMARY_TARGET_RATIO)
    assert.ok(Buffer.byteLength(user, 'utf8') <= target, `请求 ${Buffer.byteLength(user, 'utf8')}B 应不超过收紧前目标 ${target}B`)
    assert.ok(user.endsWith(host.SUMMARY_TAIL_REMINDER), '裁剪后尾提醒仍在末尾')
    assert.ok(user.includes('Language anchor') && user.includes('最新问题：收尾'), '裁剪后锚点仍在')
    assert.ok(user.includes('回答二'), '应保留最新 transcript 块')
    assert.equal(user.includes('问题一'), false, '最旧 transcript 块应被裁掉')
  })

  it('buildEngineCompactionInstruction 同步带出尾提醒，传入锚点时一并附上', () => {
    const instruction = buildEngineCompactionInstruction('# Guide')
    assert.ok(instruction.endsWith(host.SUMMARY_TAIL_REMINDER), '引擎指令末尾必须是尾提醒')
    const withAnchor = buildEngineCompactionInstruction('# Guide', { languageAnchor: '请用中文写摘要' })
    assert.ok(withAnchor.includes('请用中文写摘要'), '传入锚点时引擎指令应带出锚点')
    assert.ok(withAnchor.endsWith(host.SUMMARY_TAIL_REMINDER))
  })
})
