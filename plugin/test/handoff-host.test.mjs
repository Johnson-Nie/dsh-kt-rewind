// test/handoff-host.test.mjs — 对话交接宿主（真实 Cordis/SessionStore + fake 服务）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { executeCommand, mountPlugin, runTurn } from './helpers/ctx-harness.mjs'
import { SUMMARY_SECTION_HEADINGS } from '../lib/compaction.mjs'

const COLD_EVENTS = [
  { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } },
  { type: 'step/start', seq: 1, time: 1001, data: { turn: 1, step: 1 } },
  {
    type: 'user/message', seq: 2, time: 1002, surfaceOp: 'append',
    data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '老问题：请实现功能 X' }], source: { kind: 'user' } },
  },
  {
    type: 'assistant/message', seq: 3, time: 1003, surfaceOp: 'append',
    data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '已经实现了功能 X 的一半' }], source: { kind: 'model' } }, stream: [] },
  },
  { type: 'step/end', seq: 4, time: 1004, data: { turn: 1, step: 1 } },
  { type: 'turn/end', seq: 5, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
]

const MODELED_EVENTS = [
  { type: 'model/selection', seq: 0, time: 900, data: { provider: 'conv-provider', model: 'conv-model', reasoningEffort: 'high' } },
  ...COLD_EVENTS.map(event => ({ ...event, seq: event.seq + 1 })),
]

const FIXTURES = {
  'session-cold': { header: { id: 'session-cold', cwd: '/work/cold', agentPreset: 'engineer' }, title: '老对话标题', events: COLD_EVENTS },
  'session-modeled': { header: { id: 'session-modeled', cwd: '/work/cold', agentPreset: 'engineer' }, title: '带模型记录的对话', events: MODELED_EVENTS },
  'session-sub': { header: { id: 'session-sub', cwd: '/work', agentPreset: 'engineer', origin: 'subagent' }, title: '子代理', events: COLD_EVENTS },
  'session-side': { header: { id: 'session-side', cwd: '/work', agentPreset: 'engineer', origin: 'side' }, title: '侧边', events: COLD_EVENTS },
  'session-empty': { header: { id: 'session-empty', cwd: '/work' }, title: '空会话', events: [] },
}

function summaryOf(config = {}) {
  if (config.summary !== undefined) return config.summary
  return sevenSectionSummary({ overview: '继续完成功能 X', next: '补测试' })
}

function sevenSectionSummary({ overview = '继续 X', next = '下一段重点：补测试', extra = '' } = {}) {
  const bodies = {
    '## Task Overview': overview,
    '## Progress': '已完成定位',
    '## 技术约束与决策': '保持契约不变',
    '## Errors & Fixes': '已修复空壳行',
    '## Active Context': '待继续处理',
    '## Next Steps': next,
    '## Commitments & Constraints': '不扩大 patch 面',
  }
  return SUMMARY_SECTION_HEADINGS.map(heading => `${heading}\n${bodies[heading]}${extra}`).join('\n\n')
}

