// test/compaction-host.test.mjs — 压缩摘要宿主集成：共享内核 runProgressSummary、旧接口兼容包装与 /kt-rewind compact 命令。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { executeCommand, mountPlugin, runTurn } from './helpers/ctx-harness.mjs'
import {
  COMPACTION_PRESERVE_FILENAME,
  buildEngineCompactionInstruction,
  condenseToolOutputForCtx,
  runProgressSummary,
  summarizeEngineWithGuide,
} from '../lib/compaction-host.mjs'
import { SUMMARY_SECTION_HEADINGS } from '../lib/compaction.mjs'

const SEVEN_MD = [
  '## Task Overview', '- 实现 X', '',
  '## Progress', '### Done', '- 完成分析', '### In Progress', '- 编码', '### Blocked', 'None.', '',
  '## 技术约束与决策', '- 选方案 A', '',
  '## Errors & Fixes', '- 曾遇到编译错误，修正导入', '',
  '## Active Context', '- src/x.ts', '',
  '## Next Steps', '- 主 Agent 用 send_message 派成员 A 实现', '',
  '## Commitments & Constraints', '- 用户偏好简洁',
].join('\n')

/** #35 Commitments 机械过滤：SEVEN_MD 的旧格式无引文条目会被删空写 - none。 */
const afterCommitmentsFilter = md => md.replace('- 用户偏好简洁', '- none')
const DOC = SEVEN_MD
const sevenWith = tag => SEVEN_MD.replace('- 实现 X', `- ${tag}`)

function makeLlm(options = {}) {
  const llm = {
    calls: [],
    async prepareCall(config) {
      this.calls.push({ kind: 'prepareCall', config })
      if (options.prepareFail === true) throw new Error('llm down')
      return {
        config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
        stream: (streamOptions) => (async function* () {
          llm.calls.push({ kind: 'stream', options: streamOptions })
          if (typeof options.onStream === 'function') await options.onStream()
          const text = options.text ?? DOC
          if (text !== '') {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          }
          yield { type: 'finish', reason: options.finishReason ?? { kind: 'stop' } }
        })(),
      }
    },
  }
  return llm
}

async function makeApp(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-host-'))
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  const llm = makeLlm(options)
  const agentDefaultModel = { currentSelection: () => (options.defaultModel ?? { provider: 'test-provider', model: 'test-model' }) }
  const tools = { registrations: [], register(tool) { this.registrations.push(tool); return () => {} } }
  const app = await mountPlugin({
    config: {
      dataDir,
      compactReplaceNative: false,
      precompactBackground: false,
      compactKeepTokens: options.compactKeepTokens ?? 2000,
      compactSummaryBatchTokens: options.compactSummaryBatchTokens ?? 10000,
    },
    services: { llm, agentDefaultModel, tools },
  })
  t.after(() => app.dispose())
  return { app, llm, tools, dataDir }
}

/**
 * 4 轮对话：每轮约 3000 token，配 compactKeepTokens=2000 时尾部保留最后一整轮，前 3 轮被压缩。
 */
function runFourTurns(app) {
  const t1 = runTurn(app.session, {
    turn: 1, includeSystem: true,
    userText: '第一轮暗号 alpha：实现 X，不要改 Y\n' + '甲'.repeat(6000),
    assistantText: '先看文件\n' + '乙'.repeat(3000),
    toolTexts: ['文件内容 gamma：export const x = 1\n' + 'T'.repeat(6000)],
  })
  const t2 = runTurn(app.session, { turn: 2, userText: '第二轮暗号 beta：约束是版本 1.2.3\n' + '丙'.repeat(6000), assistantText: '已记住第二轮\n' + '丁'.repeat(3000) })
  const t3 = runTurn(app.session, { turn: 3, userText: '第三轮暗号 delta：继续\n' + '戊'.repeat(6000), assistantText: '第三轮回复\n' + '己'.repeat(3000) })
  const t4 = runTurn(app.session, { turn: 4, userText: '第四轮暗号 epsilon：收尾\n' + '庚'.repeat(6000), assistantText: '第四轮回复\n' + '辛'.repeat(3000) })
  return { t1, t2, t3, t4 }
}

function visibleText(session) {
  return session.deriveMessages()
    .map(message => message.content.filter(block => block.type === 'text').map(block => block.text).join(' '))
    .join('\n')
}

