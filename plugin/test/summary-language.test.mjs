// test/summary-language.test.mjs — #40 摘要语言机械检测与翻译兜底（纯函数 + 内核接线）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { runProgressSummary } from '../lib/compaction-host.mjs'
import {
  detectPrimaryScript,
  scriptShare,
  isSummaryLanguageMismatch,
  stripNonProse,
  buildSummaryTranslationPrompt,
} from '../lib/summary-language.mjs'

const EN_SEVEN = [
  '## Task Overview', '- Implement the login page and keep constraints', '',
  '## Progress', '### Done', '- Finished the analysis', '### In Progress', '- Writing the login form', '### Blocked', 'None.', '',
  '## 技术约束与决策', '- Chose option A because it is simpler', '',
  '## Errors & Fixes', '- Fixed the import error in the router', '',
  '## Active Context', '- Working in src/login.tsx on branch feature-login', '',
  '## Next Steps', '- Lead dispatches member A via send_message to finish tests', '',
  '## Commitments & Constraints', '- User prefers concise answers (user: "Keep the summary concise please")',
].join('\n')

const ZH_SEVEN = [
  '## Task Overview', '- 实现登录页并保留约束', '',
  '## Progress', '### Done', '- 已完成分析', '### In Progress', '- 正在编写登录表单', '### Blocked', 'None.', '',
  '## 技术约束与决策', '- 选择方案 A，因为更简单', '',
  '## Errors & Fixes', '- 修复了路由中的导入错误', '',
  '## Active Context', '- 正在 feature-login 分支处理 src/login.tsx', '',
  '## Next Steps', '- 主 Agent 通过 send_message 派成员 A 完成测试', '',
  '## Commitments & Constraints', '- 用户偏好简洁回答 (user: "请把摘要写得简洁")',
].join('\n')

/** EN_SEVEN 的英文承诺引文不在中文会话来源池里 → #35 过滤后删空写 - none。 */
const EN_FILTERED = EN_SEVEN.replace('- User prefers concise answers (user: "Keep the summary concise please")', '- none')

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

