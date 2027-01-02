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
    assert.ok(host.SUMMARY_TAIL_REMINDER.includes('(not supported by tool output)'), '尾提醒必须要求无支撑标记')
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

const SEVEN_OK = SEVEN_MD.replace('- 用户偏好简洁', '- 用户偏好简洁 (user: "请保持简洁")')

/** 4 块 CJK transcript，batchTokens=2000 时首轮请求 ~16KB、收紧后 ~12KB，用于验证长度拒绝后确实变小。 */
function bigEvents() {
  return [
    kUser(2, '问题一 ' + '甲'.repeat(1400)),
    kAssistant(3, '回答一 ' + '乙'.repeat(1400)),
    kUser(4, '问题二 ' + '丙'.repeat(1400)),
    kAssistant(5, '回答二 ' + '丁'.repeat(1400)),
    kUser(6, '请保持简洁'),
  ]
}

describe('#43 长度拒绝收紧重试与错误分类', () => {
  it('classifySummaryFailure 归并长度/auth/限流/服务端错误分类', () => {
    assert.equal(host.classifySummaryFailure('压缩摘要模型调用失败（max-tokens）'), 'max_tokens')
    assert.equal(host.classifySummaryFailure('finish_reason=length'), 'max_tokens')
    assert.equal(host.classifySummaryFailure('模型输出过长：too long'), 'max_tokens')
    assert.equal(host.classifySummaryFailure('context length exceeded'), 'max_tokens')
    assert.equal(host.classifySummaryFailure('max_tokens exceeded'), 'max_tokens')
    assert.equal(host.classifySummaryFailure('429 Too Many Requests'), 'rate_limit')
    assert.equal(host.classifySummaryFailure('rate limit exceeded'), 'rate_limit')
    assert.equal(host.classifySummaryFailure('503 Service Unavailable'), 'server_error')
    assert.equal(host.classifySummaryFailure('500 Internal Server Error'), 'server_error')
    assert.equal(host.classifySummaryFailure('401 Unauthorized: invalid api key'), 'auth_config')
    assert.equal(host.classifySummaryFailure('Authentication failed'), 'auth_config')
  })

  it('callSummaryModelOnce 保留 finish 与错误原因', async () => {
    const selection = { provider: 'p-kernel', model: 'm-kernel', maxTokens: 4096 }
    const maxTokLlm = makeKernelLlm(async () => ({ text: '半截内容', finish: { kind: 'max-tokens' } }))
    const r1 = await host.callSummaryModelOnce({ llm: maxTokLlm, selection, system: 's', user: 'u', timeoutMs: 5000, validateSkeleton: false })
    assert.equal(r1.ok, false)
    assert.equal(r1.category, 'max_tokens')
    assert.equal(r1.finish, 'max-tokens')
    assert.match(r1.reason, /max-tokens/u)

    const rateLlm = makeKernelLlm(async () => ({ text: '半截', finish: { kind: 'error', failure: { message: '429 Too Many Requests' } } }))
    const r2 = await host.callSummaryModelOnce({ llm: rateLlm, selection, system: 's', user: 'u', timeoutMs: 5000, validateSkeleton: false })
    assert.equal(r2.ok, false)
    assert.equal(r2.category, 'rate_limit')
    assert.equal(r2.finish, 'error')
    assert.match(r2.reason, /429/u)

    const okLlm = makeKernelLlm(async () => ({ text: 'ok' }))
    const r3 = await host.callSummaryModelOnce({ llm: okLlm, selection, system: 's', user: 'u', timeoutMs: 5000, validateSkeleton: false })
    assert.equal(r3.ok, true)
    assert.equal(r3.finish, 'stop')
    assert.equal(r3.category, 'ok')
  })

  it('首次长度拒绝 → 收紧输入预算后第二次请求更小且成功', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-len-retry-')
    const llm = makeKernelLlm(async (_options, callIndex) => (callIndex === 0
      ? { text: '半截内容', finish: { kind: 'max-tokens' } }
      : { text: SEVEN_OK }))
    const ctx = makeKernelCtx(llm)
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-len-retry', events: bigEvents(), plan: { shadowedSeqs: [2, 3, 4, 5] }, batchTokens: 2000 })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.markdown, SEVEN_OK)
    assert.equal(res.passes, 1, '重试成功只记一次 pass')
    assert.equal(llm.streamCalls.length, 2, '长度拒绝只重试一次')
    const first = userTextOf(llm.streamCalls[0])
    const second = userTextOf(llm.streamCalls[1])
    const firstBytes = Buffer.byteLength(first, 'utf8')
    const secondBytes = Buffer.byteLength(second, 'utf8')
    assert.ok(secondBytes < firstBytes, `收紧后第二次请求 ${secondBytes}B 应小于第一次 ${firstBytes}B`)
    assert.ok(secondBytes <= Math.floor(2000 * host.SUMMARY_BYTES_PER_TOKEN * host.SUMMARY_TIGHTENED_TARGET_RATIO), '第二次请求应不超过 67.5% 硬上限')
    assert.ok(second.endsWith(host.SUMMARY_TAIL_REMINDER), '重试请求仍以尾提醒结尾')
    assert.ok(second.includes('回答二'), '重试请求仍保留最新 transcript')
  })

  it('第二次仍长度拒绝 → 明确降级原因，只重试一次', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-len-degrade-')
    const llm = makeKernelLlm(async () => ({ text: '半截内容', finish: { kind: 'max-tokens' } }))
    const ctx = makeKernelCtx(llm)
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-len-degrade', events: bigEvents(), plan: { shadowedSeqs: [2, 3, 4, 5] }, batchTokens: 2000 })
    assert.equal(res.ok, false)
    assert.equal(llm.streamCalls.length, 2, '只重试一次')
    assert.ok(Buffer.byteLength(userTextOf(llm.streamCalls[1]), 'utf8') < Buffer.byteLength(userTextOf(llm.streamCalls[0]), 'utf8'))
    assert.match(res.error, /max-tokens/u)
    assert.match(res.error, /收紧/u)
    assert.match(res.error, /重试一次/u)
    assert.match(res.error, /降级/u)
  })

  it('收紧后估算没变小 → 不重发，直接走降级', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-len-same-')
    const llm = makeKernelLlm(async () => ({ text: '半截内容', finish: { kind: 'max-tokens' } }))
    const ctx = makeKernelCtx(llm)
    const events = [kUser(2, '请保持简洁'), kAssistant(3, '好的')]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-len-same', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, false)
    assert.equal(llm.streamCalls.length, 1, '估算没变小不得重发')
    assert.match(res.error, /max-tokens/u)
    assert.match(res.error, /未变小/u)
    assert.match(res.error, /未重发/u)
    assert.match(res.error, /降级/u)
  })

  it('auth / 限流 / 服务端错误不重试不降级，直接失败并显示原因', async (t) => {
    const cases = [
      ['auth', async () => { throw new Error('401 Unauthorized: invalid api key') }, /401|Unauthorized|invalid api key/u],
      ['rate-limit', async () => ({ text: '半截', finish: { kind: 'error', failure: { message: '429 Too Many Requests: rate limit exceeded' } } }), /429|rate limit|Too Many/u],
      ['server', async () => ({ text: '半截', finish: { kind: 'error', failure: { message: '503 Service Unavailable: upstream server error' } } }), /503|Service Unavailable|server error/u],
    ]
    for (const [name, onCall, pattern] of cases) {
      const dataDir = await makeDataDir(t, `kt-kernel-len-${name}-`)
      const llm = makeKernelLlm(onCall)
      const ctx = makeKernelCtx(llm)
      const res = await runProgressSummary({ ctx, dataDir, sessionId: `sess-len-${name}`, events: bigEvents(), plan: { shadowedSeqs: [2, 3, 4, 5] }, batchTokens: 2000 })
      assert.equal(res.ok, false, name)
      assert.equal(llm.streamCalls.length, 1, `${name}: 不重试`)
      assert.match(res.error, pattern, name)
      assert.equal(/收紧|降级/u.test(res.error), false, `${name}: 不降级`)
    }
  })
})

