// test/compact-flow.test.mjs — issues #12/#13：compact --then 接续消息、手动压缩取消、客户端状态行 view-model。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { appendUserMessage, derivedTexts, executeCommand, mountPlugin, runTurn } from './helpers/ctx-harness.mjs'
import {
  COMPACT_ALREADY_RUNNING_TEXT,
  COMPACT_CANCELLED_TEXT,
  COMPACT_COMMITTED_TEXT,
  COMPACT_NOT_RUNNING_TEXT,
  buildCompactStatusViewModel,
  compactProgressText,
  createManualCompactionRegistry,
  formatCompactFollowUpFailure,
  formatCompactThenSent,
  normalizeCompactCancelFeedback,
  parseCompactArgs,
  withThenRetryEcho,
} from '../lib/compact-flow.mjs'

const SEVEN_MD = [
  '## Task Overview', '- 实现 X', '',
  '## Progress', '### Done', '- 完成分析', '### In Progress', '- 编码', '### Blocked', 'None.', '',
  '## 技术约束与决策', '- 选方案 A', '',
  '## Errors & Fixes', '- 曾遇到编译错误，修正导入', '',
  '## Active Context', '- src/x.ts', '',
  '## Next Steps', '- 主 Agent 用 send_message 派成员 A 实现', '',
  '## Commitments & Constraints', '- 用户偏好简洁',
].join('\n')