async function makeHarness(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-handoff-host-'))
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  const holder = {}
  const sessionController = {
    calls: [],
    count: 0,
    async create(request) {
      this.calls.push({ kind: 'create', request })
      this.count += 1
      return { sessionId: `session-new-${this.count}`, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
    },
    async selectModel(request) {
      this.calls.push({ kind: 'selectModel', request })
      return { selected: { provider: request.provider, model: request.model, ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }) } }
    },
    async rename(request) {
      this.calls.push({ kind: 'rename', request })
      return { title: request.title, seq: 1 }
    },
    async prompt(request, _signal) {
      this.calls.push({ kind: 'prompt', request })
      return { accepted: true }
    },
  }
  const llm = {
    calls: [],
    async prepareCall(config) {
      this.calls.push({ kind: 'prepareCall', config })
      if (options.llmFail === true) throw new Error('llm down')
      if (options.llmFail !== undefined && typeof options.llmFail === 'object') {
        throw Object.assign(new Error(String(options.llmFail.message ?? 'llm down')), options.llmFail)
      }
      return {
        config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
        stream: (streamOptions) => (async function* () {
          llm.calls.push({ kind: 'stream', options: streamOptions })
          const text = summaryOf(options)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    },
  }
  const agentDefaultModel = {
    selection: options.selection ?? { provider: 'test-provider', model: 'test-model' },
    currentSelection() { return this.selection },
  }
  const tools = {
    registrations: [],
    register(tool) { this.registrations.push(tool); return () => {} },
  }
  const sessionQuery = {
    async readSession(id) {
      if (FIXTURES[id] !== undefined) return { session: FIXTURES[id].header, events: FIXTURES[id].events }
      if (holder.app !== undefined && id === String(holder.app.session.id)) {
        return { session: holder.app.session.header, events: holder.app.session.snapshotEvents() }
      }
      throw new Error(`session missing: ${id}`)
    },
    async readTitle(id) {
      if (FIXTURES[id] !== undefined) return { title: FIXTURES[id].title }
      if (holder.app !== undefined && id === String(holder.app.session.id)) return { title: '当前会话标题' }
      return undefined
    },
  }
  const workspaceRegistry = {
    archivedSessionIds: [],
    pinnedSessionIds: [],
    async archiveSession() {},
    async unarchiveSession() {},
    list() {
      return [{
        id: 'ws-1', title: 'Workspace One', path: '/work',
        sessionIds: ['session-cold', 'session-modeled', 'session-under-test', 'session-sub', 'session-side', 'session-empty'],
        getSessionHeaders: () => Object.values(FIXTURES).map(item => item.header),
      }]
    },
  }
  const config = { ...options.config }
  const app = await mountPlugin({
    config: { ...config, dataDir },
    services: {
      sessionController, llm, agentDefaultModel, tools, sessionQuery, workspaceRegistry,
      ...(Number.isFinite(options.config?.handoffSummaryMaxWaitMs) ? { handoffSummaryMaxWaitMs: options.config.handoffSummaryMaxWaitMs } : {}),
      ...(options.extraServices),
    },
  })
  holder.app = app
  t.after(() => app.dispose())
  return { app, sessionController, llm, agentDefaultModel, tools, sessionQuery, workspaceRegistry, holder, dataDir }
}

function promptRequest(controller, index) {
  return controller.calls.filter(call => call.kind === 'prompt')[index].request
}

describe('handoffSession（右击冷会话）', () => {
  it('摘要成功：读来源 → 默认模型摘要 → 同 workspace 新会话 → rename → prompt 首条消息', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const result = await remote.handoffSession('session-cold', '下一段重点：补测试')
    assert.equal(result.ok, true, result.error)
    assert.equal(result.sessionId, 'session-new-1')
    assert.equal(result.title, '交接 · 老对话标题')
    assert.equal(result.warning, undefined)

    const calls = h.sessionController.calls
    assert.equal(calls[0].kind, 'create')
    assert.deepEqual(calls[0].request, { workspaceId: 'ws-1', agentPreset: 'engineer' })
    assert.deepEqual(calls[1].kind, 'selectModel')
    assert.equal(calls[1].request.provider, 'test-provider')
    assert.equal(calls[1].request.model, 'test-model')
    assert.deepEqual(calls[2], { kind: 'rename', request: { sessionId: 'session-new-1', title: '交接 · 老对话标题' } })
    const prompt = calls[3].request
    assert.equal(prompt.sessionId, 'session-new-1')
    assert.equal(prompt.mode, 'queue')
    assert.equal(typeof prompt.requestId, 'string')
    assert.ok(prompt.requestId.length > 0)
    const text = prompt.content[0].text
    assert.match(text, /^## 交接\n\n来源会话 ID：session-cold\n\n/u)
    assert.match(text, /## Task Overview\n继续完成功能 X/u)
    assert.match(text, /## 下一步任务\n\n下一段重点：补测试/u)

    assert.equal(h.llm.calls[0].kind, 'prepareCall')
    assert.equal(h.llm.calls[0].config.provider, 'test-provider')
    assert.equal(h.llm.calls[0].config.model, 'test-model')
    const streamOptions = h.llm.calls[1].options
    assert.equal(streamOptions.provider, 'test-provider')
    assert.equal(streamOptions.model, 'test-model')
    for (const heading of SUMMARY_SECTION_HEADINGS) assert.equal(streamOptions.system.includes(heading), true, heading)
    assert.equal(streamOptions.system.includes('## 目标'), false)
    assert.match(streamOptions.messages[0].content[0].text, /原标题：老对话标题/u)
    // 底稿焦点无关：focus 不进入预写 prompt，而作为 ## 下一步任务 拼入首条消息
    assert.equal(streamOptions.messages[0].content[0].text.includes('下一段对话的重点'), false)
    assert.match(streamOptions.messages[0].content[0].text, /老问题：请实现功能 X/u)
    assert.equal(h.llm.calls[0].config.maxTokens, 32768)
  })

  it('摘要跟随来源对话的模型，不落到全局默认模型；新会话仍沿用来源模型', async (t) => {
    const h = await makeHarness(t)
    h.agentDefaultModel.selection = { provider: 'global-default-p', model: 'global-default-m' }
    const result = await h.app.root.get('ktRewind').handoffSession('session-modeled', '')
    assert.equal(result.ok, true, result.error)
    assert.equal(h.llm.calls[0].kind, 'prepareCall')
    assert.equal(h.llm.calls[0].config.provider, 'conv-provider')
    assert.equal(h.llm.calls[0].config.model, 'conv-model')
    assert.equal(h.llm.calls[0].config.maxTokens, 32768)
    const streamOptions = h.llm.calls.find(call => call.kind === 'stream').options
    assert.equal(streamOptions.provider, 'conv-provider')
    assert.equal(streamOptions.model, 'conv-model')
    const selectCall = h.sessionController.calls.find(call => call.kind === 'selectModel')
    assert.equal(selectCall.request.provider, 'conv-provider')
    assert.equal(selectCall.request.model, 'conv-model')
  })

  it('模型失败降级为最近对话节选并在 warning 说明', async (t) => {
    const h = await makeHarness(t, { llmFail: true })
    const result = await h.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(result.ok, true, result.error)
    assert.match(result.warning, /自动摘要失败/u)
    assert.match(result.warning, /llm down/u)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.match(text, /自动摘要不可用/u)
    assert.match(text, /老问题：请实现功能 X/u)
    assert.match(text, /已经实现了功能 X 的一半/u)
    assert.equal(text.includes('## 下一步任务'), false)
  })

  it('默认模型未配置也走降级；超长摘要保留全文并告警 handoffMaxBytes、仍脱敏', async (t) => {
    const h = await makeHarness(t, {
      config: { handoffMaxBytes: 1024 },
      summary: sevenSectionSummary({ extra: '\nsk-abcdefghijklmnopqrstuv password=hunter2\n\n' + '长'.repeat(800) }),
    })
    const result = await h.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(result.ok, true, result.error)
    assert.match(result.warning, /超过 handoffMaxBytes/u)
    assert.match(result.warning, /保留全文未截断/u)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.equal(new TextEncoder().encode(text).length > 1024, true)
    assert.equal(text.includes('sk-abcdefghijklmnopqrstuv'), false)
    assert.equal(text.includes('hunter2'), false)
    assert.equal(text.includes('已截断'), false, '不再截断正文')
    assert.ok(text.includes('长'.repeat(800)), '超长摘要正文完整保留')

    const h2 = await makeHarness(t)
    h2.agentDefaultModel.selection = {}
    const result2 = await h2.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(result2.ok, true, result2.error)
    assert.match(result2.warning, /自动摘要失败/u)
  })

  it('拒绝来源：子代理/侧边/无内容/不存在，以及禁用交接', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const sub = await remote.handoffSession('session-sub', '')
    assert.equal(sub.ok, false)
    assert.match(sub.error, /子代理会话不提供交接/u)
    const side = await remote.handoffSession('session-side', '')
    assert.equal(side.ok, false)
    assert.match(side.error, /侧边会话不提供交接/u)
    const empty = await remote.handoffSession('session-empty', '')
    assert.equal(empty.ok, false)
    assert.match(empty.error, /没有可交接的对话内容/u)
    const missing = await remote.handoffSession('session-nope', '')
    assert.equal(missing.ok, false)
    assert.match(missing.error, /读取来源会话失败|找不到会话/u)
    assert.equal(h.sessionController.calls.length, 0)

    const disabled = await makeHarness(t, { config: { handoffEnabled: false } })
    const off = await disabled.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(off.ok, false)
    assert.match(off.error, /禁用/u)
    assert.equal(disabled.sessionController.calls.length, 0)
  })
})

describe('交接底稿预写命中与失效', () => {
  it('连续两次 handoffSession 第二次命中草稿不新增 LLM 调用，且 prompt 不含 focus', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const first = await remote.handoffSession('session-cold', '下一段只做回归验证')
    assert.equal(first.ok, true, first.error)
    const firstPrompt = promptRequest(h.sessionController, 0).content[0].text
    assert.match(firstPrompt, /## 下一步任务\n\n下一段只做回归验证/u)
    const firstLlmCalls = h.llm.calls.length
    assert.equal(firstLlmCalls, 2, 'prepareCall + stream 各一次')
    const baseUserPrompt = h.llm.calls[1].options.messages[0].content[0].text
    assert.equal(baseUserPrompt.includes('下一段只做回归验证'), false)

    const second = await remote.handoffSession('session-cold', '另一个完全不同的焦点')
    assert.equal(second.ok, true, second.error)
    assert.equal(h.llm.calls.length, firstLlmCalls, '第二次直接命中交接底稿')
    const secondPrompt = promptRequest(h.sessionController, 1).content[0].text
    assert.match(secondPrompt, /## 下一步任务\n\n另一个完全不同的焦点/u)
    assert.match(secondPrompt, /继续完成功能 X/u)
  })

  it('surface 变化后旧草稿不命中，重新生成新底稿', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const events = [...COLD_EVENTS]
    h.sessionQuery.readSession = async (id) => {
      if (id === 'session-cold') return { session: FIXTURES[id].header, events }
      throw new Error(`session missing: ${id}`)
    }
    const first = await remote.handoffSession('session-cold', '')
    assert.equal(first.ok, true, first.error)
    assert.equal(h.llm.calls.length, 2)

    events.push({
      type: 'user/message', seq: 6, time: 1006, surfaceOp: 'append',
      data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '新增的第二轮用户要求' }], source: { kind: 'user' } },
    })
    const second = await remote.handoffSession('session-cold', '')
    assert.equal(second.ok, true, second.error)
    assert.equal(h.llm.calls.length, 4, 'surface key 变化后重新调用模型')
    assert.match(h.llm.calls[3].options.messages[0].content[0].text, /新增的第二轮用户要求/u)
  })

  it('默认 handoffPrebuild=false：打开弹窗与 turn/end 均不做后台预写，提交时现场写一次且结果复用', async (t) => {
    const h = await makeHarness(t)
    runTurn(h.app.session, { turn: 1, userText: '省 token 默认策略验证', assistantText: '第一轮回复' })
    const remote = h.app.root.get('ktRewind')
    const streams = () => h.llm.calls.filter(call => call.kind === 'stream').length

    const optRes = await remote.handoffOptions('session-under-test')
    assert.equal(optRes.ok, true, optRes.error)
    const info = JSON.parse(optRes.json)
    assert.equal(info.draft?.status, 'idle')
    h.app.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(streams(), 0, '默认后台不调用模型预写')

    const r1 = await remote.handoffSession('session-under-test', '第一次任务')
    assert.equal(r1.ok, true, r1.error)
    assert.equal(streams(), 1, '提交时现场生成一次摘要')

    const r2 = await remote.handoffSession('session-under-test', '第二次不同重点')
    assert.equal(r2.ok, true, r2.error)
    assert.equal(streams(), 1, '同段可见对话未变化时复用已生成结果，不额外消耗 token')
    assert.match(promptRequest(h.sessionController, 1).content[0].text, /第二次不同重点/u)
  })

  it('handoffDialogPrebuild=true 独立控制弹窗预写（handoffPrebuild=false 时也生效），提交复用预写结果不重复调模型', async (t) => {
    const h = await makeHarness(t, { config: { handoffDialogPrebuild: true, handoffPrebuild: false, tidyAutoArchive: false, tidyAutoDelete: false } })
    runTurn(h.app.session, { turn: 1, userText: '弹窗独立预写验证', assistantText: '已完成第一步' })
    const remote = h.app.root.get('ktRewind')
    const optRes = await remote.handoffOptions('session-under-test')
    const info = JSON.parse(optRes.json)
    assert.ok(['preparing', 'ready'].includes(info.draft?.status), JSON.stringify(info.draft))
    let status = info.draft.status
    for (let i = 0; i < 50 && status !== 'ready'; i += 1) {
      await new Promise(r => setTimeout(r, 5))
      const poll = await remote.tidyCall(JSON.stringify({ op: 'handoffDraftStatus', sessionId: 'session-under-test' }))
      status = JSON.parse(poll.json).status
    }
    assert.equal(status, 'ready')
    const beforeStreams = h.llm.calls.filter(c => c.kind === 'stream').length
    const r = await remote.handoffSession('session-under-test', '用预写结果直接交接')
    assert.equal(r.ok, true, r.error)
    assert.equal(h.llm.calls.filter(c => c.kind === 'stream').length, beforeStreams, '提交命中预写底稿，不再调模型')
  })

  it('同时开启 handoffPrebuild 与 handoffDialogPrebuild 时 handoffOptions 触发后台预写并返回 draft，tidyCall handoffDraftStatus 可查状态，surface replace 作废草稿', async (t) => {
    const h = await makeHarness(t, { config: { handoffPrebuild: true, handoffDialogPrebuild: true, tidyAutoArchive: false, tidyAutoDelete: false } })
    runTurn(h.app.session, { turn: 1, userText: '实时会话的任务', assistantText: '做到一半' })
    const remote = h.app.root.get('ktRewind')
    const optRes = await remote.handoffOptions('session-under-test')
    assert.equal(optRes.ok, true, optRes.error)
    const info = JSON.parse(optRes.json)
    assert.ok(info.draft && ['preparing', 'ready'].includes(info.draft.status), JSON.stringify(info.draft))

    let status = info.draft.status
    for (let i = 0; i < 50 && status !== 'ready'; i += 1) {
      await new Promise(r => setTimeout(r, 5))
      const poll = await remote.tidyCall(JSON.stringify({ op: 'handoffDraftStatus', sessionId: 'session-under-test' }))
      assert.equal(poll.ok, true)
      status = JSON.parse(poll.json).status
    }
    assert.equal(status, 'ready')

    // 真实非 tool/result 的 surface replace 作废草稿并改变 surface key
    const firstSeq = h.app.session.surface.nodes[0]
    h.app.session.append('user/message', {
      id: 'replace-marker', role: 'user', content: [{ type: 'text', text: '已回退' }], source: { kind: 'plugin:kt-rewind' },
    }, { surfaceOp: { op: 'replace', startSeq: firstSeq, endSeq: firstSeq }, sourceEventSeqs: [firstSeq] })
    const after = await remote.tidyCall(JSON.stringify({ op: 'handoffDraftStatus', sessionId: 'session-under-test' }))
    assert.equal(JSON.parse(after.json).status, 'idle')
  })

  it('turn/end 防抖预写（handoffPrebuild=true）：连续触发重置计时器，origin 为 subagent 不预写', async (t) => {
    const h = await makeHarness(t, { config: { handoffPrebuild: true, tidyAutoArchive: false, tidyAutoDelete: false } })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    runTurn(h.app.session, { turn: 1, userText: '防抖预写目标', assistantText: '第一轮结果' })
    t.mock.timers.tick(3000)
    h.app.session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    t.mock.timers.tick(5999)
    assert.equal(h.llm.calls.length, 0, '防抖期内未触发预写')
    t.mock.timers.tick(1)
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
    assert.equal(h.llm.calls.filter(call => call.kind === 'stream').length, 1, '6s 后触发一次后台预写')

    // subagent / side 来源由 scheduleTurnEndPrebuild 入口直接过滤
    const { createHandoffHost } = await import('../lib/handoff-host.mjs')
    const isolated = createHandoffHost({ ctx: h.app.root, getLive: () => ({ handoffPrebuild: true }), warn: () => {} })
    const subSession = { id: 'sub-x', header: { origin: 'subagent' }, snapshotEvents: () => h.app.session.snapshotEvents() }
    const sideSession = { id: 'side-x', header: { origin: 'side' }, snapshotEvents: () => h.app.session.snapshotEvents() }
    isolated.scheduleTurnEndPrebuild(subSession)
    isolated.scheduleTurnEndPrebuild(sideSession)
    t.mock.timers.tick(7000)
    await new Promise(r => setImmediate(r))
    isolated.dispose()
    assert.equal(h.llm.calls.filter(call => call.kind === 'stream').length, 1, '子代理/侧边会话不触发预写')
  })
})