describe('#51 trimTranscriptToBytes 省略标记五项要素与极小预算保护', () => {
  const trim = host.trimTranscriptToBytes
  const bytesOf = text => Buffer.byteLength(text, 'utf8')
  const oldBlock = `〔seq:1〕\n${'OLD-CONTENT-'.repeat(30)}`
  const newestBlock = `〔seq:2〕\n${'NEW-CONTENT-'.repeat(20)}`
  const oldBytes = bytesOf(oldBlock)
  const newestBytes = bytesOf(newestBlock)
  const transcript = `${oldBlock}\n\n${newestBlock}`
  const MARKER_SHAPE = /〔摘要请求的对话转录已省略：省略 \d+ 字节（范围：[^）]+）；仅在此摘要请求中，原输出完整保存在会话日志，可用 kt_recall 按 seq 回读；禁止对被省略内容计数\/汇总\/推断〕/gu
  const countMarkers = text => (text.match(MARKER_SHAPE) ?? []).length

  it('旧断言调整：极小预算 260B 下优先保完整标记不被截断（可超极小 limit），N 为实际省略字节数', () => {
    const rawBytes = bytesOf(transcript)
    const out = trim(transcript, 260)
    assert.ok(bytesOf(out) > 260, `极小预算下允许超出 260B 以保全完整标记，实际 ${bytesOf(out)}B`)
    assert.equal(countMarkers(out), 1, '返回一条口径完整的省略标记')
    assert.match(out, /仅在此摘要请求中/u, '要素：仅在此摘要请求中')
    assert.match(out, /原输出完整保存在会话日志/u, '要素：原输出完整')
    assert.match(out, /禁止对被省略内容计数\/汇总\/推断/u, '要素：禁止计数/汇总/推断')
    assert.match(out, /kt_recall 按 seq 回读/u, '要素：kt_recall 取回')
    assert.match(out, new RegExp(`省略 ${rawBytes} 字节`, 'u'), '要素：N = 实际省略字节数（全部）')
    assert.match(out, /范围：[^）]*〔seq:1〕–〔seq:2〕/u, '要素：省略范围')
    assert.ok(out.endsWith('〕'), '标记完整未截断')
    assert.ok(!out.includes('OLD-CONTENT-') && !out.includes('NEW-CONTENT-'), '极小预算不保留正文')
  })

  it('单块超限：正常预算保留尾部 + 头部省略标记且 ≤ maxBytes，N 为真实移除字节数', () => {
    const longBlock = `〔seq:2〕\n${'NEW-CONTENT-'.repeat(60)}`
    const longBytes = bytesOf(longBlock)
    const limit = 500
    const out = trim(longBlock, limit)
    assert.ok(bytesOf(out) <= limit, `结果必须 ≤${limit}B，实际 ${bytesOf(out)}B`)
    assert.equal(countMarkers(out), 1, '头部省略标记口径完整')
    assert.ok(out.startsWith('〔摘要请求的对话转录已省略：'), '省略标记在保留正文之前')
    const keptTail = out.slice(out.indexOf('\n\n') + 2)
    assert.ok(keptTail.length > 0 && keptTail.length < longBlock.length, '保留部分正文')
    assert.ok(longBlock.endsWith(keptTail), '#51 返工：保留的是最新块尾部（从头部裁）')
    assert.ok(keptTail.includes('NEW-CONTENT-'), '尾部仍含最新内容')
    const omitted = longBytes - bytesOf(keptTail)
    assert.ok(omitted > 0)
    assert.ok(out.includes(`省略 ${omitted} 字节`), `N 应为真实截断字节数 ${omitted}`)
    assert.match(out, /范围：[^）]*〔seq:2〕头部/u)
  })

  it('单块超限且极小预算：返回完整尾部标记（不截断标记），N 为实际省略字节数', () => {
    const out = trim(newestBlock, 5)
    assert.ok(bytesOf(out) > 5, '极小预算下允许超出 5B 以保全完整标记')
    assert.equal(countMarkers(out), 1)
    assert.ok(out.endsWith('〕'))
    assert.ok(out.includes(`省略 ${newestBytes} 字节`), 'N = 整块实际省略字节数')
    assert.match(out, /范围：[^）]*〔seq:2〕/u)
  })

  it('丢弃旧块 + 正常预算：旧块标记含真实省略字节数/范围，结果 ≤ maxBytes，旧块内容不在', () => {
    const limit = 600
    const out = trim(transcript, limit)
    assert.ok(bytesOf(out) <= limit, `结果必须 ≤${limit}B，实际 ${bytesOf(out)}B`)
    assert.equal(countMarkers(out), 1, '只丢旧块且最新块完整时一条标记')
    assert.ok(out.includes(`省略 ${oldBytes + 2} 字节`), `N 应为 raw − 保留正文 = 旧块 ${oldBytes}B + 分隔符 2B = ${oldBytes + 2}B`)
    assert.match(out, /范围：较早 1 条：[^）]*〔seq:1〕/u)
    assert.ok(out.includes('〔seq:2〕') && out.includes(newestBlock), '最新块完整保留')
    assert.ok(!out.includes('OLD-CONTENT-'), '旧块内容不应出现')
  })

  it('丢弃旧块且最新块需截断头部：单条标记写清旧块与最新块头部，保留最新块尾部，N = raw − 保留正文且 ≤ maxBytes', () => {
    const longNewest = `〔seq:2〕\n${'NEW-CONTENT-'.repeat(60)}`
    const raw = `${oldBlock}\n\n${longNewest}`
    const rawBytes = bytesOf(raw)
    const limit = 850
    const out = trim(raw, limit)
    assert.ok(bytesOf(out) <= limit, `结果必须 ≤${limit}B，实际 ${bytesOf(out)}B`)
    assert.equal(countMarkers(out), 1, '一条完整标记覆盖旧块与最新块被裁头部')
    assert.ok(out.includes('NEW-CONTENT-'), '保留最新块尾部内容')
    assert.ok(!out.includes('OLD-CONTENT-'))
    const keptTail = out.slice(out.indexOf('\n\n') + 2)
    assert.ok(longNewest.endsWith(keptTail), '#51 返工：保留的是最新块的尾部（从头部裁）')
    assert.ok(keptTail.length < longNewest.length, '最新块头部被裁掉一部分')
    const omitted = rawBytes - bytesOf(keptTail)
    assert.ok(omitted > 0, `前提：有内容被移除（保留 ${bytesOf(keptTail)}B / raw ${rawBytes}B）`)
    assert.ok(out.includes(`省略 ${omitted} 字节`), `N 应为 raw − 保留正文 = ${omitted}`)
    assert.match(out, /范围：[^）]*较早 1 条：[^）]*〔seq:1〕[^）]*〔seq:2〕头部/u)
  })

  it('#51 返工：3 块 A/B/C、limit=620（及 530–625 区间）优先保留最新 seq3 正文，整块丢弃最旧 seq1/seq2，单条标记 N 与实际移除一致', () => {
    const mk = (seq, ch, len) => `〔seq:${seq}〕\n${ch.repeat(len)}`
    const blockA = mk(1, 'A', 294)
    const blockB = mk(2, 'B', 294)
    const blockC = mk(3, 'C', 54)
    const raw = `${blockA}\n\n${blockB}\n\n${blockC}`
    const rawBytes = bytesOf(raw)
    assert.equal(rawBytes, 682, '前提：复现构造 raw=682B')
    for (const limit of [530, 560, 590, 620, 625]) {
      const out = trim(raw, limit)
      assert.ok(bytesOf(out) <= limit, `limit=${limit}：结果必须 ≤${limit}B，实际 ${bytesOf(out)}B`)
      assert.equal(countMarkers(out), 1, `limit=${limit}：单条完整省略标记`)
      assert.ok(out.includes('CCC'), `limit=${limit}：保留最新块 seq3 正文`)
      assert.ok(!out.includes('AAA') && !out.includes('BBB'), `limit=${limit}：被整块丢弃的 seq1/seq2 正文不在输出中`)
      assert.ok(out.endsWith(blockC), `limit=${limit}：完整保留最新块 seq3`)
      const kept = out.slice(out.indexOf('\n\n') + 2)
      const removed = rawBytes - bytesOf(kept)
      assert.equal(removed, 616, 'N = 682B raw − 66B 保留正文')
      assert.ok(out.includes(`省略 ${removed} 字节`), `limit=${limit}：N 精确等于实际移除字节数`)
      assert.match(out, /范围：较早 2 条：[^）]*〔seq:1〕–〔seq:2〕/u, '范围指向实际整块丢弃的 seq1/seq2')
      assert.ok(!out.includes('尾部'), `limit=${limit}：不出现与事实不符的尾部标记`)
    }
  })

  it('#51 返工：多块被整块丢弃时 N 含块间 \\n\\n 分隔符，精确等于 raw − 保留正文', () => {
    const mk = (seq, ch, len) => `〔seq:${seq}〕\n${ch.repeat(len)}`
    const block1 = mk(1, 'X', 282)
    const block2 = mk(2, 'Y', 282)
    const block3 = mk(3, 'Z', 30)
    const raw = `${block1}\n\n${block2}\n\n${block3}`
    const rawBytes = bytesOf(raw)
    assert.equal(rawBytes, 634, '前提：294B + 2B + 294B + 2B + 42B')
    const out = trim(raw, 320)
    assert.ok(bytesOf(out) <= 320, `结果必须 ≤320B，实际 ${bytesOf(out)}B`)
    assert.equal(countMarkers(out), 1)
    assert.ok(out.endsWith(block3), '保留最新块 seq3')
    assert.ok(!out.includes('XXX') && !out.includes('YYY'), '旧块 seq1/seq2 整块被丢弃')
    const kept = out.slice(out.indexOf('\n\n') + 2)
    const removed = rawBytes - bytesOf(kept)
    assert.equal(removed, 592, '两块正文 294+294 + 两处分隔符 2+2 = 592（raw 634 − 保留 42）')
    assert.ok(out.includes(`省略 ${removed} 字节`), 'N 精确等于 raw − 保留正文（含被移除的分隔符）')
    assert.ok(!out.includes('省略 588 字节'), '不能漏算块间/边界分隔符')
    assert.match(out, /范围：较早 2 条：[^）]*〔seq:1〕–〔seq:2〕/u)
  })
})