function makeKernelCtx(llm, { defaultModel = { provider: 'p-kernel', model: 'm-kernel' } } = {}) {
  return {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') return { currentSelection: () => defaultModel }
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

async function makeDataDir(t, prefix) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  return dataDir
}

const userTextOf = options => options.messages.at(-1).content[0].text

describe('#40 语言机械检测纯函数', () => {
  it('CJK 按字、字母按词，剔除代码段/行内代码/引用/路径与标题行', () => {
    const prose = stripNonProse([
      '## Task Overview',
      '请改 `renderEvidenceView` 和 src/foo/bar.mjs，保留 "verbatim english quote" 原文',
      '```js',
      'const veryLongEnglishIdentifier = 12345',
      '```',
      '> quoted english line here',
    ].join('\n'))
    assert.equal(prose.includes('renderEvidenceView'), false)
    assert.equal(prose.includes('src/foo/bar.mjs'), false)
    assert.equal(prose.includes('verbatim english quote'), false)
    assert.equal(prose.includes('veryLongEnglishIdentifier'), false)
    assert.equal(prose.includes('Task Overview'), false)
    assert.equal(detectPrimaryScript('请改 renderEvidenceView 和 src/foo/bar.mjs，保留 "verbatim english quote" 原文'), 'cjk')
    assert.equal(detectPrimaryScript('Please fix the bug in src/x.ts and write a summary'), 'latin')
    assert.equal(detectPrimaryScript('12345 !!! ---'), null)
  })

  it('用户某文字≥30% 定调，摘要<15% 判不匹配（边界 0.15 不算不匹配）', () => {
    // 4 CJK 字 + 1 英文词 → CJK 占 0.8
    assert.equal(scriptShare('中文测试 word', 'cjk'), 0.8)
    assert.equal(detectPrimaryScript('中文测试 word'), 'cjk')
    assert.equal(detectPrimaryScript('这是一段中文说明 Please keep it'), 'cjk')
    const atThreshold = `${'中'.repeat(15)} ${'word '.repeat(85)}`
    assert.equal(scriptShare(atThreshold, 'cjk'), 0.15)
    assert.equal(isSummaryLanguageMismatch('请用中文写摘要', atThreshold), false)
    const belowThreshold = `${'中'.repeat(14)} ${'word '.repeat(86)}`
    assert.equal(isSummaryLanguageMismatch('请用中文写摘要', belowThreshold), true)
    assert.equal(isSummaryLanguageMismatch('请用中文写摘要', EN_SEVEN), true)
    assert.equal(isSummaryLanguageMismatch('请用中文写摘要', ZH_SEVEN), false)
    assert.equal(isSummaryLanguageMismatch('Please write the summary in English', ZH_SEVEN), true)
    assert.equal(isSummaryLanguageMismatch('Please write the summary in English', EN_SEVEN), false)
    assert.equal(isSummaryLanguageMismatch('12345', ZH_SEVEN), false, '用户语言不可判定时不做翻译')
  })

  it('翻译提示词按用户主语言决定目标语言：cjk→中文，latin→English，默认参数向后兼容 cjk', () => {
    const zhDefault = buildSummaryTranslationPrompt(EN_SEVEN)
    assert.match(zhDefault.system, /Chinese/u)
    assert.equal(/into English/u.test(zhDefault.system), false)
    const zhExplicit = buildSummaryTranslationPrompt(EN_SEVEN, 'cjk')
    assert.match(zhExplicit.system, /Chinese/u)
    const en = buildSummaryTranslationPrompt(ZH_SEVEN, 'latin')
    assert.match(en.system, /English/u)
    assert.equal(/Chinese/u.test(en.system), false, '英文目标不得仍要求译成中文')
    assert.ok(en.user.includes(ZH_SEVEN))
  })

  it('翻译提示词要求标题/数字/引文/路径原样并只输出译文', () => {
    const prompt = buildSummaryTranslationPrompt(EN_SEVEN)
    assert.ok(prompt.system.includes('translation'))
    assert.match(prompt.system, /headings/iu)
    assert.match(prompt.system, /numbers/iu)
    assert.match(prompt.system, /quotes/iu)
    assert.match(prompt.system, /paths/iu)
    assert.ok(prompt.user.includes(EN_SEVEN))
  })
})

describe('#40 内核语言不匹配翻译兜底（fake llm）', () => {
  it('摘要语言与用户不一致 → 只追加一次低 effort 翻译调用并返回译文', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-lang-translate-')
    const llm = makeKernelLlm(async (_options, callIndex) => ({ text: callIndex === 0 ? EN_SEVEN : ZH_SEVEN }))
    const ctx = makeKernelCtx(llm)
    const events = [
      kUser(2, '请实现登录页并写摘要，保留约束。请把摘要写得简洁'),
      kAssistant(3, 'TRANSCRIPT_ONLY_SECRET 好的，开始实现'),
      kUser(4, '继续'),
    ]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-lang-1', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.markdown, ZH_SEVEN, '返回译文')
    assert.equal(res.passes, 1, '翻译不增加摘要 passes')
    assert.equal(llm.streamCalls.length, 2, '错误语言只触发一次翻译调用')
    const [first, second] = llm.streamCalls
    assert.equal(second.maxTokens, 2048, '翻译调用使用更低输出上限（低 effort）')
    assert.ok(second.maxTokens <= first.maxTokens)
    const trPrompt = userTextOf(second)
    assert.ok(trPrompt.includes(EN_SEVEN), '翻译输入只含原摘要')
    assert.equal(trPrompt.includes('TRANSCRIPT_ONLY_SECRET'), false, '翻译调用不重带 transcript')
    assert.match(second.system, /translation/iu)
  })

  it('翻译输出被整篇代码围栏包裹时剥壳后采用', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-lang-fence-')
    const llm = makeKernelLlm(async (_options, callIndex) => ({ text: callIndex === 0 ? EN_SEVEN : '```markdown\n' + ZH_SEVEN + '\n```' }))
    const ctx = makeKernelCtx(llm)
    const events = [kUser(2, '请实现登录页。请把摘要写得简洁'), kAssistant(3, '好的'), kUser(4, '继续')]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-lang-fence', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.markdown, ZH_SEVEN)
    assert.equal(llm.streamCalls.length, 2)
  })

  it('翻译调用抛错 → 保留原摘要 fail-open，不硬失败', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-lang-throw-')
    const llm = makeKernelLlm(async (_options, callIndex) => {
      if (callIndex === 0) return { text: EN_SEVEN }
      throw new Error('translation service down')
    })
    const ctx = makeKernelCtx(llm)
    const events = [kUser(2, '请实现登录页。请把摘要写得简洁'), kAssistant(3, '好的'), kUser(4, '继续')]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-lang-throw', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.markdown, EN_FILTERED, '翻译失败保留原文（仅经 #35 过滤掉无来源引文条目）')
    assert.equal(llm.streamCalls.length, 2)
  })

  it('翻译复检仍不匹配或骨架损坏 → 保留原摘要 fail-open', async (t) => {
    for (const [name, secondText] of [['still-english', EN_SEVEN], ['broken-skeleton', '## Task Overview\n- still English only']]) {
      const dataDir = await makeDataDir(t, `kt-kernel-lang-${name}-`)
      const llm = makeKernelLlm(async (_options, callIndex) => ({ text: callIndex === 0 ? EN_SEVEN : secondText }))
      const ctx = makeKernelCtx(llm)
      const events = [kUser(2, '请实现登录页。请把摘要写得简洁'), kAssistant(3, '好的'), kUser(4, '继续')]
      const res = await runProgressSummary({ ctx, dataDir, sessionId: `sess-lang-${name}`, events, plan: { shadowedSeqs: [2, 3] } })
      assert.equal(res.ok, true, `${name}: ${res.error}`)
      assert.equal(res.markdown, EN_FILTERED, `${name}: 复检不过保留原文（仅经 #35 过滤掉无来源引文条目）`)
      assert.equal(llm.streamCalls.length, 2, `${name}: 只尝试一次翻译`)
    }
  })

  it('语言一致 → 不追加翻译调用', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-lang-same-')
    const llm = makeKernelLlm(async () => ({ text: ZH_SEVEN }))
    const ctx = makeKernelCtx(llm)
    const events = [kUser(2, '请实现登录页。请把摘要写得简洁'), kAssistant(3, '好的'), kUser(4, '继续')]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-lang-same', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.markdown, ZH_SEVEN)
    assert.equal(llm.streamCalls.length, 1, '语言一致不得追加调用')
  })

  it('英文会话 + 英文摘要 → 不追加翻译调用', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-lang-en-')
    const llm = makeKernelLlm(async () => ({ text: EN_SEVEN }))
    const ctx = makeKernelCtx(llm)
    const events = [kUser(2, 'Implement the login page. Keep the summary concise please'), kAssistant(3, 'Sure, starting now'), kUser(4, 'Continue')]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-lang-en', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.markdown, EN_SEVEN)
    assert.equal(llm.streamCalls.length, 1)
  })

  it('英文用户 + 中文摘要 → 触发一次翻译、提示词要求译成 English、译文被采用', async (t) => {
    const dataDir = await makeDataDir(t, 'kt-kernel-lang-en-reverse-')
    const llm = makeKernelLlm(async (_options, callIndex) => ({ text: callIndex === 0 ? ZH_SEVEN : EN_SEVEN }))
    const ctx = makeKernelCtx(llm)
    const events = [
      kUser(2, 'Implement the login page. Keep the summary concise please'),
      kAssistant(3, 'Sure, starting now'),
      kUser(4, 'Continue'),
    ]
    const res = await runProgressSummary({ ctx, dataDir, sessionId: 'sess-lang-en-reverse', events, plan: { shadowedSeqs: [2, 3] } })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.markdown, EN_SEVEN, '英文用户的中文摘要应译成英文并被采用')
    assert.equal(res.passes, 1, '翻译不增加摘要 passes')
    assert.equal(llm.streamCalls.length, 2, '只追加一次翻译调用')
    const tr = llm.streamCalls[1]
    assert.equal(tr.maxTokens, 2048)
    assert.match(tr.system, /English/u)
    assert.equal(/Chinese/u.test(tr.system), false, '英文方向不得仍要求译成中文')
    assert.ok(userTextOf(tr).includes(ZH_SEVEN), '翻译输入只含原摘要')
  })
})