describe('交接附带图片', () => {
  const PNG_DATA = Buffer.from('fake-png-bytes').toString('base64')

  it('模型支持 image 且有 attachments 服务时走原生图片块，content[0] 为交接文本', async (t) => {
    const attachments = { service: true }
    const h = await makeHarness(t, { extraServices: { attachments } })
    h.llm.resolveModelInfo = async (provider, model) => ({ provider, id: model, inputModalities: ['text', 'image'] })
    const remote = h.app.root.get('ktRewind')
    const result = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: [{ name: '示意图.png', mediaType: 'image/png', data: PNG_DATA }],
    }))
    assert.equal(result.ok, true, result.error)
    assert.equal(result.warning, undefined)
    const prompt = promptRequest(h.sessionController, 0)
    assert.equal(prompt.content.length, 2)
    assert.equal(prompt.content[0].type, 'text')
    assert.match(prompt.content[0].text, /^## 交接\n\n来源会话 ID：session-cold/u)
    assert.deepEqual(prompt.content[1], { type: 'image', data: PNG_DATA, mediaType: 'image/png', name: '示意图.png' })
  })

  it('模型不支持 image（inputModalities 仅 text）时图片落盘、content 只有 text 且 warning 说明', async (t) => {
    const attachments = { service: true }
    const h = await makeHarness(t, { extraServices: { attachments } })
    h.llm.resolveModelInfo = async (provider, model) => ({ provider, id: model, inputModalities: ['text'] })
    const remote = h.app.root.get('ktRewind')
    const result = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: [{ name: 'local.png', mediaType: 'image/png', data: PNG_DATA }],
    }))
    assert.equal(result.ok, true, result.error)
    assert.match(result.warning ?? '', /图片/u)
    assert.match(result.warning ?? '', /保存到本地/u)
    const prompt = promptRequest(h.sessionController, 0)
    assert.equal(prompt.content.length, 1)
    assert.equal(prompt.content[0].type, 'text')
    assert.match(prompt.content[0].text, /附带图片（已保存为本地文件，可用 read_image 等工具查看）：\n- /u)
    const imageSection = prompt.content[0].text.split('附带图片（已保存为本地文件，可用 read_image 等工具查看）：')[1] ?? ''
    const match = imageSection.match(/^- (.+)$/mu)
    assert.ok(match, '包含图片绝对路径')
    const filePath = match[1]
    assert.equal(path.isAbsolute(filePath), true)
    assert.ok(filePath.startsWith(path.join(h.dataDir, 'handoff-images', prompt.sessionId)))
    const saved = await fs.readFile(filePath)
    assert.equal(saved.toString(), 'fake-png-bytes')
  })

  it('原生 prompt 被图片错误拒绝时在同一新会话内降级落盘，不清理重建会话', async (t) => {
    const h = await makeHarness(t, { extraServices: { attachments: {} } })
    // 无 resolveModelInfo → 视为支持先尝试原生；第一次 prompt 抛图片不支持
    const originalPrompt = h.sessionController.prompt.bind(h.sessionController)
    let failFirst = true
    h.sessionController.prompt = async function (request, signal) {
      if (failFirst && request.content.some(block => block.type === 'image')) {
        failFirst = false
        this.calls.push({ kind: 'prompt-rejected', request })
        throw new Error('MODEL_DOES_NOT_SUPPORT_IMAGES: model does not support image input')
      }
      return originalPrompt(request, signal)
    }
    const archived = []
    h.workspaceRegistry.archiveSession = async (id) => { archived.push(id) }
    const result = await h.app.root.get('ktRewind').handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: [{ mediaType: 'image/jpeg', data: PNG_DATA }],
    }))
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(archived, [], '同一新会话内降级，不归档孤儿会话')
    assert.equal(h.sessionController.calls.filter(call => call.kind === 'create').length, 1)
    const prompts = h.sessionController.calls.filter(call => call.kind === 'prompt')
    const rejected = h.sessionController.calls.filter(call => call.kind === 'prompt-rejected')
    assert.equal(rejected.length, 1)
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].request.sessionId, rejected[0].request.sessionId)
    assert.equal(prompts[0].request.content.length, 1)
    assert.match(prompts[0].request.content[0].text, /附带图片/u)
    assert.match(result.warning ?? '', /保存到本地/u)
  })

  it('非法 mediaType 或超过 6 张返回 ok:false 且不创建会话', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const badType = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: [{ name: 'a.svg', mediaType: 'image/svg+xml', data: PNG_DATA }],
    }))
    assert.equal(badType.ok, false)
    assert.match(badType.error, /图片类型不支持/u)

    const tooMany = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      images: Array.from({ length: 7 }, (_, i) => ({ name: `p${i}.png`, mediaType: 'image/png', data: PNG_DATA })),
    }))
    assert.equal(tooMany.ok, false)
    assert.match(tooMany.error, /最多 6 张/u)
    assert.equal(h.sessionController.calls.length, 0)
  })
})