describe('/kt-rewind compact（共享内核端到端稳定契约）', () => {
  it('空闲时生成进度摘要并经 <compacted-summary> 替换较早历史：保留尾部轮次、kt_recall 可取回原文、undo 可恢复', async (t) => {
    const { app, llm, tools } = await makeApp(t)
    const { t1 } = runFourTurns(app)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact 保留所有约束与文件路径')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已压缩 \d+ 个节点/u)
    assert.match(result.text, /交接文档/u)

    // 压缩产生的模型请求：不声明 tools，走 compaction purpose，正文为 7 段进度模板
    const streamCalls = llm.calls.filter(call => call.kind === 'stream')
    assert.ok(streamCalls.length >= 1)
    const streamOptions = streamCalls[0].options
    assert.equal(streamOptions.tools, undefined)
    assert.equal(streamOptions.purpose, 'compaction')
    assert.match(streamOptions.system, /^# Context Compaction Handoff Guide/u)
    assert.match(streamOptions.system, /OUTPUT REQUIREMENTS: Output ONLY the Markdown/u)
    assert.match(streamOptions.system, /## Task Overview/u)
    assert.match(streamOptions.system, /## Next Steps/u)
    assert.match(streamOptions.system, /DO NOT restate rules from AGENTS\.md/u)
    const promptText = streamOptions.messages.at(-1).content[0].text
    assert.match(promptText, /保留所有约束与文件路径/u)
    assert.match(promptText, new RegExp(`〔seq:${t1.userEvent.seq}〕 \\[User\\] 第一轮暗号 alpha`))
    assert.match(promptText, /文件内容 gamma/u)

    const derivedTexts = app.session.deriveMessages()
      .map(message => message.content.filter(block => block.type === 'text').map(block => block.text).join(' '))
    const compactIdx = derivedTexts.findIndex(text => text.includes('<compacted-summary>'))
    assert.ok(compactIdx >= 0, '生成了 <compacted-summary> 替换文档')
    assert.ok(derivedTexts[compactIdx].includes('context-compaction handoff document generated by /kt-rewind compact'))
    assert.ok(derivedTexts[compactIdx].includes('</compacted-summary>'))
    assert.match(derivedTexts[compactIdx], /## Task Overview\n- 实现 X/u)
    // 外层 Lead 拼接的用户硬规则原话区保留在 <compacted-summary> 内，旧原文不再作为独立消息出现
    assert.ok(derivedTexts[compactIdx].includes('<user-hard-rules>'), '硬规则区由外层代码拼入')
    const retainedTexts = derivedTexts.slice(compactIdx + 1).join('\n')
    assert.match(retainedTexts, /第四轮暗号 epsilon/u, '最近一轮原文保留')
    for (const gone of ['第一轮暗号 alpha', '第二轮暗号 beta', '第三轮暗号 delta', '文件内容 gamma']) {
      assert.equal(retainedTexts.includes(gone), false, `${gone} should be shadowed from retained messages`)
    }

    // 归档记录
    const index = JSON.parse(await fs.readFile(path.join(app.dataDir, 'archive', 'index.json'), 'utf8'))
    assert.equal(index.entries.length, 1)
    assert.equal(index.entries[0].kind, 'compact')
    assert.equal(index.entries[0].startSeq, t1.userEvent.seq)

    // kt_recall 与命令 recall 取回被隐藏证据
    const recallTool = tools.registrations.find(item => item.name === 'kt_recall')
    assert.ok(recallTool !== undefined)
    const toolByQuery = await recallTool.execute({ query: '文件内容 gamma' }, { agent: app.agent })
    assert.equal(toolByQuery.total, 1)
    assert.match(toolByQuery.text, /文件内容 gamma/u)
    const bySeq = await executeCommand(app.root, app.agent, `/kt-rewind recall ${t1.userEvent.seq}`)
    assert.equal(bySeq.kind, 'success', bySeq.text)
    assert.match(bySeq.text, /第一轮暗号 alpha/u)

    // undo 撤销压缩
    const undo = await executeCommand(app.root, app.agent, '/kt-rewind undo')
    assert.equal(undo.kind, 'success', undo.text)
    const restored = visibleText(app.session)
    assert.match(restored, /第一轮暗号 alpha/u)
    assert.match(restored, /文件内容 gamma/u)
    assert.equal(restored.includes('<compacted-summary>'), false)
  })

  it('连续两次手动 compact：第二次合并旧摘要与新中间轮次，最终只有一个 <compacted-summary> 外层标签且不报错', async (t) => {
    const { app, llm } = await makeApp(t)
    runFourTurns(app)
    const first = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(first.kind, 'success', first.text)

    runTurn(app.session, { turn: 5, userText: '第五轮新增暗号 theta\n' + '壬'.repeat(6000), assistantText: '第五轮回答\n' + '癸'.repeat(3000) })
    runTurn(app.session, { turn: 6, userText: '第六轮最新暗号 omega\n' + '子'.repeat(6000), assistantText: '第六轮回答\n' + '丑'.repeat(3000) })

    const second = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(second.kind, 'success', second.text)
    const texts = app.session.deriveMessages().map(m => m.content.filter(b => b.type === 'text').map(b => b.text).join(' '))
    const compactText = texts.find(text => text.includes('<compacted-summary>'))
    assert.ok(compactText, '仍有 <compacted-summary> 文档')
    assert.equal(compactText.split('<compacted-summary>').length - 1, 1, '只包一层 <compacted-summary>')
    const retained = texts.slice(texts.indexOf(compactText) + 1).join('\n')
    assert.match(retained, /第六轮最新暗号 omega/u)
    assert.equal(retained.includes('第五轮新增暗号 theta'), false, '第 5 轮已被第二次压缩合并')
    const secondRunUsers = llm.calls.filter(c => c.kind === 'stream').at(-1).options.messages.at(-1).content[0].text
    assert.ok(secondRunUsers.includes('<previous-summary>'), '第二次压缩走 update 合并上一轮摘要')
  })

  it('历史不足/模型失败/空摘要都拒绝且不修改会话', async (t) => {
    const { app } = await makeApp(t, { prepareFail: true })
    runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
    const before = visibleText(app.session)
    const tooShort = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(tooShort.kind, 'error')
    assert.match(tooShort.text, /没有更早的历史可压缩/u)
    assert.deepEqual(visibleText(app.session), before)

    runFourTurns(app)
    const beforeFail = visibleText(app.session)
    const failed = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(failed.kind, 'error')
    assert.match(failed.text, /llm down/u)
    assert.match(failed.text, /未修改会话/u)
    assert.deepEqual(visibleText(app.session), beforeFail)

    const empty = await makeApp(t, { text: '   ' })
    runFourTurns(empty.app)
    const beforeEmpty = visibleText(empty.app.session)
    const emptyResult = await executeCommand(empty.app.root, empty.app.agent, '/kt-rewind compact')
    assert.equal(emptyResult.kind, 'error')
    assert.match(emptyResult.text, /空/u)
    assert.match(emptyResult.text, /未修改会话/u)
    assert.equal(visibleText(empty.app.session), beforeEmpty)
  })

  it('自定义保留要求文档（<dataDir>/compaction-preserve.md）作为指南附加要求传给摘要模型', async (t) => {
    const { app, llm, dataDir } = await makeApp(t)
    await fs.writeFile(path.join(dataDir, COMPACTION_PRESERVE_FILENAME), '必须原样保留：\n- 暗号 KEEP-42\n- 文件 src/magic.ts\n', 'utf8')
    runFourTurns(app)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(result.kind, 'success', result.text)
    const system = llm.calls.find(call => call.kind === 'stream').options.system
    assert.match(system, /^# Context Compaction Handoff Guide/u)
    assert.match(system, /User-Defined Preservation Requirements/u)
    assert.match(system, /暗号 KEEP-42/u)
    assert.match(system, /src\/magic\.ts/u)
  })

  it('生成期间会话可见区间变化 → 拒绝应用旧摘要', async (t) => {
    let appendDuring
    const { app } = await makeApp(t, {
      onStream: async () => {
        if (appendDuring) { const fn = appendDuring; appendDuring = null; fn() }
      },
    })
    runFourTurns(app)
    appendDuring = () => {
      runTurn(app.session, { turn: 5, userText: '第五轮新消息\n' + '壬'.repeat(6000), assistantText: '第五轮回复\n' + '癸'.repeat(3000) })
    }
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /生成交接文档期间会话/u)
    assert.match(result.text, /未修改会话/u)
    const joined = visibleText(app.session)
    assert.match(joined, /第五轮新消息/u)
    assert.equal(joined.includes('<compacted-summary>'), false)
  })

  it('模型流以 max-tokens 结束即使已有部分文字也拒绝（收紧输入重试一次仍失败），不修改会话', async (t) => {
    const { app, llm } = await makeApp(t, { text: '半篇进度摘要', finishReason: { kind: 'max-tokens' } })
    runFourTurns(app)
    const before = visibleText(app.session)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /max-tokens/u)
    assert.match(result.text, /未修改会话/u)
    assert.equal(llm.calls.filter(call => call.kind === 'stream').length, 2, '首次长度拒绝后按收紧预算重试一次，仍拒绝则失败')
    assert.equal(visibleText(app.session), before)
  })

})

/** runProgressSummary 专用 mock：支持纯 stream 或 prepareCall+stream，记录每次 stream 入参并按回调生成响应。 */
function makeKernelLlm(onCall, { withPrepareCall = false } = {}) {
  const streamCalls = []
  const prepareCalls = []
  const streamImpl = (options) => {
    const callIndex = streamCalls.length
    streamCalls.push(options)
    return (async function* () {
      const result = await onCall(options, callIndex)
      if (result?.hang) {
        await new Promise((resolve) => {
          options.signal?.addEventListener('abort', resolve, { once: true })
        })
        if (options.signal?.aborted) throw options.signal.reason ?? new Error('aborted')
      }
      const text = result?.text ?? DOC
      if (result?.usage) yield { type: 'usage', usage: result.usage }
      if (text !== '') {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      }
      let extraIndex = 10
      for (const block of result?.extraBlocks ?? []) {
        yield { type: 'block-start', index: extraIndex, blockType: block.type }
        yield { type: 'block-end', index: extraIndex, block }
        extraIndex += 1
      }
      yield { type: 'finish', reason: result?.finish ?? { kind: 'stop' } }
    })()
  }
  const llm = { streamCalls, prepareCalls }
  if (withPrepareCall) {
    llm.prepareCall = async (config) => {
      prepareCalls.push(config)
      return { config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens }, stream: streamImpl }
    }
  } else {
    llm.stream = streamImpl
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
const kAssistant = (seq, text, calls = []) => ({
  type: 'assistant/message', seq,
  data: { message: { role: 'assistant', content: [...(text ? [{ type: 'text', text }] : []), ...calls.map(c => ({ type: 'tool-call', ...c }))], source: { kind: 'model', provider: 'p-kernel', model: 'm-kernel' } } },
})
const kToolResult = (seq, text, callId) => ({
  type: 'tool/result', seq,
  data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [{ type: 'text', text }] } },
})

describe('runProgressSummary（共享进度摘要内核）', () => {
  it('F1: /kt-rewind compact 经 runProgressSummary 调用链把父会话最近消息注入 prompt', async (t) => {
    const { app, llm } = await makeApp(t)
    runFourTurns(app)
    const parentSession = {
      id: 'parent-f1',
      snapshotEvents: () => [
        { seq: 501, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '父会话关键约束：保留 A' }] } } },
      ],
    }
    const sessions = app.root.get('sessions')
    const origGet = sessions.get.bind(sessions)
    sessions.get = id => (id === 'parent-f1' ? parentSession : origGet(id))
    const agent = { id: app.agent.id, session: new Proxy(app.session, {
      get(target, prop, receiver) { return prop === 'header' ? { parentSession: 'parent-f1' } : Reflect.get(target, prop, receiver) },
    }) }
    const result = await executeCommand(app.root, agent, '/kt-rewind compact')
    assert.equal(result.kind, 'success', result.text)
    const streamOptions = llm.calls.filter(call => call.kind === 'stream')[0].options
    const promptText = streamOptions.messages.at(-1).content[0].text
    assert.ok(promptText.includes('<parent-context>'), '手动压缩调用链必须传 session 以注入父上下文')
    assert.ok(promptText.includes('[parent seq:501]'))
  })

  it('/kt-rewind compact 摘要跟随被压缩会话的模型，而不是全局默认模型', async (t) => {
    const { app, llm } = await makeApp(t, { defaultModel: { provider: 'global-p', model: 'global-m' } })
    runFourTurns(app)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(result.kind, 'success', result.text)
    const streamOptions = llm.calls.filter(call => call.kind === 'stream')[0].options
    assert.equal(streamOptions.provider, 'test-provider')
    assert.equal(streamOptions.model, 'test-model')
  })

  it('摘要路由跟随被压缩对话的模型（含推理等级），不落到全局默认模型', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-route-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const convAssistant = seq => ({
      type: 'assistant/message', seq,
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '已处理' }], source: { kind: 'model', provider: 'p-conv', model: 'm-conv', reasoningEffort: 'high' } } },
    })
    for (const engineConfig of [undefined, { maxTokens: 65536 }]) {
      const llm = makeKernelLlm(async () => ({ text: SEVEN_MD }))
      const ctx = makeKernelCtx(llm, { engineConfig })
      const events = [kUser(2, '需求'), convAssistant(3)]
      const res = await runProgressSummary({
        ctx, dataDir, sessionId: 'sess-route-1', events, plan: { shadowedSeqs: [2, 3] },
      })
      assert.equal(res.ok, true, res.error)
      assert.equal(res.provider, 'p-conv')
      assert.equal(res.model, 'm-conv')
      const opt = llm.streamCalls[0]
      assert.equal(opt.provider, 'p-conv')
      assert.equal(opt.model, 'm-conv')
    }
  })

  it('会话内切换模型后，摘要取最近一条 model/selection 而非更早的助手来源', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-switch-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const llm = makeKernelLlm(async () => ({ text: SEVEN_MD }))
    const ctx = makeKernelCtx(llm)
    const events = [
      kUser(2, '需求'),
      { type: 'model/selection', seq: 3, data: { provider: 'p-old', model: 'm-old' } },
      { type: 'assistant/message', seq: 4, data: { message: { role: 'assistant', content: [{ type: 'text', text: '旧模型回复' }], source: { kind: 'model', provider: 'p-old', model: 'm-old' } } } },
      { type: 'model/selection', seq: 5, data: { provider: 'p-new', model: 'm-new' } },
    ]
    const res = await runProgressSummary({
      ctx, dataDir, sessionId: 'sess-switch', events, plan: { shadowedSeqs: [2, 4] },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.provider, 'p-new')
    assert.equal(res.model, 'm-new')
    assert.equal(llm.streamCalls[0].provider, 'p-new')
    assert.equal(llm.streamCalls[0].model, 'm-new')
  })

  it('工具输出压缩跟随会话的模型，不落到全局默认模型', async () => {
    const llm = makeKernelLlm(async () => ({ text: '结论：保留关键路径' }))
    const ctx = makeKernelCtx(llm)
    const session = {
      id: 'sess-condense',
      snapshotEvents: () => [{ type: 'model/selection', seq: 1, data: { provider: 'p-cond', model: 'm-cond' } }],
    }
    const res = await condenseToolOutputForCtx(ctx, { seq: 9, text: '工具输出'.repeat(100), sessionId: 'sess-condense', session, timeoutMs: 5000 })
    assert.equal(res.ok, true, res.error)
    assert.equal(llm.streamCalls[0].provider, 'p-cond')
    assert.equal(llm.streamCalls[0].model, 'm-cond')
  })

  it('F5: 空增量短路时旧 6 段摘要不得绕过 7 段骨架校验', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-legacy-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const llm = makeKernelLlm(async () => ({ text: SEVEN_MD }))
    const ctx = makeKernelCtx(llm, { engineConfig: { maxTokens: 65536 } })
    const legacySix = [
      '## Goal', '- 旧目标', '',
      '## Constraints & Preferences', '- 无', '',
      '## Progress', '### Done', '- 无', '### In Progress', '- 无', '### Blocked', 'None.', '',
      '## Key Decisions', '- 无', '',
      '## Next Steps', '- 无', '',
      '## Critical Context', '- 无',
    ].join('\n')
    const res = await runProgressSummary({
      ctx, dataDir, sessionId: 'sess-legacy-short', events: [],
      plan: { shadowedSeqs: [] }, previousSummary: legacySix,
    })
    assert.equal(res.ok, false, '旧 6 段摘要不得借空增量短路绕过 7 段校验')
    assert.match(res.error, /骨架校验/u)
  })

  it('F6: 多批摘要仅在首批注入 parentContext，后续 update 批靠 previousSummary 传递', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-parent-batches-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const llm = makeKernelLlm(async () => ({ text: SEVEN_MD }))
    const ctx = makeKernelCtx(llm)
    const parentSession = {
      id: 'parent-multi',
      snapshotEvents: () => [{ seq: 701, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '父上下文内容' }] } } }],
    }
    const baseGet = ctx.get.bind(ctx)
    ctx.get = name => (name === 'sessions' ? { get: id => (id === 'parent-multi' ? parentSession : undefined) } : baseGet(name))
    const events = []
    for (let i = 0; i < 40; i += 1) {
      events.push(kUser(100 + i * 2, `第${i}轮用户问题`.repeat(80)))
      events.push(kAssistant(101 + i * 2, `第${i}轮助手回复`.repeat(80)))
    }
    const res = await runProgressSummary({
      ctx, dataDir, sessionId: 'sess-parent-multi', session: { id: 'sess-parent-multi', header: { parentSession: 'parent-multi' } },
      events, plan: { shadowedSeqs: events.map(e => e.seq) }, batchTokens: 2000,
    })
    assert.equal(res.ok, true, res.error)
    assert.ok(res.passes >= 2, `应产生多批，实际 ${res.passes}`)
    const prompts = llm.streamCalls.map(options => options.messages.at(-1).content[0].text)
    assert.ok(prompts[0].includes('<parent-context>'), '首批含父上下文')
    for (let i = 1; i < prompts.length; i += 1) {
      assert.equal(prompts[i].includes('<parent-context>'), false, `第 ${i + 1} 批不得重复注入父上下文`)
    }
  })

  it('单次请求硬约束：不传 tools/toolHistory，传 sessionId/purpose/maxTokens<=32768；拒绝整篇代码围栏并返回纯进度摘要（无硬规则区/无标签包装）与 usage', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    for (const withPrepareCall of [false, true]) {
      const llm = makeKernelLlm(async () => ({
        text: SEVEN_MD,
        usage: { inputTokens: 120, outputTokens: 45 },
      }), { withPrepareCall })
      const ctx = makeKernelCtx(llm, { engineConfig: { maxTokens: 65536 } })
      const events = [kUser(2, '实现 X 的需求'), kAssistant(3, '好的'), kUser(10, '最新用户消息'), kAssistant(11, '最新回复')]
      const res = await runProgressSummary({
        ctx, dataDir, sessionId: 'sess-kernel-1', events,
        plan: { shadowedSeqs: [2, 3] },
      })
      assert.equal(res.ok, true, res.error)
      assert.equal(res.passes, 1)
      assert.equal(res.markdown, afterCommitmentsFilter(SEVEN_MD), '剥离首尾 ```markdown 围栏；无引文承诺条目过滤为 - none')
      assert.equal(res.markdown.includes('<compacted-summary>'), false)
      assert.equal(res.markdown.includes('MUST KEEP — user-stated'), false)
      assert.equal(res.provider, 'p-kernel')
      assert.equal(res.model, 'm-kernel')
      assert.deepEqual(res.usage, { inputTokens: 120, outputTokens: 45 })

      assert.equal(llm.streamCalls.length, 1)
      const opt = llm.streamCalls[0]
      assert.equal('tools' in opt, false)
      assert.equal('toolHistory' in opt, false)
      assert.equal(opt.sessionId, 'sess-kernel-1')
      assert.equal(opt.purpose, 'compaction')
      assert.equal(opt.maxTokens, 32768, 'maxTokens 封顶 32768，不再压到 8192 导致含推理的摘要被截断')
      assert.ok(opt.maxTokens <= 32768)
      assert.match(opt.messages.at(-1).content[0].text, /〔seq:2〕 \[User\] 实现 X 的需求/u)
      assert.equal(opt.messages.at(-1).content[0].text.includes('<previous-summary>'), false, '无 previousSummary 用 initial 模式')
    }
    const fencedLlm = makeKernelLlm(async () => ({ text: `\`\`\`markdown\n${SEVEN_MD}\n\`\`\`` }))
    const fencedRes = await runProgressSummary({
      ctx: makeKernelCtx(fencedLlm), dataDir, sessionId: 'sess-fenced',
      events: [kUser(2, '需求')], plan: { shadowedSeqs: [2] },
    })
    assert.equal(fencedRes.ok, false, '整篇代码围栏被骨架校验拒绝且不重试')
    assert.equal(fencedLlm.streamCalls.length, 1)
  })

  it('多批增量滚动合并：第 1 批用传入 previousSummary 走 update，后续每批把上一批 markdown 作为 previousSummary 走 update', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    // 4 个用户轮次组，每组约 4000 token（user 9000 字符 + assistant 3000 字符）；batchTokens=5000 → 每组一批共 4 批
    const events = []
    const shadowedSeqs = []
    for (let turn = 1; turn <= 4; turn += 1) {
      const uSeq = turn * 10
      events.push(kUser(uSeq, `TURN_${turn}_QUESTION ` + '甲'.repeat(9000)), kAssistant(uSeq + 1, `TURN_${turn}_ANS ` + '乙'.repeat(3000)))
      shadowedSeqs.push(uSeq, uSeq + 1)
    }
    const llm = makeKernelLlm(async (options, index) => ({
      text: sevenWith(`MERGED_MD_${index + 1}`),
      usage: { inputTokens: 10, outputTokens: 5 },
    }))
    const res = await runProgressSummary({
      ctx: makeKernelCtx(llm), dataDir, sessionId: 's-multi', events,
      plan: { shadowedSeqs },
      previousSummary: 'PREVIOUS_BASE_SUMMARY',
      batchTokens: 5000,
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(llm.streamCalls.length, 4)
    assert.equal(res.passes, 4)
    assert.equal(res.markdown, afterCommitmentsFilter(sevenWith('MERGED_MD_4')))
    assert.deepEqual(res.usage, { inputTokens: 40, outputTokens: 20 }, '各次 usage 累加')

    const users = llm.streamCalls.map(opt => opt.messages.at(-1).content[0].text)
    assert.ok(users[0].includes('<previous-summary>\nPREVIOUS_BASE_SUMMARY\n</previous-summary>'), '第 1 批合并传入的 previousSummary')
    assert.ok(users[0].includes('TURN_1_QUESTION') && !users[0].includes('TURN_2_QUESTION'))
    assert.ok(users[1].includes('<previous-summary>\n') && users[1].includes('MERGED_MD_1'), '第 2 批把上一批产出作为 previousSummary')
    assert.ok(users[2].includes('MERGED_MD_2'))
    assert.ok(users[3].includes('MERGED_MD_3'))
    assert.ok(users[1].includes('TURN_2_QUESTION') && !users[1].includes('TURN_1_QUESTION'))
    for (const opt of llm.streamCalls) assert.ok(opt.system.includes('PRESERVE all existing information from the previous summary'), '多批带 previousSummary 均走 update 模式')

    // 不传 previousSummary 时第 1 批走 initial，第 2 批起走 update
    const llm2 = makeKernelLlm(async (options, index) => ({ text: sevenWith(`INITIAL_CHAIN_${index + 1}`) }))
    const twoTurnEvents = events.slice(0, 4)
    const res2 = await runProgressSummary({
      ctx: makeKernelCtx(llm2), dataDir, sessionId: 's-two', events: twoTurnEvents,
      plan: { shadowedSeqs: [10, 11, 20, 21] },
      batchTokens: 5000,
    })
    assert.equal(res2.ok, true, res2.error)
    assert.equal(llm2.streamCalls.length, 2)
    assert.equal(llm2.streamCalls[0].messages.at(-1).content[0].text.includes('<previous-summary>'), false)
    assert.ok(llm2.streamCalls[1].messages.at(-1).content[0].text.includes('INITIAL_CHAIN_1'))
  })

  it('二次压缩：从 shadowedSeqs 中的旧 <compacted-summary> 自动提取上一轮正文作为首批 previousSummary 走 update，不把旧标签再喂进正文', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const oldSummaryEvent = {
      type: 'user/message', seq: 4, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
      data: { role: 'user', source: { kind: 'plugin:kt-rewind-compact' }, content: [{ type: 'text', text: `PREFIX\n<compacted-summary>\n${SEVEN_MD}\n</compacted-summary>` }] },
    }
    const events = [oldSummaryEvent, kUser(10, '新问题 NEW_TURN_AFTER_COMPACT'), kAssistant(11, '新回答')]
    const llm = makeKernelLlm(async () => ({ text: DOC }))
    const res = await runProgressSummary({
      ctx: makeKernelCtx(llm), dataDir, sessionId: 's-second', events,
      plan: { shadowedSeqs: [4, 10, 11] },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(llm.streamCalls.length, 1)
    const promptText = llm.streamCalls[0].messages.at(-1).content[0].text
    assert.ok(promptText.includes(`<previous-summary>\n${SEVEN_MD}\n</previous-summary>`))
    assert.ok(promptText.includes('NEW_TURN_AFTER_COMPACT'))
    assert.equal(promptText.includes('PREFIX\n<compacted-summary>'), false, '旧摘要节点只进 previousSummary，不重复进 transcript')
  })

  it('空增量短路：无新增历史但有上一轮摘要（显式传入或从 <compacted-summary> 自动提取）时不调模型，passes=0 直接返回旧摘要', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const oldSummaryEvent = {
      type: 'user/message', seq: 4, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 },
      data: { role: 'user', source: { kind: 'plugin:kt-rewind-compact' }, content: [{ type: 'text', text: `<compacted-summary>\n${SEVEN_MD}\n</compacted-summary>` }] },
    }
    const llm = makeKernelLlm(async () => ({ text: 'SHOULD_NOT_BE_CALLED' }))
    const res = await runProgressSummary({
      ctx: makeKernelCtx(llm), dataDir, sessionId: 's-empty', events: [oldSummaryEvent],
      plan: { shadowedSeqs: [4] },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(res.passes, 0)
    assert.equal(llm.streamCalls.length, 0)
    // #50 调整：空增量短路同样经过 Commitments 过滤，无引文/不可核验条目删除后写 - none。
    assert.equal(res.markdown, afterCommitmentsFilter(SEVEN_MD), '自动提取上一轮 <compacted-summary> 正文且不重复套标签（Commitments 段经 #50 过滤）')

    const res2 = await runProgressSummary({
      ctx: makeKernelCtx(llm), dataDir, sessionId: 's-empty2', events: [oldSummaryEvent],
      plan: { shadowedSeqs: [] },
      previousSummary: SEVEN_MD,
    })
    assert.equal(res2.ok, true)
    assert.equal(res2.passes, 0)
    assert.equal(res2.markdown, afterCommitmentsFilter(SEVEN_MD), '#50：显式 previousSummary 的空增量短路同样过滤不可核验承诺')
    assert.equal(llm.streamCalls.length, 0)
  })

  it('单一路径：长回合前缀不再单独调用或拼接，全部被遮蔽事件只按 7 段骨架摘要一次', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const events = [
      kUser(1, '旧历史问题 OLD_HISTORY_QUESTION'), kAssistant(2, 'OLD_HISTORY_ANS'),
      kUser(10, '长回合请求 LONG_TURN_REQUEST'), kAssistant(11, 'PREFIX_STEP_1'), kAssistant(12, 'PREFIX_STEP_2'),
      kAssistant(13, 'KEPT_SUFFIX_1'), kAssistant(14, 'KEPT_SUFFIX_2'),
    ]
    const histMd = sevenWith('历史进度')
    const llm = makeKernelLlm(async () => ({ text: histMd }))
    const res = await runProgressSummary({
      ctx: makeKernelCtx(llm), dataDir, sessionId: 's-unified', events,
      plan: { shadowedSeqs: [1, 2, 10, 11, 12] },
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(llm.streamCalls.length, 1)
    assert.equal(res.passes, 1)
    assert.equal(res.markdown, afterCommitmentsFilter(histMd), '不再拼接任何单轮接续段；无引文承诺条目过滤为 - none')
    const userText = llm.streamCalls[0].messages.at(-1).content[0].text
    assert.ok(userText.includes('OLD_HISTORY_QUESTION') && userText.includes('LONG_TURN_REQUEST') && userText.includes('PREFIX_STEP_2'))
    for (const h of SUMMARY_SECTION_HEADINGS) assert.ok(llm.streamCalls[0].system.includes(h), '只使用 7 段骨架')
  })

  it('失败关闭：max-tokens / tool-calls / error / aborted / 空正文均返回 { ok:false, error }，绝不把半截文本当成功', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const events = [kUser(2, '问题'), kAssistant(3, '回答')]
    const plan = { shadowedSeqs: [2, 3] }
    const cases = [
      [{ text: '半截内容', finish: { kind: 'max-tokens' } }, /max-tokens/u],
      [{ text: '我先查一下', extraBlocks: [{ type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' }], finish: { kind: 'tool-calls' } }, /tool-calls/u],
      [{ text: '偷跑工具', extraBlocks: [{ type: 'tool-call', id: 'tc2', name: 'bash', arguments: '{}' }], finish: { kind: 'stop' } }, /tool-calls/u],
      [{ text: '错误前文字', finish: { kind: 'error', failure: { code: 'UPSTREAM', message: 'boom-err' } } }, /boom-err/u],
      [{ text: '中止前文字', finish: { kind: 'aborted' } }, /aborted/u],
      [{ text: '   ' }, /空/u],
    ]
    for (const [behavior, pattern] of cases) {
      const llm = makeKernelLlm(async () => behavior)
      const res = await runProgressSummary({ ctx: makeKernelCtx(llm), dataDir, sessionId: 's-fail', events, plan })
      assert.equal(res.ok, false, `case ${JSON.stringify(behavior)} 应失败`)
      assert.equal(res.markdown, undefined)
      assert.match(String(res.error), pattern)
    }
  })

  it('超时控制：模型流挂起超过 timeoutMs 返回 ok:false 超时报错', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    // 忽略 signal 永不结束的极端挂起流也必须受 timeoutMs 约束
    const llm = {
      streamCalls: 0,
      stream() {
        this.streamCalls += 1
        return (async function* () {
          yield* []
          await new Promise(() => {})
        })()
      },
    }
    const start = Date.now()
    const res = await runProgressSummary({
      ctx: makeKernelCtx(llm), dataDir, sessionId: 's-timeout',
      events: [kUser(2, 'q'), kAssistant(3, 'a')], plan: { shadowedSeqs: [2, 3] },
      timeoutMs: 60,
    })
    assert.equal(res.ok, false)
    assert.match(String(res.error), /超时|timeout/iu)
    assert.ok(Date.now() - start < 2000, '超时按时返回不挂死')
    assert.equal(llm.streamCalls, 1)
  })

  it('外部 signal 取消联动中止当前模型流并返回已中止/取消错误；不传 signal 时正常工作', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    let innerSignal
    const llm = makeKernelLlm(async (options) => {
      innerSignal = options.signal
      await new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error('inner aborted')), { once: true })
      })
      return { text: 'never' }
    })
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('user cancelled')), 30)
    const start = Date.now()
    const res = await runProgressSummary({
      ctx: makeKernelCtx(llm), dataDir, sessionId: 's-abort',
      events: [kUser(2, 'q'), kAssistant(3, 'a')], plan: { shadowedSeqs: [2, 3] },
      signal: ac.signal, timeoutMs: 10_000,
    })
    assert.equal(res.ok, false)
    assert.match(String(res.error), /已中止|取消/u)
    assert.equal(innerSignal?.aborted, true, '内部模型流 signal 被联动 abort')
    assert.ok(Date.now() - start < 1000)

    // 已预先 abort 的外部 signal：不发任何模型请求
    const preAc = new AbortController()
    preAc.abort()
    const preLlm = makeKernelLlm(async () => ({ text: DOC }))
    const preRes = await runProgressSummary({
      ctx: makeKernelCtx(preLlm), dataDir, sessionId: 's-abort-pre',
      events: [kUser(2, 'q'), kAssistant(3, 'a')], plan: { shadowedSeqs: [2, 3] },
      signal: preAc.signal,
    })
    assert.equal(preRes.ok, false)
    assert.equal(preLlm.streamCalls.length, 0)
  })

  it('超 singleToolMaxChars 的工具输出交 AI 压一句结论，不裁切原文也不把原文放进摘要提示', async (t) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-kernel-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    // 60 行 * 约 160 字符 ≈ 9600 字符工具输出；batchTokens=4000 → singleToolMaxChars=floor(4000*0.5*2.5)=5000（<9600，触发一句话压缩）
    const toolText = Array.from({ length: 60 }, (_, i) => `ROW_${i}_` + '数'.repeat(150)).join('\n')
    const events = [
      kUser(2, '执行分析'), kAssistant(3, '', [{ id: 'ct', name: 'read', arguments: '{}' }]),
      kToolResult(4, toolText, 'ct'), kAssistant(5, '读完了'),
      kUser(20, '下一轮'), kAssistant(21, '好'),
    ]
    const llm = makeKernelLlm(async () => ({ text: DOC }))
    const res = await runProgressSummary({
      ctx: makeKernelCtx(llm), dataDir, sessionId: 's-cap', events,
      plan: { shadowedSeqs: [2, 3, 4, 5] },
      batchTokens: 4_000, modelContextWindow: 30_000,
    })
    assert.equal(res.ok, true, res.error)
    assert.equal(llm.streamCalls.length, 2, '一次把超长工具输出压成一句结论 + 一次摘要')
    const condensePrompt = llm.streamCalls[0].messages.at(-1).content[0].text
    assert.ok(condensePrompt.includes('ROW_0_') && condensePrompt.includes('ROW_59_'), '整条超长原文完整交给 AI 压一句结论')
    const promptText = llm.streamCalls[1].messages.at(-1).content[0].text
    assert.ok(promptText.includes('已由 AI 压缩为一句结论：'), '摘要素材里放进 AI 一句话结论')
    assert.ok(promptText.includes('seq=4'), '带 kt_recall seq=4 回读指针')
    assert.equal(promptText.includes('ROW_0_'), false, '摘要素材不带头段截取')
    assert.equal(promptText.includes('ROW_59_'), false, '摘要素材不带尾段截取')
    assert.equal(promptText.includes(toolText), false, '摘要提示里不放入超限原文')
  })
})