describe('#8 短回复不劫持语言锚点', () => {
  const ZH = '请把压缩摘要改写成中文，保留所有技术标识符和文件路径不变。'
  const EN = 'Please rewrite the compaction summary in English and keep all technical identifiers unchanged.'
  it('中文历史 + 最新 continue → 锚点为中文；英文历史 + continue → 英文；全部过短 → 回退最新', () => {
    assert.equal(host.languageAnchorOf([kUser(1, ZH), kAssistant(2, '好的'), kUser(3, 'continue')]), ZH)
    assert.equal(host.languageAnchorOf([kUser(1, EN), kAssistant(2, 'OK'), kUser(3, 'continue')]), EN)
    assert.equal(host.languageAnchorTextOf([kUser(1, 'ok'), kAssistant(2, 'x'), kUser(3, 'go on')]), 'go on')
    assert.equal(host.languageAnchorTextOf([kUser(1, ZH), kUser(3, 'ok'), kUser(4, 'continue')]), ZH, '向前回看最近足够长的用户消息')
  })
  it('中文会话 + 最新 continue 的中文摘要不触发翻译（只 1 次模型调用）', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-short-reply-anchor-')
    const events = [kUser(2, ZH), kAssistant(3, '已完成修改并运行测试。'), kUser(4, 'continue')]
    const llm = makeKernelLlm(() => ({ text: SEVEN_MD }))
    const ctx = makeKernelCtx(llm)
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-short-reply', events, plan: { shadowedSeqs: [2, 3, 4] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(llm.streamCalls.length, 1, '不应触发翻译二次调用')
    assert.match(userTextOf(llm.streamCalls[0]), /Language anchor[\s\S]*请把压缩摘要改写成中文/u)
  })
})