describe('kt_handoff 工具', () => {
  it('注册为 independent 工具；显式交接正文 → 同 workspace 新会话；写仅日志插件记录；模型仍不可见', async (t) => {
    const h = await makeHarness(t)
    const tool = h.tools.registrations.find(item => item.name === 'kt_handoff')
    assert.ok(tool, 'kt_handoff registered')
    assert.equal(tool.host, 'independent')
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['handoff', 'task', 'title'])

    const beforeSurface = [...h.app.session.surface.nodes]
    const value = await tool.execute(
      { handoff: '## 目标\n完成交接', task: '接着写测试', title: '自定义交接' },
      { agent: h.app.agent },
    )
    assert.deepEqual(value, { session_id: 'session-new-1', title: '自定义交接', started: true })
    const calls = h.sessionController.calls
    assert.deepEqual(calls[0], { kind: 'create', request: { workspaceId: 'ws-1' } })
    assert.equal(calls[1].kind, 'selectModel')
    assert.equal(calls[2].request.title, '自定义交接')
    const text = calls[3].request.content[0].text
    assert.match(text, /^## 交接\n\n来源会话 ID：session-under-test\n\n## 目标\n完成交接/u)
    assert.match(text, /## 下一步任务\n\n接着写测试/u)
    assert.equal(h.llm.calls.length, 0, 'tool path 不调用默认模型')

    // 插件记录：ignorable，只写日志，不改变模型可见 surface
    const record = h.app.session.snapshotEvents().find(event => event.type === 'plugin:kt-rewind/handoff')
    assert.ok(record, 'plugin record appended')
    assert.equal(record.ignorable, true)
    assert.deepEqual(record.data, { to: 'session-new-1', title: '自定义交接', open: true })
    assert.deepEqual([...h.app.session.surface.nodes], beforeSurface)
    assert.equal(h.app.session.deriveMessages().some(message => JSON.stringify(message).includes('session-new-1')), false)

    // projection 暴露 handoff 提示
    const projectionRegistry = h.app.root.get('sessionProjections')
    const snapshot = projectionRegistry.snapshot(h.app.session)
    const projected = snapshot.values ? snapshot.values['kt-rewind'] : undefined
    assert.ok(projected, 'kt-rewind projection present')
    assert.equal(projected.handoff.to, 'session-new-1')
    assert.equal(projected.handoff.title, '自定义交接')
    assert.equal(projected.handoff.open, true)
    assert.equal(projected.handoff.seq, record.seq)
    assert.equal(typeof projected.handoff.time, 'number')
  })

  it('至少一个非空；仅 task 允许并默认标题；缺活动会话报错', async (t) => {
    const h = await makeHarness(t)
    const tool = h.tools.registrations.find(item => item.name === 'kt_handoff')
    await assert.rejects(() => tool.execute({ handoff: '   ', task: '' }, { agent: h.app.agent }), /至少一个非空/u)
    await assert.rejects(() => tool.execute({ handoff: 'x' }, {}), /需要一个活动会话/u)

    const value = await tool.execute({ task: '只给任务' }, { agent: h.app.agent })
    assert.equal(value.started, true)
    assert.equal(value.title, '交接 · 当前会话标题')
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.equal(text, '## 交接\n\n来源会话 ID：session-under-test\n\n## 下一步任务\n\n只给任务')
  })

  it('handoffAutoOpen=false 时记录 open:false；handoffEnabled=false 时工具拒绝', async (t) => {
    const h = await makeHarness(t, { config: { handoffAutoOpen: false } })
    const tool = h.tools.registrations.find(item => item.name === 'kt_handoff')
    await tool.execute({ handoff: '正文' }, { agent: h.app.agent })
    const record = h.app.session.snapshotEvents().find(event => event.type === 'plugin:kt-rewind/handoff')
    assert.equal(record.data.open, false)

    const disabled = await makeHarness(t, { config: { handoffEnabled: false } })
    const offTool = disabled.tools.registrations.find(item => item.name === 'kt_handoff')
    await assert.rejects(() => offTool.execute({ handoff: '正文' }, { agent: disabled.app.agent }), /禁用/u)
    assert.equal(disabled.sessionController.calls.length, 0)
  })
})

describe('/kt-handoff 命令', () => {
  it('用来源会话摘要创建新会话并自动打开（插件记录 open:true）', async (t) => {
    const h = await makeHarness(t)
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '继续做功能 X', assistantText: '做到一半' })
    const result = await executeCommand(h.app.root, h.app.agent, '/kt-handoff 接着写测试')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已创建交接对话「交接 · 当前会话标题」（session session-new-1）/u)
    assert.equal(h.sessionController.calls.filter(call => call.kind === 'create').length, 1)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.match(text, /## 交接/u)
    assert.match(text, /## 下一步任务\n\n接着写测试/u)
    const record = h.app.session.snapshotEvents().find(event => event.type === 'plugin:kt-rewind/handoff')
    assert.ok(record)
    assert.equal(record.data.open, true)
    assert.equal(record.data.to, 'session-new-1')
  })

})