describe('summarizeEngineWithGuide（兼容包装：内部走共享内核）', () => {
  function makeEngineStreamLlm({ text = SEVEN_MD, finish = { kind: 'stop' }, blocks } = {}) {
    const calls = []
    return {
      calls,
      stream(options) {
        calls.push(options)
        const outBlocks = blocks ?? [{ type: 'text', text }]
        return (async function* () {
          for (let i = 0; i < outBlocks.length; i++) {
            const b = outBlocks[i]
            yield { type: 'block-start', index: i, blockType: b.type }
            if (b.type === 'text') yield { type: 'text-delta', index: i, text: b.text }
            yield { type: 'block-end', index: i, block: b }
          }
          yield { type: 'finish', reason: finish }
        })()
      },
    }
  }

  function makeEngineArgs(llm, { messages, engineConfig, tools } = {}) {
    const msgs = messages ?? [
      { role: 'system', content: [{ type: 'text', text: 'sys prompt AGENTS RULES' }] },
      { role: 'user', content: [{ type: 'text', text: '请实现 X。' }], source: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: '开始实现' }] },
    ]
    const session = {
      id: 'session-engine-test',
      requestHeader: () => ({ config: { provider: 'magpie', model: 'deepseek-test-model' } }),
      toolHistory: () => [{ name: 'bash', arguments: '{"command":"ls"}' }],
    }
    const agent = { session, options: { provider: 'magpie', model: 'deepseek-test-model' } }
    const engine = {
      config: engineConfig ?? { maxTokens: 65536 },
      ctx: { get: (name) => (name === 'llm' ? llm : undefined) },
    }
    const ctx = { get: (name) => (name === 'llm' ? llm : undefined) }
    const input = {
      ...(tools === undefined ? {} : { tools }),
      messages: msgs,
    }
    return { args: { ctx, engine, input, agent, signal: undefined, dataDir: '/tmp/kt-test-nonexistent-dir' }, msgs, llm }
  }

  it('调用 llm.stream 不传 tools 与 toolHistory，传 purpose/sessionId，maxTokens 封顶 32768', async () => {
    const llm = makeEngineStreamLlm()
    const { args } = makeEngineArgs(llm, {
      tools: [{ name: 'bash', description: 'run shell', parameters: { type: 'object' } }],
      engineConfig: { maxTokens: 65536 },
    })
    const res = await summarizeEngineWithGuide(args)
    assert.equal(res.ok, true)
    assert.equal(llm.calls.length, 1)
    assert.equal('tools' in llm.calls[0], false)
    assert.equal('toolHistory' in llm.calls[0], false)
    assert.equal(llm.calls[0].purpose, 'compaction')
    assert.equal(llm.calls[0].sessionId, 'session-engine-test')
    assert.equal(llm.calls[0].maxTokens, 32768)
    assert.equal(res.result.maxTokens, 32768)
  })

  it('兼容契约：返回 { ok:true, result: { summary:[{type:"text",text:markdown}], ... } }，不拼机械保留附录', async () => {
    const longPin = `必须保留：rule-alpha-777\n必须保留：${'x'.repeat(4000)}`
    const messages = [
      { role: 'user', content: [{ type: 'text', text: longPin }], source: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: '收到，牢记该约束' }] },
    ]
    const llm = makeEngineStreamLlm()
    const { args } = makeEngineArgs(llm, { messages, engineConfig: { maxTokens: 65536 } })
    const res = await summarizeEngineWithGuide(args)
    assert.equal(res.ok, true)
    assert.equal(res.result.summary.length, 1)
    assert.equal(res.result.summary[0].type, 'text')
    assert.ok(res.result.summary[0].text.includes('## Task Overview'))
    assert.equal(res.result.summary[0].text.includes('MUST KEEP'), false, '旧包装不再追加机械保留附录')
    assert.equal(res.result.llmStreamCall, true)
    assert.equal(res.result.provider, 'magpie')
    assert.equal(res.result.model, 'deepseek-test-model')

    const customMd = SEVEN_MD.replace('- 实现 X', '- 自定义正文')
    const llm2 = makeEngineStreamLlm({ text: customMd })
    const second = makeEngineArgs(llm2, { messages, engineConfig: { maxTokens: 2048 } })
    const res2 = await summarizeEngineWithGuide(second.args)
    assert.equal(llm2.calls[0].maxTokens, 2048)
    assert.equal(res2.result.maxTokens, 2048)
    assert.equal(res2.result.summary[0].text, afterCommitmentsFilter(customMd))
  })

  it('模型失败契约保持：tool-calls 与空结果报错，max-tokens 标记 noFallback 避免重复计费', async () => {
    const toolLlm = makeEngineStreamLlm({
      finish: { kind: 'tool-calls' },
      blocks: [{ type: 'text', text: '我先查一下文件' }, { type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' }],
    })
    await assert.rejects(() => summarizeEngineWithGuide(makeEngineArgs(toolLlm).args), /tool-calls/)

    const maxLlm = makeEngineStreamLlm({ finish: { kind: 'max-tokens' }, text: '半截内容' })
    await assert.rejects(
      () => summarizeEngineWithGuide(makeEngineArgs(maxLlm).args),
      (err) => {
        assert.equal(err.noFallback, true)
        assert.match(err.message, /max-tokens/)
        return true
      },
    )

    const emptyLlm = makeEngineStreamLlm({ text: '', blocks: [] })
    await assert.rejects(() => summarizeEngineWithGuide(makeEngineArgs(emptyLlm).args), /空/u)
  })

  it('buildEngineCompactionInstruction 引用指南与输出约束且不拼机械附录', async () => {
    const guidePath = path.resolve(import.meta.dirname, '../docs/compaction-guide.md')
    const guide = await fs.readFile(guidePath, 'utf8')
    const instruction = buildEngineCompactionInstruction(guide, { preservationAppendix: 'Deterministically preserved items:\n- foo' })
    assert.ok(instruction.startsWith('# Context Compaction Handoff Guide'))
    assert.ok(instruction.includes('OUTPUT REQUIREMENTS:'))
    assert.ok(instruction.includes('Do not call any tool'))
    assert.equal(instruction.includes('Deterministically preserved items:\n- foo'), false)
  })
})