describe('#39 请求预算不足时明确失败，不发超预算请求', () => {
  it('overhead ≥ byteBudget：不调用模型，返回含原因的 budget_insufficient 失败', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-budget-fail-')
    const events = [kUser(2, '请把摘要写完整'), kAssistant(3, '好的')]
    const llm = makeKernelLlm(() => ({ text: SEVEN_MD }))
    const ctx = makeKernelCtx(llm)
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-budget-fail', events, plan: { shadowedSeqs: [2, 3] }, modelContextWindow: 200 })
    assert.equal(res.ok, false)
    assert.equal(res.category, 'budget_insufficient')
    assert.match(res.error, /固定开销|字节预算|budget/iu)
    assert.equal(llm.streamCalls.length, 0, '预算不足不得发出超预算请求')
  })
})

describe('#49 语言锚点只看 surface：被回滚的中文用户消息不作锚点', () => {
  const EN = 'Please fix the three compaction issues and report the exact verification evidence.'
  const ZH = '请把压缩摘要改写成中文，保留所有技术标识符和文件路径不变。'
  const rewindMarker = (seq, startSeq, endSeq) => ({
    type: 'user/message', seq, surfaceOp: { op: 'replace', startSeq, endSeq },
    data: { role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: 'plugin:kt-rewind' } },
  })
  it('中文用户消息被回滚、surface 仅英文用户 → 锚点为英文（不再锚中文）', () => {
    const events = [
      { ...kUser(1, EN), surfaceOp: 'append' },
      { ...kAssistant(2, 'Working on it.'), surfaceOp: 'append' },
      { ...kUser(3, ZH), surfaceOp: 'append' },
      rewindMarker(4, 3, 3),
    ]
    assert.equal(host.languageAnchorTextOf(events), EN)
    assert.equal(host.languageAnchorOf(events), EN)
  })
  it('正常 surface（中文用户消息仍在 surface 上）锚点仍为中文；无 surface 信息的历史调用回退全量', () => {
    const visible = [
      { ...kUser(1, EN), surfaceOp: 'append' },
      { ...kAssistant(2, 'Working on it.'), surfaceOp: 'append' },
      { ...kUser(3, ZH), surfaceOp: 'append' },
    ]
    assert.equal(host.languageAnchorOf(visible), ZH)
    assert.equal(host.languageAnchorOf([kUser(1, EN), kAssistant(2, 'Working on it.'), kUser(3, ZH)]), ZH)
  })
})