describe('/kt-rewind handoff 子命令（与 /kt-handoff 同入口）', () => {
  it('把“重点”文案原样作为 focus，创建新会话并写打开记录', async (t) => {
    const h = await makeHarness(t)
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '测试子命令别名', assistantText: '好的' })
    const result = await executeCommand(h.app.root, h.app.agent, '/kt-rewind handoff 别名重点：继续跑测试')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已创建交接对话/u)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.match(text, /## 下一步任务\n\n别名重点：继续跑测试/u)
    const record = h.app.session.snapshotEvents().find(event => event.type === 'plugin:kt-rewind/handoff')
    assert.ok(record)
    assert.equal(record.data.open, true)
    // 原命令列表仍包含 handoff 子命令
    const preview = await executeCommand(h.app.root, h.app.agent, '/kt-rewind list')
    assert.equal(preview.kind, 'success')
  })

  it('handoffOptions 返回预设/模型/推理等级/团队协作及来源会话当前选择；WithOptions 按选择创建并设置', async (t) => {
    const createdAgents = new Map()
    const agentPresets = {
      defaultId: 'engineer',
      async list() { return [{ id: 'engineer', name: 'Engineer' }, { id: 'reviewer', name: 'Reviewer' }] },
      presetForSession(session) { return session?.header?.agentPreset === 'engineer' ? 'engineer' : null },
    }
    const modelController = {
      async catalog() {
        return {
          default: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'medium' },
          routableProviders: ['test-provider'],
          groups: [{
            id: 'test-provider', name: 'Test Provider',
            models: [
              { id: 'test-model', name: 'Test Model', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'medium' } },
              { id: 'other-model', name: 'Other Model', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } },
            ],
          }],
          failures: [],
        }
      },
    }
    const agentTeams = {
      enabledCalls: [],
      isEnabled() { return false },
      async setEnabled(agent, enabled) { this.enabledCalls.push({ id: agent.id, enabled }) },
    }
    const agents = { get(id) { return createdAgents.get(id) } }
    const h = await makeHarness(t, { extraServices: { agentPresets, modelController, agentTeams, agents } })
    const originalCreate = h.sessionController.create.bind(h.sessionController)
    h.sessionController.create = async function (request) {
      const result = await originalCreate(request)
      createdAgents.set(result.sessionId, { id: result.sessionId, session: { header: {} } })
      return result
    }
    const remote = h.app.root.get('ktRewind')

    const optionsResult = await remote.handoffOptions('session-cold')
    assert.equal(optionsResult.ok, true, optionsResult.error)
    const info = JSON.parse(optionsResult.json)
    assert.deepEqual(info.presets.map(p => p.id), ['engineer', 'reviewer'])
    assert.equal(info.current.agentPreset, 'engineer')
    assert.equal(info.current.provider, 'test-provider')
    assert.equal(info.current.model, 'test-model')
    assert.equal(info.models.groups[0].models[0].reasoning.defaultEffort, 'medium')
    assert.equal(info.current.teamEnabled, false)
    assert.equal(info.teamAvailable, true)

    // 默认交接（不传 options）也要带入来源会话的预设/模型/当前团队状态
    const defaults = await remote.handoffSession('session-cold', '继续')
    assert.equal(defaults.ok, true, defaults.error)
    let calls = h.sessionController.calls
    assert.deepEqual(calls[0], { kind: 'create', request: { workspaceId: 'ws-1', agentPreset: 'engineer' } })
    assert.equal(calls[1].kind, 'selectModel')
    assert.equal(calls[1].request.provider, 'test-provider')
    assert.equal(calls[1].request.model, 'test-model')
    assert.deepEqual(agentTeams.enabledCalls[0], { id: 'session-new-1', enabled: false })

    // 显式选择预设/模型/effort/团队协作
    const chosen = await remote.handoffSessionWithOptions('session-cold', '', JSON.stringify({
      agentPreset: 'reviewer', provider: 'test-provider', model: 'other-model', reasoningEffort: 'high', teamEnabled: true,
    }))
    assert.equal(chosen.ok, true, chosen.error)
    calls = h.sessionController.calls
    const createCall = calls.find(call => call.kind === 'create' && call.request.agentPreset === 'reviewer')
    assert.ok(createCall, 'create 使用选择的 preset')
    const selectCall = calls.filter(call => call.kind === 'selectModel').at(-1)
    assert.deepEqual(selectCall.request, { sessionId: 'session-new-2', provider: 'test-provider', model: 'other-model', reasoningEffort: 'high' })
    assert.deepEqual(agentTeams.enabledCalls.at(-1), { id: 'session-new-2', enabled: true })

    const bad = await remote.handoffSessionWithOptions('session-cold', '', '{bad json')
    assert.equal(bad.ok, false)
    assert.match(bad.error, /交接选项格式错误/u)
  })
})

describe('handoff 孤儿会话清理、preset 回退与 focus 去重', () => {
  it('prompt 失败时归档刚创建的新会话并返回错误', async (t) => {
    const h = await makeHarness(t)
    const archived = []
    h.workspaceRegistry.archiveSession = async (id) => { archived.push(id) }
    h.sessionController.prompt = async () => { throw new Error('prompt boom') }
    const result = await h.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(result.ok, false)
    assert.match(result.error, /prompt boom/u)
    assert.deepEqual(archived, ['session-new-1'])
  })

  it('selectModel 失败时同样清理孤儿会话', async (t) => {
    const h = await makeHarness(t)
    const archived = []
    h.workspaceRegistry.archiveSession = async (id) => { archived.push(id) }
    h.sessionController.selectModel = async () => { throw new Error('model boom') }
    const result = await h.app.root.get('ktRewind').handoffSessionWithOptions('session-cold', '', JSON.stringify({ provider: 'p', model: 'm' }))
    assert.equal(result.ok, false)
    assert.match(result.error, /model boom/u)
    assert.deepEqual(archived, ['session-new-1'])
  })

  it('继承的源 preset 失效时回退默认 preset；显式选择的 preset 失效则报错', async (t) => {
    const h = await makeHarness(t)
    h.sessionController.create = async function create(request) {
      this.calls.push({ kind: 'create', request })
      if (request.agentPreset !== undefined) throw new Error(`unknown preset ${request.agentPreset}`)
      this.count += 1
      return { sessionId: `session-new-${this.count}` }
    }
    const inherited = await h.app.root.get('ktRewind').handoffSession('session-cold', '')
    assert.equal(inherited.ok, true, inherited.error)
    assert.match(inherited.warning ?? '', /原会话的 agent 预设「engineer」不可用/u)
    assert.equal(h.sessionController.calls.filter(call => call.kind === 'create').length, 2)
    assert.equal(h.sessionController.calls.filter(call => call.kind === 'create')[1].request.agentPreset, undefined)

    const h2 = await makeHarness(t)
    h2.sessionController.create = async function create(request) {
      this.calls.push({ kind: 'create', request })
      if (request.agentPreset === 'ghost') throw new Error('unknown preset ghost')
      this.count += 1
      return { sessionId: `session-new-${this.count}` }
    }
    const explicit = await h2.app.root.get('ktRewind').handoffSessionWithOptions('session-cold', '', JSON.stringify({ agentPreset: 'ghost' }))
    assert.equal(explicit.ok, false)
    assert.match(explicit.error, /unknown preset ghost/u)
    assert.equal(h2.sessionController.calls.filter(call => call.kind === 'create').length, 1)
  })

  it('focus 已出现在摘要里时首条消息不重复追加任务', async (t) => {
    const h = await makeHarness(t, { summary: sevenSectionSummary() })
    const result = await h.app.root.get('ktRewind').handoffSession('session-cold', '下一段重点：补测试')
    assert.equal(result.ok, true, result.error)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.equal(text.split('下一段重点：补测试').length - 1, 1)
    assert.equal(text.includes('## 下一步任务'), false)
  })
})

