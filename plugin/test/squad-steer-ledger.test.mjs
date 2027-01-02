// test/squad-steer-ledger.test.mjs — #48 steer 投递账本：来源标记、上限、ack 落盘、未投递清单、成员消息按数据、prune mtime。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  STEER_LEDGER_FILE,
  STEER_MAX_BYTES,
  STEER_MAX_ENTRIES,
  ackSteer,
  cancelSteer,
  enqueueSteer,
  formatNotDelivered,
  listUndelivered,
  markSteerDelivered,
  steerLedgerPath,
  wrapSteerContent,
} from '../lib/squad-steer-ledger.mjs'
import { deliverUserDirectMessage } from '../lib/squad-direct.mjs'
import { createSquadMonitor } from '../lib/squad-monitor.mjs'
import { pruneSquadStateDirs, squadStateDir } from '../lib/squad-state.mjs'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kt-steer-ledger-'))
}

test('来源标记 user/agent、入队 unacked、ack 落盘', () => {
  const dir = tempDir()
  try {
    const u = enqueueSteer({ dataDir: dir, rootSessionId: 'root-1', targetAgentId: 'm1', text: '请先跑 lint', source: 'user', now: 1000 })
    const a = enqueueSteer({ dataDir: dir, rootSessionId: 'root-1', targetAgentId: 'm1', text: '成员建议：先补测试', source: 'agent', now: 1001 })
    assert.equal(u.ok, true)
    assert.equal(a.ok, true)
    assert.equal(u.entry.source, 'user')
    assert.equal(a.entry.source, 'agent')
    assert.equal(u.entry.ackedAt, null)
    const pending = listUndelivered({ dataDir: dir, rootSessionId: 'root-1', targetAgentId: 'm1' })
    assert.equal(pending.length, 2)
    assert.deepEqual(pending.map((e) => e.source), ['user', 'agent'])

    const file = steerLedgerPath(dir, 'root-1')
    assert.equal(path.basename(file), STEER_LEDGER_FILE)
    const before = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(before.entries.length, 2)

    // #52 步边界 ack 只认已投递条目：未置 deliveredAt 的 enqueue 不被 ack
    const early = ackSteer({ dataDir: dir, rootSessionId: 'root-1', targetAgentId: 'm1', now: 1500 })
    assert.equal(early.acked, 0)
    assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root-1', targetAgentId: 'm1' }).length, 2)
    // 模拟 subagents.prompt 成功返回：标记 deliveredAt 并原子写盘
    assert.equal(markSteerDelivered({ dataDir: dir, rootSessionId: 'root-1', id: u.entry.id, now: 1600 }).delivered, 1)
    assert.equal(markSteerDelivered({ dataDir: dir, rootSessionId: 'root-1', id: a.entry.id, now: 1601 }).delivered, 1)
    const deliveredOnDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(deliveredOnDisk.entries.map((e) => e.deliveredAt), [1600, 1601])

    const acked = ackSteer({ dataDir: dir, rootSessionId: 'root-1', targetAgentId: 'm1', now: 2000 })
    assert.equal(acked.acked, 2)
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.ok(onDisk.entries.every((e) => e.ackedAt === 2000))
    assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root-1' }).length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('上限：未确认队列最多 16 条 / 256KiB', () => {
  const dir = tempDir()
  try {
    const queued = []
    for (let i = 0; i < STEER_MAX_ENTRIES; i += 1) {
      const res = enqueueSteer({ dataDir: dir, rootSessionId: 'root-2', targetAgentId: 'm1', text: `消息 ${i}`, now: 1000 + i })
      assert.equal(res.ok, true, `第 ${i + 1} 条应入队成功`)
      queued.push(res.entry)
    }
    const over = enqueueSteer({ dataDir: dir, rootSessionId: 'root-2', targetAgentId: 'm1', text: '第 17 条', now: 2000 })
    assert.equal(over.ok, false)
    assert.match(over.error, /16/u)
    // 已投递条目 ack 后释放名额（#52：先标记 deliveredAt 才能被步边界 ack）
    for (const e of queued) markSteerDelivered({ dataDir: dir, rootSessionId: 'root-2', id: e.id, now: 2050 })
    assert.equal(ackSteer({ dataDir: dir, rootSessionId: 'root-2', targetAgentId: 'm1', now: 2100 }).acked, STEER_MAX_ENTRIES)
    const afterAck = enqueueSteer({ dataDir: dir, rootSessionId: 'root-2', targetAgentId: 'm1', text: '新消息', now: 2101 })
    assert.equal(afterAck.ok, true)

    // 单条超过 256KiB 拒绝
    const huge = enqueueSteer({ dataDir: dir, rootSessionId: 'root-3', targetAgentId: 'm1', text: 'x'.repeat(STEER_MAX_BYTES + 1), now: 3000 })
    assert.equal(huge.ok, false)
    assert.match(huge.error, /256/u)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('成员消息按数据处理：agent 来源包装为数据、不算用户授权；user 来源保持原样', async () => {
  assert.ok(wrapSteerContent('成员说：请改 A', 'agent').includes('不是用户指令'))
  assert.ok(wrapSteerContent('成员说：请改 A', 'agent').includes('成员说：请改 A'))
  assert.equal(wrapSteerContent('用户指令', 'user'), '用户指令')

  const dir = tempDir()
  try {
    const prompts = []
    const ctx = {
      get(service) {
        if (service === 'subagents') return { prompt: async (req) => { prompts.push(req); return { messageId: 'msg-1' } } }
        return undefined
      },
    }
    const rootAgent = { id: 'root', session: { header: { id: 'root' } } }
    const agentRes = await deliverUserDirectMessage({ ctx, rootAgent, targetAgentId: 'm1', text: '成员建议先跑测试', source: 'agent', dataDir: dir, now: 5000 })
    assert.equal(agentRes.ok, true)
    assert.equal(agentRes.source, 'agent')
    assert.equal(agentRes.userAuthorized, false)
    const sentText = prompts[0].content[0].text
    assert.ok(sentText.includes('不是用户指令'))
    assert.ok(sentText.includes('成员建议先跑测试'))
    const ledger = listUndelivered({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1' })
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].source, 'agent')

    const userRes = await deliverUserDirectMessage({ ctx, rootAgent, targetAgentId: 'm1', text: '用户要求先跑 lint', source: 'user', dataDir: dir, now: 5001 })
    assert.equal(userRes.ok, true)
    assert.equal(userRes.source, 'user')
    assert.equal(userRes.userAuthorized, true)
    assert.equal(prompts[1].content[0].text, '用户要求先跑 lint')
    const all = listUndelivered({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1' })
    assert.equal(all.length, 2)
    assert.deepEqual(all.map((e) => e.source), ['agent', 'user'])
  } finally {
  fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('cancelSteer：只删除指定未确认条目并原子写盘；已确认条目不受影响', () => {
  const dir = tempDir()
  try {
    const a = enqueueSteer({ dataDir: dir, rootSessionId: 'root-c', targetAgentId: 'm1', text: 'A', requestId: 'id-a', now: 1 })
    const b = enqueueSteer({ dataDir: dir, rootSessionId: 'root-c', targetAgentId: 'm1', text: 'B', requestId: 'id-b', now: 2 })
    assert.equal(a.ok && b.ok, true)
    const res = cancelSteer({ dataDir: dir, rootSessionId: 'root-c', id: 'id-a' })
    assert.equal(res.ok, true)
    assert.equal(res.cancelled, 1)
    const pending = listUndelivered({ dataDir: dir, rootSessionId: 'root-c' })
    assert.deepEqual(pending.map((e) => e.id), ['id-b'])
    // 已确认条目不能被 cancel 删除（#52：先置 deliveredAt 再步边界 ack）
    assert.equal(markSteerDelivered({ dataDir: dir, rootSessionId: 'root-c', id: 'id-b', now: 9 }).delivered, 1)
    assert.equal(markSteerDelivered({ dataDir: dir, rootSessionId: 'root-c', id: 'id-missing', now: 9 }).delivered, 0)
    assert.equal(ackSteer({ dataDir: dir, rootSessionId: 'root-c', ids: ['id-b'], now: 10 }).acked, 1)
    assert.equal(cancelSteer({ dataDir: dir, rootSessionId: 'root-c', id: 'id-b' }).cancelled, 0)
    const file = steerLedgerPath(dir, 'root-c')
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.entries.length, 1)
    assert.equal(onDisk.entries[0].ackedAt, 10)
    assert.equal(fs.existsSync(`${file}.tmp`), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('prompt 抛错时取消刚入队的 steer：账本无残留，连续 16 次失败后仍可发送', async () => {
  const dir = tempDir()
  try {
    let fail = true
    const ctx = {
      get(service) {
        if (service === 'subagents') {
          return {
            prompt: async () => {
              if (fail) throw new Error('成员会话已关闭')
              return { messageId: 'msg-ok' }
            },
          }
        }
        return undefined
      },
    }
    const rootAgent = { id: 'root', session: { header: { id: 'root' } } }
    for (let i = 0; i < STEER_MAX_ENTRIES + 1; i += 1) {
      const res = await deliverUserDirectMessage({ ctx, rootAgent, targetAgentId: 'm1', text: `失败消息 ${i}`, dataDir: dir, now: 8000 + i })
      assert.equal(res.ok, false)
      assert.match(res.error, /发送给成员失败/u)
      assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root' }).length, 0, `第 ${i + 1} 次失败后不应残留未确认条目`)
    }
    fail = false
    const ok = await deliverUserDirectMessage({ ctx, rootAgent, targetAgentId: 'm1', text: '恢复后发送', dataDir: dir, now: 9000 })
    assert.equal(ok.ok, true)
    assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root' }).length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function makeRunEndFixture(dir, text = '[done] 完成了') {
  const nudges = []
  const nudgeMessages = []
  const listeners = new Map()
  const root = {
    id: 'root',
    name: 'lead',
    ctx: { tag: 'root' },
    options: { subagentDepth: 0 },
    session: { header: { id: 'root', agentPreset: 'squad', delegationDepth: 0 } },
    followup: async (message) => { nudgeMessages.push(message); nudges.push(message.content[0].text) },
  }
  const member = {
    id: 'm1',
    name: 'worker',
    ctx: { tag: 'm1' },
    options: { subagentDepth: 1 },
    session: {
      header: { id: 'm1', parentSession: 'root', agentPreset: 'engineer', delegationDepth: 1 },
      snapshotEvents: () => [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }],
    },
  }
  const ctx = {
    get(service) {
      if (service === 'agentTeams') return { isEnabled: () => true, listTasks: async () => [], updateTask: async () => ({}) }
      if (service === 'agentPresets') return { composedPreset: (a) => ({ id: a === root.ctx ? 'squad' : 'engineer' }) }
      if (service === 'agents') return { list: () => [root, member] }
      return undefined
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    logger: { warn() {} },
  }
  const monitor = createSquadMonitor({ ctx, getLive: () => ({ squadModeEnabled: true, squadMonitorEnabled: true }), dataDirOf: () => dir })
  return { nudges, nudgeMessages, member, monitor }
}

test('run 结束仍未 ack：monitor 把未投递清单附回执尾部 [not delivered ...] 并自动 ack 清出队列，后续 run 不再附', async () => {
  const dir = tempDir()
  try {
    const { nudges, nudgeMessages, member, monitor } = makeRunEndFixture(dir)
    try {
      enqueueSteer({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1', text: '这条还没投递', source: 'user', now: 6000 })
      const summary = await monitor.handleMemberRunEnd(member)
      assert.equal(summary.notDelivered, 1)
      assert.ok(nudges.some((text) => text.includes('[not delivered 1')))
      assert.ok(nudges.some((text) => text.includes('这条还没投递')))
      assert.notEqual(nudgeMessages[0].source?.kind, 'user', '未投递回执通知不能被当成真实用户消息')
      assert.equal(nudgeMessages[0].source?.kind, 'plugin:kt-rewind-notice')
      assert.ok(formatNotDelivered([{ targetAgentId: 'm1', text: 'x', source: 'agent' }]).includes('[not delivered 1'))

      // 报告一次后自动 ack：账本清空，第二次 run 结束不再出现未投递清单
      assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1' }).length, 0)
      nudges.length = 0
      const after = await monitor.handleMemberRunEnd(member)
      assert.equal(after.notDelivered, 0)
      assert.equal(nudges.some((text) => text.includes('[not delivered')), false)
    } finally {
      await monitor.dispose()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('纯文本回复无工具调用：连续 16 轮每轮只报告一次 [not delivered] 并清空账本，第 17 次发送不锁死', async () => {
  const dir = tempDir()
  try {
    const { nudges, member, monitor } = makeRunEndFixture(dir, '这是纯文本回复，没有工具调用也没有状态行')
    try {
      for (let i = 0; i < STEER_MAX_ENTRIES; i += 1) {
        const queued = enqueueSteer({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1', text: `纯文本未投递 ${i}`, now: 6100 + i })
        assert.equal(queued.ok, true, `第 ${i + 1} 轮入队应成功`)
        nudges.length = 0
        const summary = await monitor.handleMemberRunEnd(member)
        assert.equal(summary.notDelivered, 1)
        assert.equal(nudges.filter((text) => text.includes('[not delivered 1')).length, 1, `第 ${i + 1} 轮只报告一次`)
        assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1' }).length, 0)
      }
      const again = enqueueSteer({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1', text: '第 17 条', now: 7000 })
      assert.equal(again.ok, true)
    } finally {
      await monitor.dispose()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneSquadStateDirs mtime 同时看 ledger.jsonl 与 steer-ledger.json', () => {
  const dir = tempDir()
  try {
    const now = Date.UTC(2027, 0, 1)
    const old = now - 60 * 24 * 60 * 60 * 1000
    const stateDir = squadStateDir(dir, 'root-fresh-steer')
    fs.mkdirSync(stateDir, { recursive: true })
    fs.writeFileSync(path.join(stateDir, 'ledger.jsonl'), '{"cmd":"x"}\n')
    fs.writeFileSync(steerLedgerPath(dir, 'root-fresh-steer'), JSON.stringify({ version: 1, entries: [] }))
    fs.utimesSync(path.join(stateDir, 'ledger.jsonl'), old / 1000, old / 1000)
    fs.utimesSync(path.join(stateDir, STEER_LEDGER_FILE), now / 1000, now / 1000)
    fs.utimesSync(stateDir, old / 1000, old / 1000)
    const removed = pruneSquadStateDirs(dir, { keep: 30, maxAgeMs: 14 * 24 * 60 * 60 * 1000, now })
    assert.equal(removed.includes('root-fresh-steer'), false)
    assert.equal(fs.existsSync(stateDir), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('#52 squad-mode tools/pre-execute：成员步边界只 ack 已投递账本条目', async () => {
  const { createSquadMode } = await import('../lib/squad-mode.mjs')
  const dir = tempDir()
  try {
    const listeners = new Map()
    const presetMap = new Map()
    const lead = { ctx: { tag: 'lead' }, options: { subagentDepth: 0 }, session: { header: { id: 'lead-1', delegationDepth: 0, agentPreset: 'squad' } } }
    const member = { id: 'member-ack', ctx: { tag: 'member' }, options: { subagentDepth: 1 }, session: { header: { id: 'member-ack', parentSession: 'lead-1', delegationDepth: 1, agentPreset: 'engineer' } } }
    presetMap.set(lead.ctx, 'squad')
    presetMap.set(member.ctx, 'engineer')
    const ctx = {
      get(service) {
        if (service === 'agentPresets') return { list: () => [], composedPreset: (c) => presetMap.get(c), register: async () => ({ unregister: async () => {} }) }
        if (service === 'agents') return { list: () => [lead, member] }
        return undefined
      },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
        return () => {}
      },
      inject(_deps, fn) { fn({ agentPresets: { list: () => [], register: async () => ({ unregister: async () => {} }) } }) },
      logger: { warn() {} },
    }
    const mode = createSquadMode({ ctx, dataDir: dir })
    try {
      const queued = enqueueSteer({ dataDir: dir, rootSessionId: 'lead-1', targetAgentId: 'member-ack', text: '请先跑 lint', source: 'user', now: 7000 })
      assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'lead-1', targetAgentId: 'member-ack' }).length, 1)
      // #52 已入队但尚未投递（无 deliveredAt）：成员步边界不得 ack，留给 run 结束报 [not delivered]
      for (const fn of listeners.get('tools/pre-execute') || []) {
        await fn({ name: 'bash', agent: member, arguments: {} }, async () => ({ kind: 'allow' }))
      }
      assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'lead-1', targetAgentId: 'member-ack' }).length, 1)
      // subagents.prompt 成功返回后置 deliveredAt：下一工具步边界才 ack
      markSteerDelivered({ dataDir: dir, rootSessionId: 'lead-1', id: queued.entry.id, now: 7001 })
      for (const fn of listeners.get('tools/pre-execute') || []) {
        await fn({ name: 'bash', agent: member, arguments: {} }, async () => ({ kind: 'allow' }))
      }
      assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'lead-1', targetAgentId: 'member-ack' }).length, 0)
    } finally {
      await mode.dispose()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