describe('kt_recall 跨会话回查原交接会话', () => {
  it('带 session_id 可检索原会话原始证据与按 seq 回读；当前会话仍照常查', async (t) => {
    const { app, tools } = await makeApp(t)
    const other = await app.makeSession()
    const original = runTurn(other.session, {
      turn: 1, includeSystem: true,
      userText: '原会话问题：最终到底选哪个方案？',
      assistantText: '原会话结论：最终选方案 B，不选方案 A。ORIGINAL_VERDICT_B',
      toolTexts: ['原会话工具证据：ORIGINAL_TOOL_EVIDENCE'],
    })
    runTurn(app.session, {
      turn: 1, includeSystem: true,
      userText: '这是交接后的新会话问题',
      assistantText: '新会话回答',
    })
    const recallTool = tools.registrations.find(item => item.name === 'kt_recall')
    assert.ok(recallTool !== undefined)
    assert.ok(recallTool.parameters?.properties?.session_id, 'kt_recall 应暴露 session_id 参数')
    const byQuery = await recallTool.execute({ query: '方案 B', session_id: other.session.id }, { agent: app.agent })
    assert.ok(byQuery.total >= 1)
    assert.match(byQuery.text, /ORIGINAL_VERDICT_B/u)
    assert.match(byQuery.text, new RegExp(`原会话 ${other.session.id}`, 'u'))
    const bySeq = await recallTool.execute({ seq: original.userEvent.seq, session_id: other.session.id }, { agent: app.agent })
    assert.match(bySeq.text, /最终到底选哪个方案/u)
    const toolEvidence = await recallTool.execute({ query: 'ORIGINAL_TOOL_EVIDENCE', session_id: other.session.id }, { agent: app.agent })
    assert.ok(toolEvidence.total >= 1)
    assert.match(toolEvidence.text, /ORIGINAL_TOOL_EVIDENCE/u)
    const current = await recallTool.execute({ query: '新会话回答' }, { agent: app.agent })
    assert.ok(current.total >= 1)
    assert.equal(current.text.includes('ORIGINAL_VERDICT_B'), false, '默认仍只查当前会话')
  })
})