describe('交接预设不串扰与 deferFirstPrompt', () => {
  it('未加载 options 的回退路径已移除：弹窗即使 options 缺失也走 handoffSessionWithOptions 并携带所选 agentPreset（宿主侧显式预设优先生效）', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const r = await remote.handoffSessionWithOptions('session-cold', '补测试', JSON.stringify({ agentPreset: 'writer', explicitPreset: true }))
    assert.equal(r.ok, true, r.error)
    const createCall = h.sessionController.calls.find(c => c.kind === 'create')
    assert.equal(createCall.request.agentPreset, 'writer')
    const prompt = promptRequest(h.sessionController, 0)
    assert.ok(prompt.content[0].text.includes('## 下一步任务\n\n补测试') || prompt.content[0].text.includes('补测试'))
  })

  it('目标组合与目标预设不一致时在 prompt 前通过 presets.select 纠正；一致时不重复 select', async (t) => {
    const selectCalls = []
    const fakePresets = {
      composedPreset: () => 'squad',
      presetForSession: () => 'engineer',
      async select(agent, presetId) { selectCalls.push(presetId); fakePresets.composedPreset = () => presetId; return presetId },
      list: async () => [{ id: 'engineer' }, { id: 'squad' }, { id: 'writer' }],
      defaultId: 'engineer',
    }
    const h = await makeHarness(t, { extraServices: { agentPresets: fakePresets, agents: { get: (id) => ({ id, ctx: {} }) } } })
    const remote = h.app.root.get('ktRewind')
    const r = await remote.handoffSessionWithOptions('session-cold', '验证预设纠正', JSON.stringify({ agentPreset: 'writer' }))
    assert.equal(r.ok, true, r.error)
    assert.deepEqual(selectCalls, ['writer'], '发现 composedPreset 为 squad 与目标 writer 不一致时调用 select 纠正')
    assert.ok(h.sessionController.calls.some(c => c.kind === 'prompt'), '纠正后继续正常发送首条消息')
  })

  it('deferFirstPrompt=true：不发送首条消息、不代调 selectModel，返回 draftText 供客户端回填输入框', async (t) => {
    const h = await makeHarness(t)
    const remote = h.app.root.get('ktRewind')
    const r = await remote.handoffSessionWithOptions('session-cold', '先不发送的重点', JSON.stringify({ agentPreset: 'writer', deferFirstPrompt: true }))
    assert.equal(r.ok, true, r.error)
    assert.equal(r.deferredPrompt, true)
    assert.equal(typeof r.draftText, 'string')
    assert.ok(r.draftText.includes('## 交接'))
    assert.ok(r.draftText.includes('先不发送的重点'))
    assert.equal(h.sessionController.calls.filter(c => c.kind === 'prompt').length, 0, '不调用 sessionController.prompt 自动开始回合')
    assert.equal(h.sessionController.calls.filter(c => c.kind === 'selectModel').length, 0, 'defer 模式下不代设模型')
    assert.equal(h.sessionController.calls.filter(c => c.kind === 'create').length, 1)
  })
})


describe('交接人设隔离', () => {
it('交接不搬运旧摘要里的 Agent Preset 人设节到 B，但保留用户点名 Must-Keep 项', async (t) => {
  const h = await makeHarness(t)
  // 在来源会话 surface 上放一份含 Agent Preset 节的旧摘要/交接文档
  runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '原对话目标', assistantText: '原对话回复' })
  h.app.session.append('user/message', {
    id: 'old-compact-doc',
    role: 'user',
    content: [{ type: 'text', text: '<compacted-summary>\n## Agent Preset & Working Rules (verbatim)\n\n你是「A 原预设」角色，永远以 A 的人设作答\n\n## User-Pinned Must-Keep Items\n\n- MUST KEEP — 必须保留：上线前先跑回归\n</compacted-summary>' }],
    source: { kind: 'compact-checkpoint' },
  }, { surfaceOp: 'append' })
  await new Promise(r => setTimeout(r, 10))
  const remote = h.app.root.get('ktRewind')
  const r = await remote.handoffSession('session-under-test', '接手新任务')
  assert.equal(r.ok, true, r.error)
  const firstMsg = promptRequest(h.sessionController, 0).content[0].text
  assert.ok(!firstMsg.includes('Agent Preset'), 'B 的首条消息绝不能含 Agent Preset 人设节')
  assert.ok(!firstMsg.includes('A 原预设'), 'B 的首条消息绝不能含 A 的 persona 原话')
  assert.ok(firstMsg.includes('上线前先跑回归'), '用户点名保留项仍保留')
  const summaryInputs = JSON.stringify(h.llm.calls.filter(c => c.kind === 'stream').map(c => c.options?.messages || c.options?.user || ''))
  // 不按标题正则剥除参考摘要原文（防断章取义）；改由提示词明确禁止把人设/规则抄进新文档。
  assert.ok(summaryInputs.includes('上线前先跑回归'), '旧摘要参考原样提供给模型（含 Must-Keep）')
  const systemPrompts = h.llm.calls.filter(c => c.kind === 'stream').map(c => String(c.options?.system ?? '')).join('\n')
  assert.match(systemPrompts, /never write or copy agent persona\/persona rules|never copied here/u, '系统提示词约束不抄写规则/人设')
})
})