describe('#40 翻译只做一次且低 effort', () => {
  const ZH_ANCHOR = '请把压缩摘要改写成中文，保留所有技术标识符和文件路径不变。'
  const EN_MD = [
    '## Task Overview', '- Implement X', '',
    '## Progress', '### Done', '- Completed analysis', '### In Progress', '- Coding', '### Blocked', 'None.', '',
    '## 技术约束与决策', '- Chose option A', '',
    '## Errors & Fixes', '- Fixed compile error', '',
    '## Active Context', '- src/x.ts', '',
    '## Next Steps', '- Lead dispatches member A', '',
    '## Commitments & Constraints', '- User prefers concise',
  ].join('\n')
  const isTranslation = (call) => String(call.system ?? '').includes('translation-only')
  it('单批语言不匹配：摘要 1 次 + 翻译 1 次，翻译调用带 reasoningEffort=low 与 maxTokens=2048', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-translate-single-')
    const events = [kUser(2, ZH_ANCHOR), kAssistant(3, '已完成修改并运行测试。')]
    const llm = makeKernelLlm(() => ({ text: EN_MD }))
    const res = await runProgressSummary({ ctx: makeKernelCtx(llm), dataDir, sessionId: 'sess-tr-single', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    const translations = llm.streamCalls.filter(isTranslation)
    assert.equal(translations.length, 1)
    assert.equal(translations[0].reasoningEffort, 'low')
    assert.equal(translations[0].maxTokens, 2048)
    assert.equal(llm.streamCalls.length, 2)
  })
  it('多批语言不匹配：所有批次合并完成后只翻译 1 次', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-translate-multi-')
    const events = [
      kUser(2, `${ZH_ANCHOR}${'细节说明'.repeat(1500)}`),
      kAssistant(3, 'worked '.repeat(2500)),
    ]
    const llm = makeKernelLlm(() => ({ text: EN_MD }))
    const res = await runProgressSummary({ ctx: makeKernelCtx(llm), dataDir, sessionId: 'sess-tr-multi', events, plan: { shadowedSeqs: [2, 3] }, batchTokens: 2000 })
    assert.equal(res.ok, true, res.error)
    assert.ok(res.passes >= 2, `应拆成多批，实际 passes=${res.passes}`)
    const translations = llm.streamCalls.filter(isTranslation)
    assert.equal(translations.length, 1, '多批只翻译一次')
    assert.equal(translations[0].reasoningEffort, 'low')
    assert.equal(llm.streamCalls.length, res.passes + 1)
  })
})