function makeLlm(options = {}, control = {}) {
  const llm = {
    calls: [],
    async prepareCall(config, signal) {
      this.calls.push({ kind: 'prepareCall', config, signal })
      if (options.prepareFail === true) throw new Error('llm down')
      return {
        config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
        stream: (streamOptions) => (async function* () {
          llm.calls.push({ kind: 'stream', options: streamOptions })
          if (typeof control.onStream === 'function') await control.onStream(streamOptions)
          const text = options.text ?? SEVEN_MD
          if (text !== '') {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    },
  }
  return llm
}

function makeController(holder, behavior = {}) {
  return {
    calls: [],
    surfaceBeforeCall: null,
    textsBeforeAppend: null,
    textsAfterAppend: null,
    async prompt(request, signal) {
      this.calls.push({ request, signal })
      const session = holder.session
      this.surfaceBeforeCall = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : []
      this.textsBeforeAppend = derivedTexts(session)
      if (behavior.failBeforeAppend === true) throw new Error(behavior.error ?? 'prompt failed')
      const text = (request?.content ?? []).map(block => block?.text ?? '').join('')
      appendUserMessage(session, text)
      this.textsAfterAppend = derivedTexts(session)
      if (behavior.failAfterAppend === true) throw new Error(behavior.error ?? 'prompt failed')
      return { ok: true }
    },
  }
}

async function makeApp(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-compact-flow-'))
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
  const control = options.control ?? {}
  const llm = makeLlm(options, control)
  const agentDefaultModel = { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) }
  const tools = { registrations: [], register(tool) { this.registrations.push(tool); return () => {} } }
  const holder = { session: null }
  const controller = makeController(holder, options.promptBehavior ?? {})
  const app = await mountPlugin({
    config: {
      dataDir,
      compactReplaceNative: false,
      precompactBackground: false,
      compactKeepTokens: options.compactKeepTokens ?? 2000,
      compactSummaryBatchTokens: options.compactSummaryBatchTokens ?? 60000,
    },
    services: { llm, agentDefaultModel, tools, sessionController: controller },
  })
  t.after(() => app.dispose())
  holder.session = app.session
  return { app, llm, tools, dataDir, controller, control }
}

/** 4 轮对话：compactKeepTokens=2000 时尾部保留最后一整轮，前 3 轮可被压缩。 */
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

function eventsOf(session) {
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return Array.isArray(session.events) ? session.events : []
}

function eventText(event) {
  return (event?.data?.content ?? []).map(block => block?.text ?? '').join('')
}

function snapshot(session) {
  const events = eventsOf(session)
  return {
    surface: Array.isArray(session.surface?.nodes) ? [...session.surface.nodes] : [],
    texts: derivedTexts(session),
    // 测试夹具 executeCommand 会记录 command/run 与 command/done 簿记事件；它们不是压缩副作用，比较零副作用时排除。
    eventCount: events.filter(event => !String(event.type).startsWith('command/')).length,
    compactionTypes: events.filter(event => String(event.type).startsWith('compaction/')).map(event => event.type),
  }
}

async function readArchiveEntries(dataDir) {
  try {
    const index = JSON.parse(await fs.readFile(path.join(dataDir, 'archive', 'index.json'), 'utf8'))
    return Array.isArray(index.entries) ? index.entries : []
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

function makeGate() {
  let markStarted
  let unblock
  const started = new Promise(resolve => { markStarted = resolve })
  const release = new Promise(resolve => { unblock = resolve })
  return { active: false, started, release, markStarted: () => markStarted(), unblock: () => unblock() }
}

describe('compact-flow 纯函数（解析 / in-flight 登记 / 客户端状态 view-model）', () => {
  it('parseCompactArgs：选定 --then 语法，focus 与多行接续消息分开，cancel 精确命中', () => {
    assert.deepEqual(parseCompactArgs(''), { ok: true, kind: 'compact', focus: '', followUp: null })
    assert.deepEqual(parseCompactArgs('  保留所有约束与文件路径 '), { ok: true, kind: 'compact', focus: '保留所有约束与文件路径', followUp: null })
    assert.deepEqual(parseCompactArgs(' 保留约束 --then 继续把测试补齐'), { ok: true, kind: 'compact', focus: '保留约束', followUp: '继续把测试补齐' })
    assert.deepEqual(parseCompactArgs('--then 直接接着说'), { ok: true, kind: 'compact', focus: '', followUp: '直接接着说' })
    assert.deepEqual(parseCompactArgs('重点说明\n--then 第一行\n第二行 保留  空格'), { ok: true, kind: 'compact', focus: '重点说明', followUp: '第一行\n第二行 保留  空格' })
    assert.deepEqual(parseCompactArgs('  cancel '), { ok: true, kind: 'cancel' })
    assert.deepEqual(parseCompactArgs('cancel 其他重点'), { ok: true, kind: 'compact', focus: 'cancel 其他重点', followUp: null })
    // 单词内部的 --thenx 不是旗标；第一条旗标之后的内容原样属于接续消息
    assert.deepEqual(parseCompactArgs('说明 --thenx 保留'), { ok: true, kind: 'compact', focus: '说明 --thenx 保留', followUp: null })
    assert.deepEqual(parseCompactArgs('说明 --then 消息里的 --then 字样'), { ok: true, kind: 'compact', focus: '说明', followUp: '消息里的 --then 字样' })
    const missing = parseCompactArgs('重点 --then   ')
    assert.equal(missing.ok, false)
    assert.equal(missing.kind, 'compact')
    assert.match(missing.error, /--then 后缺少接续消息/u)
    assert.match(missing.error, /未开始压缩/u)
  })

  it('createManualCompactionRegistry：提交前取消 abort、提交阶段拒绝且不 abort、取消后清场', () => {
    let clock = 1000
    const registry = createManualCompactionRegistry({ now: () => clock })
    assert.equal(registry.size(), 0)
    // 自动接管压缩不经由这里登记：没有手动 in-flight 时明确提示不提供取消
    const idle = registry.cancel('session-a')
    assert.deepEqual(idle, { ok: false, code: 'not-running', message: COMPACT_NOT_RUNNING_TEXT })
    assert.match(idle.message, /自动接管压缩不提供取消/u)

    const record = registry.begin('session-a')
    assert.ok(record)
    assert.equal(record.startedAt, 1000)
    assert.equal(record.phase, 'summarizing')
    assert.equal(record.controller.signal.aborted, false)
    assert.equal(registry.begin('session-a'), null, '同一会话不允许并发第二次手动压缩')
    assert.equal(registry.get('session-a'), record)

    clock = 3500
    const cancelled = registry.cancel('session-a')
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.code, 'cancelled')
    assert.equal(cancelled.message, COMPACT_CANCELLED_TEXT)
    assert.equal(record.controller.signal.aborted, true)
    // 取消幂等（直到宿主清理登记）
    assert.equal(registry.cancel('session-a').ok, true)
    registry.finish('session-a', record)
    assert.equal(registry.size(), 0)
    assert.equal(registry.cancel('session-a').code, 'not-running')

    // 提交阶段：markCommitting 之后拒绝取消，且不 abort 提交信号
    const committing = registry.begin('session-b')
    assert.equal(registry.markCommitting('session-b', committing), true)
    assert.equal(committing.phase, 'committing')
    const refused = registry.cancel('session-b')
    assert.deepEqual(refused, { ok: false, code: 'committed', message: COMPACT_COMMITTED_TEXT })
    assert.equal(committing.controller.signal.aborted, false, '提交阶段不得被取消打断')
    assert.equal(registry.markCommitting('session-b', record), false, '别的 record 不能改阶段')
    registry.finish('session-b', committing)
    assert.equal(registry.size(), 0)
  })

  it('状态行 view-model：手动压缩带取消按钮、自动压缩不提供取消、取消回显文案', () => {
    assert.equal(compactProgressText({ source: 'manual', startedAt: 1000, nowMs: 4400 }), '压缩中… 3s')
    assert.equal(compactProgressText({ source: 'manual', startedAt: 1000, nowMs: 900 }), '压缩中… 0s')
    assert.equal(compactProgressText({ source: 'auto', startedAt: 1000, nowMs: 12800 }), '自动压缩中… 11s')

    const runningManual = buildCompactStatusViewModel({ running: { source: 'manual', startedAt: 10_000 }, nowMs: 14_000 })
    assert.deepEqual(runningManual, {
      visible: true, state: 'running', tone: 'progress', text: '压缩中… 4s',
      action: { id: 'compactCancel', label: '取消', enabled: true },
    })

    const runningAuto = buildCompactStatusViewModel({ running: { source: 'auto', startedAt: 10_000 }, nowMs: 14_000 })
    assert.deepEqual(runningAuto, {
      visible: true, state: 'running', tone: 'progress', text: '自动压缩中… 4s', action: null,
    })

    assert.deepEqual(buildCompactStatusViewModel({ running: null, nowMs: 100 }), { visible: false, state: 'idle', tone: 'neutral', text: '', action: null })

    const cancelledView = buildCompactStatusViewModel({ running: null, nowMs: 100, cancelFeedback: { ok: true, text: COMPACT_CANCELLED_TEXT } })
    assert.deepEqual(cancelledView, { visible: true, state: 'feedback', tone: 'success', text: '已取消，上下文未变', action: null })
    const committedView = buildCompactStatusViewModel({ running: null, nowMs: 100, cancelFeedback: { ok: false, error: COMPACT_COMMITTED_TEXT } })
    assert.deepEqual(committedView, { visible: true, state: 'feedback', tone: 'error', text: '压缩已提交，不可取消', action: null })
    const idleView = buildCompactStatusViewModel({ running: null, nowMs: 100, cancelFeedback: { ok: false, error: COMPACT_NOT_RUNNING_TEXT } })
    assert.equal(idleView.text, COMPACT_NOT_RUNNING_TEXT)

    assert.deepEqual(normalizeCompactCancelFeedback({ ok: true }), { ok: true, text: COMPACT_CANCELLED_TEXT })
    assert.deepEqual(normalizeCompactCancelFeedback({ ok: false, error: COMPACT_COMMITTED_TEXT }), { ok: false, text: COMPACT_COMMITTED_TEXT })
    assert.deepEqual(normalizeCompactCancelFeedback(null), { ok: false, text: COMPACT_NOT_RUNNING_TEXT })
  })

  it('文案助手：失败回显原文、无 then 原样、触发失败区分是否已写入会话', () => {
    assert.equal(withThenRetryEcho('压缩失败（未修改会话）', null), '压缩失败（未修改会话）')
    assert.equal(withThenRetryEcho('压缩失败（未修改会话）', '   '), '压缩失败（未修改会话）')
    assert.equal(withThenRetryEcho('压缩失败（未修改会话）', '接着做下一步'), '压缩失败（未修改会话）\n接续消息未发送，原文可重试：接着做下一步')
    assert.equal(formatCompactThenSent('已压缩', ''), '已压缩')
    assert.match(formatCompactThenSent('已压缩', '继续'), /接续消息已作为用户消息发送并开启新一轮：继续/u)
    assert.match(formatCompactFollowUpFailure('已压缩', '继续', 'boom', true), /已写入会话（真实用户消息）.*可直接重试.*继续/u)
    assert.match(formatCompactFollowUpFailure('已压缩', '继续', 'boom', false), /未能发送到会话.*原文可重试：继续/u)
    assert.match(COMPACT_ALREADY_RUNNING_TEXT, /compact cancel/u)
  })
})

describe('compact --then 接续消息（issue #12）', () => {
  it('压缩成功后经宿主正常 prompt 路径把接续消息作为真实用户消息写入并开启新轮，使用压缩后上下文', async (t) => {
    const { app, llm, controller } = await makeApp(t)
    const { t1, t2, t3 } = runFourTurns(app)
    const thenText = '继续把测试补齐\n第二行补充'
    const focus = '保留所有约束与文件路径'
    const result = await executeCommand(app.root, app.agent, `/kt-rewind compact ${focus} --then ${thenText}`)
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已压缩 \d+ 个节点/u)
    assert.match(result.text, /接续消息已作为用户消息发送并开启新一轮/u)
    assert.ok(result.text.includes('继续把测试补齐\n第二行补充'), '成功回执含接续消息原文')

    // 摘要模型请求只看到 focus，接续消息不进摘要提示
    const streamCalls = llm.calls.filter(call => call.kind === 'stream')
    assert.equal(streamCalls.length, 1)
    const streamOptions = streamCalls[0].options
    assert.equal(streamOptions.purpose, 'compaction')
    const summaryPrompt = streamOptions.messages.at(-1).content[0].text
    assert.match(summaryPrompt, /保留所有约束与文件路径/u, 'focus 进入摘要指引')
    for (const call of streamCalls) {
      const promptText = call.options.messages.at(-1).content[0].text
      assert.equal(promptText.includes('继续把测试补齐'), false, '接续消息不进入摘要提示')
      assert.equal(promptText.includes('第二行补充'), false, '接续消息多行内容不进入摘要提示')
      assert.equal(call.options.system.includes('继续把测试补齐'), false, '接续消息不进入摘要系统提示')
    }

    // 接续消息不进压缩文档、不被本次压缩遮蔽
    const texts = derivedTexts(app.session)
    const compactText = texts.find(text => text.includes('<compacted-summary>'))
    assert.ok(compactText, '生成压缩交接文档')
    assert.equal(compactText.includes('继续把测试补齐'), false, '接续消息不写入压缩摘要文档')
    assert.equal(compactText.includes('第二行补充'), false, '接续消息多行内容不写入压缩摘要文档')

    // 走宿主正常 prompt 路径：真实请求参数，不伪造 source
    assert.equal(controller.calls.length, 1, '压缩成功后触发一次 prompt')
    const { request } = controller.calls[0]
    assert.equal(request.sessionId, String(app.session.id))
    assert.equal(request.mode, 'queue')
    assert.equal(typeof request.requestId, 'string')
    assert.ok(request.requestId.length > 0)
    assert.deepEqual(request.content, [{ type: 'text', text: thenText }])
    assert.equal(request.content.map(block => block.text).join('').includes('保留所有约束与文件路径'), false, 'focus 不进入接续消息')

    // prompt 调用时上下文已是压缩后的可见区间：含压缩文档 + 新用户消息，不含被遮蔽的旧轮次
    const events = eventsOf(app.session)
    const markerEvent = events.find(event => event.type === 'user/message' && String(event.data?.source?.kind || '').includes('compact'))
    assert.ok(markerEvent, 'replace 标记事件存在')
    const compactionEnd = events.filter(event => event.type === 'compaction/end').at(-1)
    assert.ok(compactionEnd, 'compaction/end 已闭合')
    assert.ok(controller.surfaceBeforeCall.includes(markerEvent.seq), 'prompt 前 surface 已切到压缩后区间')
    for (const seq of [t1.userEvent.seq, t2.userEvent.seq, t3.userEvent.seq]) {
      assert.equal(controller.surfaceBeforeCall.includes(seq), false, `旧消息 seq ${seq} 不在 prompt 时可见区间`)
    }
    const promptTexts = controller.textsBeforeAppend
    const promptCompactIdx = promptTexts.findIndex(text => text.includes('<compacted-summary>'))
    assert.ok(promptCompactIdx >= 0, 'prompt 时可见上下文含压缩交接文档')
    const promptRetained = promptTexts.slice(promptCompactIdx + 1).join('\n')
    for (const gone of ['第一轮暗号 alpha', '第二轮暗号 beta', '第三轮暗号 delta']) {
      assert.equal(promptRetained.includes(gone), false, `被压缩的 ${gone} 不再作为保留上下文出现`)
      assert.equal(promptTexts.some(text => text.includes(gone) && !text.includes('<compacted-summary>')), false)
    }
    assert.match(promptRetained, /第四轮暗号 epsilon/u, '保留的尾部轮次仍在上下文')
    const afterTexts = controller.textsAfterAppend.join('\n')
    assert.ok(afterTexts.includes('继续把测试补齐\n第二行补充'), '新用户消息进入压缩后上下文')

    // 会话日志里恰好一条由宿主写入的真实用户消息，seq 在压缩结束之后，source.kind='user'
    const afterEnd = events.filter(event => event.seq > compactionEnd.seq && event.type === 'user/message')
    const followEvents = afterEnd.filter(event => eventText(event).includes('继续把测试补齐'))
    assert.equal(followEvents.length, 1, '只追加一条接续用户消息')
    assert.equal(followEvents[0].data?.source?.kind, 'user', '是真实用户消息，不伪造 compact source')
    assert.equal(followEvents[0].data?.role, 'user')
    assert.equal(eventText(followEvents[0]), thenText)
    for (const event of events.filter(item => item.seq <= compactionEnd.seq && item.type === 'user/message')) {
      assert.equal(eventText(event).includes('继续把测试补齐'), false, '接续消息不在被压缩的历史里')
    }
  })

  it('--then 空消息/历史不足/模型失败：不发送接续消息、会话零变化、原文回显可重试', async (t) => {
    // 1) --then 后没有消息：解析阶段拒绝，不调用 LLM/不写会话
    {
      const { app, llm, controller } = await makeApp(t)
      runFourTurns(app)
      const before = snapshot(app.session)
      const result = await executeCommand(app.root, app.agent, '/kt-rewind compact 重点 --then   ')
      assert.equal(result.kind, 'error')
      assert.match(result.text, /--then 后缺少接续消息/u)
      assert.match(result.text, /未开始压缩/u)
      assert.equal(controller.calls.length, 0)
      assert.equal(llm.calls.filter(call => call.kind === 'stream').length, 0)
      assert.deepEqual(snapshot(app.session), before)
    }
    // 2) 历史不足：不发送、回显原文
    {
      const { app, controller } = await makeApp(t)
      runTurn(app.session, { turn: 1, includeSystem: true, userText: 'u1', assistantText: 'a1' })
      const before = snapshot(app.session)
      const result = await executeCommand(app.root, app.agent, '/kt-rewind compact 重点 --then 历史不足时的接续')
      assert.equal(result.kind, 'error')
      assert.match(result.text, /没有更早的历史可压缩/u)
      assert.match(result.text, /接续消息未发送，原文可重试：历史不足时的接续/u)
      assert.equal(controller.calls.length, 0)
      assert.deepEqual(snapshot(app.session), before)
    }
    // 3) 摘要模型失败：不发送、回显原文、会话零变化
    {
      const { app, controller } = await makeApp(t, { prepareFail: true })
      runFourTurns(app)
      const before = snapshot(app.session)
      const result = await executeCommand(app.root, app.agent, '/kt-rewind compact 重点 --then 模型失败时的接续')
      assert.equal(result.kind, 'error')
      assert.match(result.text, /llm down/u)
      assert.match(result.text, /未修改会话/u)
      assert.match(result.text, /接续消息未发送，原文可重试：模型失败时的接续/u)
      assert.equal(controller.calls.length, 0)
      assert.deepEqual(snapshot(app.session), before)
      assert.equal(eventsOf(app.session).some(event => event.type === 'user/message' && eventText(event).includes('模型失败时的接续')), false)
    }
  })

  it('无 --then 回归：不触发 prompt、不追加用户消息、成功文案保持原有格式；帮助列出 --then 与 cancel', async (t) => {
    const { app, controller } = await makeApp(t)
    runFourTurns(app)
    const eventsBefore = eventsOf(app.session).length
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact 保留所有约束与文件路径')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /^kt-rewind compact: 已压缩 \d+ 个节点/u)
    assert.match(result.text, /交接文档 \d+ 字已写入上下文/u)
    assert.equal(result.text.includes('接续消息'), false, '无 then 时文案不出现接续消息字样')
    assert.equal(controller.calls.length, 0, '无 then 不触发 prompt')
    const appended = eventsOf(app.session).slice(eventsBefore)
    assert.equal(appended.some(event => event.type === 'user/message' && !String(event.data?.source?.kind || '').includes('compact')), false, '只追加压缩标记消息，不追加用户接续消息')

    // 命令帮助写明 --then 语法与 compact cancel
    const usage = await executeCommand(app.root, app.agent, '/kt-rewind selfcheck')
    assert.equal(usage.kind, 'success')
    const hint = await executeCommand(app.root, app.agent, '/kt-rewind nope')
    assert.equal(hint.kind, 'error')
    assert.match(hint.text, /compact \[重点\] \[--then <接续消息>\] \| compact cancel/u)
  })

  it('压缩成功但触发新一轮失败：接续消息已在会话中（真实用户消息），用户可直接重试', async (t) => {
    const behavior = { failAfterAppend: true, error: '模拟轮次触发失败' }
    const { app, controller } = await makeApp(t, { promptBehavior: behavior })
    runFourTurns(app)
    const result = await executeCommand(app.root, app.agent, '/kt-rewind compact --then 接着做第二步')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /已压缩 \d+ 个节点/u, '压缩本身已完成')
    assert.match(result.text, /接续消息已写入会话（真实用户消息）/u)
    assert.match(result.text, /模拟轮次触发失败/u)
    assert.match(result.text, /可直接重试或重新发送：接着做第二步/u)
    assert.equal(controller.calls.length, 1)

    const events = eventsOf(app.session)
    const eventsTypes = events.map(event => event.type)
    const endSeq = events.filter(event => event.type === 'compaction/end').at(-1).seq
    const userEvents = events.filter(event => event.seq > endSeq && event.type === 'user/message')
    assert.equal(userEvents.length, 1)
    assert.equal(userEvents[0].data?.source?.kind, 'user')
    assert.equal(eventText(userEvents[0]), '接着做第二步')
    const visibleTexts = derivedTexts(app.session)
    const compactIdx = visibleTexts.findIndex(text => text.includes('<compacted-summary>'))
    assert.ok(compactIdx >= 0, '压缩交接文档仍在可见上下文')
    assert.ok(visibleTexts.slice(compactIdx + 1).join('\n').includes('接着做第二步'))
    const retained = visibleTexts.slice(compactIdx + 1).join('\n')
    for (const gone of ['第一轮暗号 alpha', '第二轮暗号 beta', '第三轮暗号 delta']) {
      assert.equal(retained.includes(gone), false, `被压缩的 ${gone} 不残留在保留上下文`)
    }
    assert.ok(eventsTypes.includes('compaction/end'))

    // 用户在会话中直接重试（宿主正常 prompt 再次接收同一条消息）可成功
    behavior.failAfterAppend = false
    const retry = await controller.prompt({ requestId: 'retry-1', sessionId: String(app.session.id), mode: 'queue', content: [{ type: 'text', text: '接着做第二步' }] }, new AbortController().signal)
    assert.equal(retry.ok, true)
    assert.equal(controller.calls.length, 2)
    assert.ok(derivedTexts(app.session).join('\n').includes('接着做第二步'))
  })
})

describe('手动压缩取消（issue #13）', () => {
  it('命令 compact cancel：摘要中途取消零副作用、旧摘要完好、取消后立即再压缩成功', async (t) => {
    const gate = makeGate()
    const control = { onStream: async () => { if (!gate.active) return; gate.markStarted(); await gate.release } }
    const { app, controller, dataDir } = await makeApp(t, { control })
    runFourTurns(app)
    // 先完成一次压缩，形成旧摘要
    const first = await executeCommand(app.root, app.agent, '/kt-rewind compact')
    assert.equal(first.kind, 'success', first.text)
    const entriesAfterFirst = await readArchiveEntries(dataDir)
    assert.equal(entriesAfterFirst.length, 1)
    runTurn(app.session, { turn: 5, userText: '第五轮暗号 theta\n' + '壬'.repeat(6000), assistantText: '第五轮回答\n' + '癸'.repeat(3000) })
    runTurn(app.session, { turn: 6, userText: '第六轮最新暗号 omega\n' + '子'.repeat(6000), assistantText: '第六轮回答\n' + '丑'.repeat(3000) })
    const beforeCancel = snapshot(app.session)

    gate.active = true
    const pending = executeCommand(app.root, app.agent, '/kt-rewind compact 取消测试重点 --then 不应发送的接续')
    await gate.started
    const cancel = await executeCommand(app.root, app.agent, '/kt-rewind compact cancel')
    assert.equal(cancel.kind, 'success', cancel.text)
    assert.match(cancel.text, /已取消，上下文未变/u)
    gate.active = false
    gate.unblock()
    const cancelled = await pending
    assert.equal(cancelled.kind, 'error')
    assert.match(cancelled.text, /已取消，上下文未变/u)
    assert.match(cancelled.text, /未修改会话/u)
    assert.match(cancelled.text, /接续消息未发送，原文可重试：不应发送的接续/u)
    assert.equal(controller.calls.length, 0, '取消的压缩不发送接续消息')

    // 提交前取消：无标记事件、surface 不变、旧摘要完好、归档不增
    assert.deepEqual(snapshot(app.session), beforeCancel, '取消是零副作用：事件数/surface/可见文本/生命周期事件全部不变')
    assert.equal((await readArchiveEntries(dataDir)).length, entriesAfterFirst.length)
    const textsAfterCancel = derivedTexts(app.session)
    const oldCompact = textsAfterCancel.find(text => text.includes('<compacted-summary>'))
    assert.ok(oldCompact, '旧摘要仍完好')
    assert.ok(oldCompact.includes('## Task Overview'), '旧摘要正文未被破坏')
    assert.equal(textsAfterCancel.some(text => text.includes('不应发送的接续')), false)

    // 取消后再查：没有进行中的手动压缩；自动压缩不提供取消
    const idleCancel = await executeCommand(app.root, app.agent, '/kt-rewind compact cancel')
    assert.equal(idleCancel.kind, 'error')
    assert.match(idleCancel.text, /当前没有进行中的手动压缩；自动接管压缩不提供取消/u)

    // 取消后立即再压缩可正常完成（同一个会话，in-flight 已清理）
    const again = await executeCommand(app.root, app.agent, '/kt-rewind compact 取消后重压 --then 现在继续')
    assert.equal(again.kind, 'success', again.text)
    assert.match(again.text, /已压缩 \d+ 个节点/u)
    assert.match(again.text, /接续消息已作为用户消息发送并开启新一轮：现在继续/u)
    assert.equal(controller.calls.length, 1)
    assert.equal((await readArchiveEntries(dataDir)).length, entriesAfterFirst.length + 1)
    const finalTexts = derivedTexts(app.session).join('\n')
    assert.ok(finalTexts.includes('<compacted-summary>'))
    assert.ok(finalTexts.includes('现在继续'))
  })

  it('Remote compactCancel：摘要中途取消成功并清场，空闲/未知会话给出明确错误', async (t) => {
    const gate = makeGate()
    const control = { onStream: async () => { if (!gate.active) return; gate.markStarted(); await gate.release } }
    const { app, controller } = await makeApp(t, { control })
    runFourTurns(app)
    const before = snapshot(app.session)
    gate.active = true
    const pending = executeCommand(app.root, app.agent, '/kt-rewind compact --then 远程取消失败不应发送')
    await gate.started
    const remote = app.root.get('ktRewind')
    const cancelResult = await remote.compactCancel(String(app.session.id))
    assert.deepEqual(cancelResult, { ok: true, text: COMPACT_CANCELLED_TEXT })
    gate.active = false
    gate.unblock()
    const cancelled = await pending
    assert.equal(cancelled.kind, 'error')
    assert.match(cancelled.text, /已取消，上下文未变/u)
    assert.match(cancelled.text, /接续消息未发送，原文可重试：远程取消失败不应发送/u)
    assert.equal(controller.calls.length, 0)
    assert.deepEqual(snapshot(app.session), before)

    const idle = await remote.compactCancel(String(app.session.id))
    assert.deepEqual(idle, { ok: false, error: COMPACT_NOT_RUNNING_TEXT })
    const missing = await remote.compactCancel('no-such-session')
    assert.equal(missing.ok, false)
    assert.match(missing.error, /找不到会话/u)
    // 现有 tidyCall 通道同样可路由取消（client 可经此接线，无需新增 wire 描述符）
    const viaTidy = await remote.tidyCall(JSON.stringify({ op: 'compactCancel', sessionId: String(app.session.id) }))
    assert.equal(viaTidy.ok, false)
    assert.equal(viaTidy.error, COMPACT_NOT_RUNNING_TEXT)
  })

  it('提交阶段取消被拒绝并提示「已提交，不可取消」，压缩完整提交无半提交', async (t) => {
    const { app, controller, dataDir } = await makeApp(t)
    runFourTurns(app)
    const originalAppend = app.session.append
    let cancelPromise = null
    let hookFired = 0
    app.session.append = (type, ...rest) => {
      const out = originalAppend.call(app.session, type, ...rest)
      if (type === 'compaction/start' && hookFired === 0) {
        hookFired += 1
        cancelPromise = app.root.get('ktRewind').compactCancel(String(app.session.id))
      }
      return out
    }
    let result
    try {
      result = await executeCommand(app.root, app.agent, '/kt-rewind compact 提交阶段测试 --then 提交后继续')
    } finally {
      app.session.append = originalAppend
    }
    assert.equal(hookFired, 1)
    assert.ok(cancelPromise, '提交已开始后收到取消请求')
    const cancelResult = await cancelPromise
    assert.deepEqual(cancelResult, { ok: false, error: COMPACT_COMMITTED_TEXT })

    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /已压缩 \d+ 个节点/u)
    assert.match(result.text, /接续消息已作为用户消息发送并开启新一轮：提交后继续/u)
    assert.equal(controller.calls.length, 1, '提交未被取消打断，随后正常开启接续轮')

    const events = eventsOf(app.session)
    const startEvents = events.filter(event => event.type === 'compaction/start')
    const summaryEvents = events.filter(event => event.type === 'compaction/summary')
    const endEvents = events.filter(event => event.type === 'compaction/end')
    assert.equal(startEvents.length, 1)
    assert.equal(summaryEvents.length, 1)
    assert.equal(endEvents.length, 1)
    assert.equal(endEvents[0].data?.error, undefined, 'compaction/end 无错误，完整闭合')
    const markerEvent = events.find(event => event.type === 'user/message' && String(event.data?.source?.kind || '').includes('compact'))
    assert.ok(markerEvent, 'replace 标记完整写入')
    assert.ok(app.session.surface.nodes.includes(markerEvent.seq))
    const compactText = derivedTexts(app.session).find(text => text.includes('<compacted-summary>'))
    assert.ok(compactText && compactText.includes('</compacted-summary>'))
    const entries = await readArchiveEntries(dataDir)
    assert.equal(entries.length, 1, '归档完整写入一次')
    // 接续消息也已在提交结束后作为真实用户消息写入
    const endSeq = endEvents[0].seq
    const follow = events.filter(event => event.seq > endSeq && event.type === 'user/message')
    assert.equal(follow.length, 1)
    assert.equal(follow[0].data?.source?.kind, 'user')
    assert.equal(eventText(follow[0]), '提交后继续')
    // 提交完成后 in-flight 已清理，再取消提示空闲
    const after = await app.root.get('ktRewind').compactCancel(String(app.session.id))
    assert.deepEqual(after, { ok: false, error: COMPACT_NOT_RUNNING_TEXT })
  })
})