describe('三层职责分层：交接接入 A′ + 唯一 7 段内核 + 有界重试 + reason 落盘', () => {
  const SAFE_REASON_CATEGORIES = new Set([
    'skeleton_failed', 'timeout', 'tool_call', 'empty_summary', 'model_failed', 'summary_unavailable',
    '鉴权/配置错误（细节不落盘）',
  ])

  it('骨架校验失败 → 有界重试一次 → 仍失败则结构化降级，且失败 reason 作为可忽略插件记录落盘', async (t) => {
    const h = await makeHarness(t, { summary: '## 目标\n旧版 6 节摘要\n## 当前状态\n未完成' })
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '用户真实诉求：修空壳行', assistantText: '助手结论：已定位根因' })
    const started = Date.now()
    const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '继续')
    assert.equal(result.ok, true, result.error)
    assert.match(result.warning, /自动摘要失败/u)
    assert.equal(h.llm.calls.filter(c => c.kind === 'stream').length, 2, '骨架校验失败时只重试一次')
    assert.ok(Date.now() - started < 10_000, '有界重试总等待远低于 55s 上界')
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.match(text, /自动摘要不可用/u)
    assert.match(text, /用户真实诉求：修空壳行/u)
    assert.match(text, /助手结论：已定位根因/u)
    assert.equal(/助手：（调用工具/u.test(text), false)
    const reasonRecords = h.app.session.snapshotEvents().filter(event => event.type === 'plugin:kt-rewind/handoff-summary-failure')
    assert.equal(reasonRecords.length, 1, '失败 reason 落盘为可忽略插件记录')
    assert.equal(reasonRecords[0].ignorable, true)
    assert.ok(SAFE_REASON_CATEGORIES.has(reasonRecords[0].data.reason), `落盘 reason 必须在白名单内：${reasonRecords[0].data.reason}`)
    assert.equal(typeof reasonRecords[0].data.model, 'string')
    assert.equal(reasonRecords[0].data.attempts, 2)
    assert.equal(JSON.stringify(reasonRecords[0].data).includes('用户真实诉求'), false, '记录不含原始对话正文')
    assert.equal(JSON.stringify(reasonRecords[0].data).includes('旧版 6 节摘要'), false, '记录不含摘要正文片段')
  })

  it('鉴权/配置错误不重试；首条消息仍走结构化降级节选', async (t) => {
    const llmFail = { message: 'Authentication failed: invalid api key' }
    const h = await makeHarness(t, { llmFail })
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '配置错误处理', assistantText: '保持降级可用' })
    const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
    assert.equal(result.ok, true, result.error)
    assert.equal(h.llm.calls.length, 1, '鉴权/配置错误不重试')
    assert.match(result.warning, /Authentication failed/u)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.match(text, /配置错误处理/u)
    assert.equal(/助手：（调用工具/u.test(text), false)
    const reasonRecords = h.app.session.snapshotEvents().filter(event => event.type === 'plugin:kt-rewind/handoff-summary-failure')
    assert.equal(reasonRecords.length, 1)
    assert.equal(reasonRecords[0].data.attempts, 1)
    assert.equal(reasonRecords[0].data.reason, '鉴权/配置错误（细节不落盘）')
    assert.equal(JSON.stringify(reasonRecords[0].data).includes('invalid api key'), false, 'reason 不回显鉴权细节')
  })

  it('外部取消不重试，快速返回降级节选', async (t) => {
    const h = await makeHarness(t, { llmFail: { name: 'AbortError', message: 'aborted' } })
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '取消场景', assistantText: '降级节选' })
    const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
    assert.equal(result.ok, true, result.error)
    assert.equal(h.llm.calls.length, 1, '外部取消不重试')
    assert.match(promptRequest(h.sessionController, 0).content[0].text, /取消场景/u)
    assert.equal(h.app.session.snapshotEvents().filter(event => event.type === 'plugin:kt-rewind/handoff-summary-failure').length, 0, '外部取消不写失败记录')
  })

  it('I-2：错误文本夹带正文片段时，落盘仅写白名单类别', async (t) => {
    const h = await makeHarness(t, { llmFail: { message: 'transient failure with 用户正文机密片段 BODY_MARKER_42' } })
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '用户正文机密片段', assistantText: '助手正文' })
    const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
    assert.equal(result.ok, true, result.error)
    const reasonRecords = h.app.session.snapshotEvents().filter(event => event.type === 'plugin:kt-rewind/handoff-summary-failure')
    assert.equal(reasonRecords.length, 1)
    assert.ok(SAFE_REASON_CATEGORIES.has(reasonRecords[0].data.reason))
    assert.equal(JSON.stringify(reasonRecords[0].data).includes('BODY_MARKER_42'), false)
    assert.equal(JSON.stringify(reasonRecords[0].data).includes('用户正文机密片段'), false)
  })

  it('M-1：55s 边界附近剩余预算不足时不再发起第 2 次调用', async (t) => {
    const h = await makeHarness(t, { config: { handoffSummaryMaxWaitMs: 150 } })
    const slowCalls = []
    h.llm.prepareCall = async (config) => {
      const attempt = slowCalls.length + 1
      slowCalls.push({ attempt, config })
      return {
        config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
        stream: (streamOptions) => (async () => {
          if (attempt === 1) {
            await new Promise(resolve => setTimeout(resolve, 120))
            throw new Error('transient llm failure')
          }
          await new Promise(resolve => streamOptions.signal?.addEventListener?.('abort', resolve, { once: true }))
          throw new Error('aborted')
          return []
        })(),
      }
    }
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '边界用例', assistantText: '降级可用' })
    const started = Date.now()
    const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
    const elapsed = Date.now() - started
    assert.equal(result.ok, true, result.error)
    assert.equal(slowCalls.length, 2, '允许一次有界重试')
    assert.ok(elapsed < 600, `第 2 次只给真实剩余预算而非 1000ms（实测 ${elapsed}ms）`)
    assert.match(promptRequest(h.sessionController, 0).content[0].text, /边界用例/u)
  })

  it('尾部 N 个纯 tool-call 块：交接摘要输入与降级节选空壳行归零，且保留 〔seq:N〕 与用户正文', async (t) => {
    const h = await makeHarness(t, { llmFail: true })
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '保留用户原文', assistantText: '保留助手正文' })
    for (let i = 0; i < 12; i += 1) {
      h.app.session.append('assistant/message', {
        role: 'assistant',
        content: [{ type: 'tool-call', id: `c${i}`, name: 'bash', arguments: JSON.stringify({ cmd: `echo ${i}` }) }],
      }, { surfaceOp: 'append' })
    }
    await new Promise(r => setTimeout(r, 10))
    const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
    assert.equal(result.ok, true, result.error)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.equal((text.match(/（调用工具/gu) ?? []).length, 0)
    assert.match(text, /保留用户原文/u)
    assert.match(text, /保留助手正文/u)
    assert.match(text, /〔seq:\d+〕/u)
    const stream = h.llm.calls.find(c => c.kind === 'stream')
    if (stream) assert.equal((JSON.stringify(stream.options.messages).match(/（调用工具/gu) ?? []).length, 0)
  })
})

describe('阶段 3：三类故障注入与统一错误分级', () => {
  for (const fault of ['timeout', 'empty_summary', 'skeleton_failed', 'max_tokens']) {
    it(`交接路径 ${fault} → 确定性降级，reason 为统一分级类别`, async (t) => {
      const h = await makeHarness(t, { config: { handoffSummaryMaxWaitMs: 150 } })
      const prepareCalls = []
      h.llm.prepareCall = async (config) => {
        prepareCalls.push(config)
        return {
          config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
          stream: () => (async () => {
            if (fault === 'timeout') {
              await new Promise(resolve => setTimeout(resolve, 300))
              throw new Error('aborted')
            }
            const text = fault === 'empty_summary' ? '' : '## 目标\n旧版 6 节骨架\n## 下一步\n继续'
            return [
              { type: 'block-start', index: 0, blockType: 'text' },
              { type: 'text-delta', index: 0, text },
              { type: 'block-end', index: 0, block: { type: 'text', text } },
              { type: 'finish', reason: fault === 'max_tokens' ? { kind: 'max-tokens' } : { kind: 'stop' } },
            ]
          })(),
        }
      }
      runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '故障注入用户正文', assistantText: '故障注入助手正文' })
      const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
      assert.equal(result.ok, true, result.error)
      assert.match(result.warning, /自动摘要失败/u)
      assert.equal(prepareCalls.length, fault === 'timeout' ? 1 : 2, fault === 'timeout' ? '超时耗尽预算不再重试' : '交接仅做一次有界重试')
      const text = promptRequest(h.sessionController, 0).content[0].text
      assert.match(text, /故障注入用户正文/u)
      const records = h.app.session.snapshotEvents().filter(event => event.type === 'plugin:kt-rewind/handoff-summary-failure')
      assert.equal(records.length, 1)
      assert.equal(records[0].data.reason, fault)
      assert.equal(records[0].data.attempts, fault === 'timeout' ? 1 : 2)
    })
  }
})