describe('#43 非 max_tokens 失败分类与不回退', () => {
  function makeFailingLlm(message) {
    const calls = []
    return {
      calls,
      stream(options) {
        calls.push(options)
        return (async function* () {
          yield* []
          throw new Error(message)
        })()
      },
    }
  }
  function makeArgsFor(llm) {
    const session = {
      id: 'session-engine-test',
      requestHeader: () => ({ config: { provider: 'magpie', model: 'deepseek-test-model' } }),
      toolHistory: () => [],
    }
    const agent = { session, options: { provider: 'magpie', model: 'deepseek-test-model' } }
    const engine = { config: { maxTokens: 65536 }, ctx: { get: (name) => (name === 'llm' ? llm : undefined) } }
    const ctx = { get: (name) => (name === 'llm' ? llm : undefined) }
    const input = { messages: [{ role: 'user', content: [{ type: 'text', text: '请实现 X。' }], source: { kind: 'user' } }] }
    return { ctx, engine, input, agent, signal: undefined, dataDir: '/tmp/kt-test-nonexistent-dir' }
  }
  for (const [message, category] of [
    ['Authentication failed: 401 invalid api key', 'auth_config'],
    ['429 too many requests: length 4096', 'rate_limit'],
    ['503 service unavailable', 'server_error'],
  ]) {
    it(`${category}: 抛错带分类与原因且 noFallback=true`, async () => {
      await assert.rejects(
        () => summarizeEngineWithGuide(makeArgsFor(makeFailingLlm(message))),
        (err) => {
          assert.equal(err.noFallback, true)
          assert.equal(err.category, category)
          assert.match(err.message, new RegExp(category, 'u'))
          assert.ok(err.message.includes(message))
          return true
        },
      )
    })
  }
})

describe('#43 classifySummaryFailure 分类顺序与长度正则收紧', () => {
  it('先判 auth/rate_limit/server_error 再判长度；去掉宽泛 \\blength\\b', async () => {
    const { classifySummaryFailure } = await import('../lib/summary-language.mjs')
    assert.equal(classifySummaryFailure('rate limit: length 4096 exceeded'), 'rate_limit')
    assert.equal(classifySummaryFailure('Authentication failed: 401 invalid api key'), 'auth_config')
    assert.equal(classifySummaryFailure('503 service unavailable'), 'server_error')
    assert.equal(classifySummaryFailure('finish_reason=length'), 'max_tokens')
    assert.equal(classifySummaryFailure('max_tokens exceeded'), 'max_tokens')
    assert.equal(classifySummaryFailure('response length was odd'), 'model_failed')
  })
})