describe('交接成功路径与链式交接：硬规则块与 pinned 不丢不重', () => {
  it('摘要成功路径保留 <user-hard-rules> 块；把首条交接消息作为下一轮来源时硬规则仍恰好一份、pinned 不吞下一步任务', async (t) => {
    const h = await makeHarness(t)
    runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '必须保留：所有回答用中文\n- 不要改配置', assistantText: '明白' })
    runTurn(h.app.session, { turn: 2, userText: '必须保留：上线前先跑回归', assistantText: '收到' })
    const remote = h.app.root.get('ktRewind')
    const first = await remote.handoffSession('session-under-test', '第一轮交接任务')
    assert.equal(first.ok, true, first.error)
    const hardBlockOf = (text) => {
      const start = text.indexOf('<user-hard-rules>')
      const end = text.indexOf('</user-hard-rules>', start)
      return start >= 0 && end > start ? text.slice(start, end + '</user-hard-rules>'.length) : ''
    }
    const firstText = promptRequest(h.sessionController, 0).content[0].text
    assert.equal(firstText.includes('<user-hard-rules>'), true, '成功路径首条消息带硬规则块\n' + firstText)
    assert.equal(firstText.split('<user-hard-rules>').length - 1, 1)
    assert.equal(firstText.split('</user-hard-rules>').length - 1, 1)
    assert.equal(hardBlockOf(firstText).split('必须保留：所有回答用中文').length - 1, 1)
    assert.equal(hardBlockOf(firstText).split('不要改配置').length - 1, 1)
    assert.equal(firstText.split('## User-Pinned Must-Keep Items (verbatim)').length - 1, 1)

    runTurn(h.app.session, { turn: 3, userText: firstText, assistantText: '继续' })
    const second = await remote.handoffSession('session-under-test', '第二轮交接任务')
    assert.equal(second.ok, true, second.error)
    const secondText = promptRequest(h.sessionController, 1).content[0].text
    assert.equal(secondText.split('<user-hard-rules>').length - 1, 1, '链式交接硬规则块恰好一个\n' + secondText)
    assert.equal(hardBlockOf(secondText).split('必须保留：所有回答用中文').length - 1, 1, '规则原话不重复\n' + hardBlockOf(secondText))
    assert.equal(hardBlockOf(secondText).split('不要改配置').length - 1, 1)
    assert.equal(secondText.split('## User-Pinned Must-Keep Items (verbatim)').length - 1, 1)
    assert.equal(secondText.split('上线前先跑回归').length - 1, 2, 'pinned 原话在硬规则块与 pinned 节各一次，不累积重复')
    assert.equal(secondText.includes('第一轮交接任务'), false, 'pinned 区没有把上一轮下一步任务吞进来')
  })
})

describe('#28：慢模型等待、摘要输入瘦身与降级原因可见', () => {
  it('交接摘要默认等待上限放宽到 120 秒（不切模型）', async () => {
    const { HANDOFF_SUMMARY_MAX_WAIT_MS } = await import('../lib/handoff-host.mjs')
    assert.equal(HANDOFF_SUMMARY_MAX_WAIT_MS, 120_000)
  })

  it('摘要输入瘦身：工具结果原文不进模型输入，助手结论与工具调用目的保留', async (t) => {
    const h = await makeHarness(t)
    const raw = 'ls output\n' + 'v'.repeat(400) + 'RAW_TOOL_INPUT_SECRET' + 'w'.repeat(20_000)
    runTurn(h.app.session, {
      turn: 1, includeSystem: true,
      userText: '请审查这次改动并给出结论',
      assistantText: '审查结论：核心逻辑正确，保留入口函数。VERDICT_KEEP_IN_PROMPT',
      toolTexts: [raw],
    })
    const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
    assert.equal(result.ok, true, result.error)
    assert.equal(result.warning, undefined)
    const stream = h.llm.calls.find(call => call.kind === 'stream')
    assert.ok(stream, '摘要模型应被成功调用')
    const serialized = JSON.stringify(stream.options.messages)
    assert.equal(serialized.includes('RAW_TOOL_INPUT_SECRET'), false, '工具原文不得送入摘要模型')
    assert.equal(serialized.includes('w'.repeat(300)), false, '长工具输出不得送入摘要模型')
    assert.ok(serialized.includes('VERDICT_KEEP_IN_PROMPT'), '助手结论保留')
    assert.match(serialized, /\[Tool result\]/u)
    assert.ok(serialized.length < raw.length, `摘要输入应明显小于原始工具输出（输入 ${serialized.length}，原始 ${raw.length}）`)
  })

  it('降级首条文档把失败原因写给用户：超时与 max_tokens 都能区分', async (t) => {
    for (const [fault, expected] of [['timeout', '模型响应超时'], ['max_tokens', '模型输出达到长度上限']]) {
      const h = await makeHarness(t, { config: { handoffSummaryMaxWaitMs: 150 } })
      h.llm.prepareCall = async (config) => ({
        config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
        stream: () => (async () => {
          if (fault === 'timeout') {
            await new Promise(resolve => setTimeout(resolve, 300))
            throw new Error('aborted')
          }
          const text = '## 目标\n旧版 6 节骨架\n## 下一步\n继续'
          return [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text },
            { type: 'block-end', index: 0, block: { type: 'text', text } },
            { type: 'finish', reason: { kind: 'max-tokens' } },
          ]
        })(),
      })
      runTurn(h.app.session, { turn: 1, includeSystem: true, userText: '写清降级原因', assistantText: '降级也保留结论' })
      const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
      assert.equal(result.ok, true, result.error)
      const text = promptRequest(h.sessionController, 0).content[0].text
      assert.match(text, new RegExp(`自动摘要不可用：${expected}`, 'u'), `首条交接文档应写明原因：${expected}`)
      assert.match(result.warning, new RegExp(expected, 'u'))
    }
  })

  it('降级节选不搬运工具结果原文，但保留助手结论与 seq 指针', async (t) => {
    const h = await makeHarness(t, { llmFail: true })
    const raw = '{"big":"' + 'q'.repeat(400) + 'FALLBACK_RAW_SECRET' + 'p'.repeat(1200) + '"}'
    runTurn(h.app.session, {
      turn: 1, includeSystem: true,
      userText: '请给最终审查结论',
      assistantText: '审查结论：方案可行。FALLBACK_CONCLUSION_KEEP',
      toolTexts: [raw],
    })
    const result = await h.app.root.get('ktRewind').handoffSession('session-under-test', '')
    assert.equal(result.ok, true, result.error)
    const text = promptRequest(h.sessionController, 0).content[0].text
    assert.equal(text.includes('FALLBACK_RAW_SECRET'), false, '降级节选不得出现工具结果原文')
    assert.equal(text.includes('p'.repeat(300)), false, '降级节选不得出现大段 JSON')
    assert.ok(text.includes('FALLBACK_CONCLUSION_KEEP'), '助手结论完整保留')
    assert.match(text, /〔seq:\d+〕/u)
  })
})
