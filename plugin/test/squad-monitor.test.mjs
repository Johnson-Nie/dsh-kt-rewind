// test/squad-monitor.test.mjs — Monitor：卡死阈值报警（stalled）、配额暂停（paused）、通知队长与任务板留痕、定时器。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSquadMonitor, isQuotaError, summarizeQuotaError } from '../lib/squad-monitor.mjs'
import { enqueueSteer, listUndelivered } from '../lib/squad-steer-ledger.mjs'

const MIN = 60_000
const BASE = Date.UTC(2027, 0, 1, 0, 0, 0)

function makeMonitorFixture({ tasks = [], config = {}, presetOf, now, dataDir } = {}) {
  const listeners = new Map()
  const nudges = []
  const nudgeMessages = []
  const rootCtx = { tag: 'root' }
  const root = {
    id: 'root',
    name: 'lead',
    ctx: rootCtx,
    options: { subagentDepth: 0 },
    session: { header: { id: 'root', agentPreset: 'squad', delegationDepth: 0 } },
    followup: async (message) => { nudgeMessages.push(message); nudges.push(message.content[0].text) },
  }
  const members = []
  const makeMember = (id, name, parent = 'root') => {
    const agent = {
      id,
      name,
      ctx: { tag: id },
      options: { subagentDepth: 1 },
      session: { header: { id, parentSession: parent, agentPreset: 'engineer', delegationDepth: 1 } },
    }
    members.push(agent)
    return agent
  }
  const teams = {
    enabled: true,
    isEnabled: () => teams.enabled,
    listTasks: async () => tasks,
    updateTask: async (_root, req) => {
      const task = tasks.find((t) => t.id === req.id)
      if (!task) throw new Error('task not found')
      if (task.revision !== req.expectedRevision) throw new Error('revision conflict')
      task.description = req.description
      task.revision += 1
      return { ...task }
    },
  }
  const presets = {
    composedPreset: (agentCtx) => {
      if (presetOf) return presetOf(agentCtx)
      if (agentCtx === rootCtx) return { id: 'squad' }
      return { id: 'engineer' }
    },
  }
  const ctx = {
    get(service) {
      if (service === 'agentTeams') return teams
      if (service === 'agentPresets') return presets
      if (service === 'agents') return { list: () => [root, ...members] }
      return undefined
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const arr = listeners.get(event) || []
        const i = arr.indexOf(fn)
        if (i >= 0) arr.splice(i, 1)
      }
    },
    logger: { warn() {} },
  }
  const fullConfig = {
    squadModeEnabled: true,
    squadMonitorEnabled: true,
    squadStallMinutes: 10,
    squadMonitorIntervalMinutes: 1,
    ...config,
  }
  const dataDirOf = typeof dataDir === 'function' ? dataDir : typeof dataDir === 'string' ? () => dataDir : undefined
  const monitor = createSquadMonitor({ ctx, getLive: () => fullConfig, ...(typeof now === 'function' ? { now } : {}), ...(dataDirOf ? { dataDirOf } : {}) })
  const emit = (event, ...args) => { for (const fn of (listeners.get(event) || []).slice()) fn(...args) }
  return { ctx, root, teams, tasks, nudges, nudgeMessages, members, makeMember, monitor, emit, fullConfig }
}

describe('配额错误识别', () => {
  it('识别 429/配额/限流/余额类错误，普通错误不误判', () => {
    assert.equal(isQuotaError(new Error('429 Too Many Requests')), true)
    assert.equal(isQuotaError({ status: 402, message: 'Payment Required' }), true)
    assert.equal(isQuotaError(new Error('insufficient_quota: exceeded your current quota')), true)
    assert.equal(isQuotaError(Object.assign(new Error('rate limit exceeded'), { code: 'rate_limit_exceeded' })), true)
    assert.equal(isQuotaError(new Error('额度用尽，请充值')), true)
    assert.equal(isQuotaError(new Error('ECONNRESET socket hang up')), false)
    assert.equal(isQuotaError(new Error('invalid tool arguments')), false)
    assert.equal(isQuotaError(undefined), false)
    const nested = new Error('provider failed', { cause: Object.assign(new Error('quota exceeded'), { status: 429 }) })
    assert.equal(isQuotaError(nested), true)
    assert.ok(summarizeQuotaError(nested).includes('429'))
  })
})

describe('Monitor：卡死阈值报警', () => {
  it('成员认领后超过阈值且无任务板/会话活动 → stalled、任务描述留痕、通知队长；同一停滞期不重复刷屏', async () => {
    const f = makeMonitorFixture()
    const member = f.makeMember('m1', 'worker-1')
    f.tasks.push({ id: 't1', subject: '实现模块', description: '目标...', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 3, updatedAt: BASE })
    const at = BASE + 11 * MIN
    const r1 = await f.monitor.scan(at)
    assert.equal(r1.stalled.length, 1)
    assert.equal(r1.stalled[0].memberId, 'm1')
    assert.equal(r1.stalled[0].minutes, 10)
    assert.equal(r1.stalled[0].trace.recorded, true)
    assert.equal(r1.stalled[0].notified, true)
    assert.equal(f.tasks[0].revision, 4)
    assert.ok(f.tasks[0].description.includes('[squad-monitor stalled'))
    assert.ok(f.tasks[0].description.includes('worker-1'))
    assert.ok(f.tasks[0].description.includes('10 分钟'))
    assert.equal(f.nudges.length, 1)
    assert.ok(f.nudges[0].includes('worker-1'))
    assert.ok(f.nudges[0].includes('t1'))
    assert.ok(f.nudges[0].includes('stalled'))
    assert.notEqual(f.nudgeMessages[0].source?.kind, 'user', 'Monitor 通知不能被当成真实用户消息')
    assert.equal(f.nudgeMessages[0].source?.kind, 'plugin:kt-rewind-notice')
    assert.equal(f.monitor.getMemberState('m1').status, 'stalled')

    // 同一停滞期再次扫描：不重复留痕、不重复通知
    const r2 = await f.monitor.scan(at + 2 * MIN)
    assert.equal(r2.stalled.length, 0)
    assert.equal(f.nudges.length, 1)
    assert.equal(f.tasks[0].revision, 4)

    // 成员恢复会话活动 → 标记解除；此后的活动也算数，不再误报
    f.emit('session/event', { id: 'm1' }, { type: 'tool/result', time: at + 3 * MIN })
    const r3 = await f.monitor.scan(at + 5 * MIN)
    assert.equal(r3.stalled.length, 0)
    assert.equal(f.monitor.getMemberState('m1').stalled, undefined)
    assert.equal(member.id, 'm1')
  })

  it('阈值内（未满 N 分钟）不报警；任务板更新（revision/updatedAt）算活动；未认领/已完成任务不检查', async () => {
    const f = makeMonitorFixture()
    f.makeMember('m1', 'worker-1')
    f.makeMember('m2', 'worker-2')
    f.tasks.push(
      { id: 't1', subject: 'A', description: '', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 1, updatedAt: BASE + 2 * MIN },
      { id: 't2', subject: 'B', description: '', status: 'pending', ownerId: undefined, revision: 1, updatedAt: BASE },
      { id: 't3', subject: 'C', description: '', status: 'completed', ownerId: 'm2', ownerName: 'worker-2', revision: 2, updatedAt: BASE },
    )
    const r = await f.monitor.scan(BASE + 11 * MIN) // t1 活动于 +2min，只过了 9 分钟
    assert.equal(r.stalled.length, 0)
    assert.equal(f.nudges.length, 0)
  })

  it('会话活动时间晚于任务板时间时按较新者计算；未在 live agents 里的成员也会被识别卡死', async () => {
    const f = makeMonitorFixture()
    f.makeMember('m1', 'worker-1')
    f.tasks.push({ id: 't1', subject: 'A', description: '', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 1, updatedAt: BASE })
    f.monitor.recordActivity('m1', BASE + 6 * MIN)
    const within = await f.monitor.scan(BASE + 15 * MIN) // 15-6=9 < 10
    assert.equal(within.stalled.length, 0)
    const over = await f.monitor.scan(BASE + 17 * MIN) // 17-6=11 >= 10
    assert.equal(over.stalled.length, 1)
    assert.equal(over.stalled[0].lastActivityAt, BASE + 6 * MIN)

    // 已不在 live agents 的 owner（会话已结束）只按任务板时间判断
    f.tasks.push({ id: 't9', subject: 'Z', description: '', status: 'in_progress', ownerId: 'ghost', ownerName: 'ghost-worker', revision: 1, updatedAt: BASE })
    const ghost = await f.monitor.scan(BASE + 11 * MIN)
    // 此时 t1 已被上文标记 stalled，ghost 是新成员
    assert.ok(ghost.stalled.some((s) => s.memberId === 'ghost'))
  })
})

describe('Monitor：provider 配额暂停', () => {
  it('配额类报错 → 成员 paused、任务描述留痕、通知队长；paused 期间不再报 stalled；恢复活动后解除', async () => {
    const f = makeMonitorFixture()
    f.makeMember('m1', 'worker-1')
    f.tasks.push({ id: 't1', subject: '实现模块', description: '目标...', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 2, updatedAt: BASE })
    const at = BASE + 1 * MIN
    const error = Object.assign(new Error('429 Too Many Requests: insufficient_quota'), { status: 429 })
    const paused = await f.monitor.handleAgentError(f.members[0], error, at)
    assert.ok(paused)
    assert.equal(paused.memberId, 'm1')
    assert.equal(paused.trace.recorded, true)
    assert.equal(paused.notified, true)
    assert.equal(f.tasks[0].revision, 3)
    assert.ok(f.tasks[0].description.includes('[squad-monitor paused'))
    assert.ok(f.tasks[0].description.includes('配额/限流'))
    assert.equal(f.nudges.length, 1)
    assert.ok(f.nudges[0].includes('paused'))
    assert.ok(f.nudges[0].includes('换模型重派'))
    assert.notEqual(f.nudgeMessages[0].source?.kind, 'user', 'Monitor 通知不能被当成真实用户消息')
    assert.equal(f.nudgeMessages[0].source?.kind, 'plugin:kt-rewind-notice')
    assert.equal(f.monitor.getMemberState('m1').status, 'paused')

    // 同一错误重复上报不重复通知
    const again = await f.monitor.handleAgentError(f.members[0], error, at + 1000)
    assert.equal(again, null)
    assert.equal(f.nudges.length, 1)

    // paused 期间即使超过卡死阈值也不报 stalled
    const r = await f.monitor.scan(at + 20 * MIN)
    assert.equal(r.stalled.length, 0)
    assert.equal(f.nudges.length, 1)

    // 成员恢复会话活动 → 自动解除 paused
    f.emit('session/event', { id: 'm1' }, { type: 'user/message', time: at + 21 * MIN })
    await f.monitor.scan(at + 21 * MIN)
    assert.equal(f.monitor.getMemberState('m1').paused, undefined)
  })

  it('非配额错误、非小队成员（普通 engineer 子代理）的配额错误不标记 paused', async () => {
    const f = makeMonitorFixture()
    f.makeMember('m1', 'worker-1')
    f.tasks.push({ id: 't1', subject: 'A', description: '', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 1, updatedAt: BASE })
    assert.equal(await f.monitor.handleAgentError(f.members[0], new Error('socket hang up'), BASE), null)
    assert.equal(f.monitor.getMemberState('m1'), undefined)

    // 普通 engineer 根会话派出的子代理不属于小队家族
    const normalRoot = {
      id: 'nr', ctx: { tag: 'nr' }, options: { subagentDepth: 0 }, session: { header: { id: 'nr', agentPreset: 'engineer', delegationDepth: 0 } },
    }
    const normalChild = {
      id: 'nc', name: 'normal-child', ctx: { tag: 'nc' }, options: { subagentDepth: 1 },
      session: { header: { id: 'nc', parentSession: 'nr', agentPreset: 'engineer', delegationDepth: 1 } },
    }
    const normalPreset = (agentCtx) => (agentCtx.tag === 'root' ? { id: 'squad' } : agentCtx.tag === 'nr' ? { id: 'engineer' } : { id: 'engineer' })
    const h = makeMonitorFixture({ presetOf: normalPreset })
    // 把普通 engineer 根与子代理挂进 agents 列表
    const origGet = h.ctx.get
    h.ctx.get = (service) => {
      if (service === 'agents') return { list: () => [h.root, normalRoot, normalChild] }
      return origGet(service)
    }
    h.tasks.length = 0
    h.tasks.push({ id: 't1', subject: 'A', description: '', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 1, updatedAt: BASE })
    assert.equal(await h.monitor.handleAgentError(normalChild, new Error('429 rate limit'), BASE), null)
    assert.equal(h.nudges.length, 0)
  })

  it('事件接入：agent/error 事件触发配额暂停，session/event 触发活动记录', async () => {
    // 事件默认时刻固定为 BASE，避免墙钟晚于 BASE+5min 时把后续会话活动判成早于 paused（测试不再随系统时间失效）。
    const f = makeMonitorFixture({ now: () => BASE })
    f.makeMember('m1', 'worker-1')
    f.tasks.push({ id: 't1', subject: 'A', description: '', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 1, updatedAt: BASE })
    f.emit('agent/error', { agent: f.members[0], turn: 1, step: 1, error: Object.assign(new Error('rate_limit_error: too many requests'), { status: 429 }) })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(f.monitor.getMemberState('m1')?.status, 'paused')
    assert.equal(f.nudges.length, 1)
    f.emit('session/event', { id: 'm1' }, { type: 'tool/call', time: BASE + 5 * MIN })
    await f.monitor.scan(BASE + 15 * MIN)
    assert.equal(f.monitor.getMemberState('m1')?.paused, undefined)
  })

  it('#46/#48 agent/error 结束也附未投递回执并 ack 清空账本，同时复查重开本次 run 新完成任务', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-squad-monitor-'))
    try {
      const tasks = [{ id: 't-done', subject: '本轮完成', description: '', status: 'pending', ownerId: 'm1', ownerName: 'worker-1', revision: 1, updatedAt: BASE }]
      const f = makeMonitorFixture({ tasks, dataDir: dir })
      const member = f.makeMember('m1', 'worker-1')
      member.session.snapshotEvents = () => [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '[partial] 差回归' }] } } }]
      const updates = []
      f.teams.updateTask = async (_caller, req) => {
        updates.push(req)
        return { ...tasks[0], status: 'pending', revision: 3 }
      }
      // run 开始基线（此时 t-done 尚未完成）
      f.emit('agent/status', { agent: member, status: 'running' })
      await new Promise((resolve) => setTimeout(resolve, 10))
      // run 期间完成任务 + 有未投递 steer
      tasks[0].status = 'completed'
      tasks[0].revision = 2
      enqueueSteer({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1', text: '未投递的补充指令', source: 'user', now: BASE + 1000 })
      const r = await f.monitor.handleAgentError(member, Object.assign(new Error('429 Too Many Requests'), { status: 429 }), BASE + 11 * MIN)
      assert.ok(r)
      assert.ok(f.nudges.some((text) => text.includes('[not delivered 1') && text.includes('未投递的补充指令')), 'agent/error 结束也应附未投递回执')
      assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1' }).length, 0, '报告后自动 ack 清空账本')
      assert.equal(updates.length, 1)
      assert.equal(updates[0].action, 'reopen')
      assert.equal(updates[0].id, 't-done')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('#46 非配额 agent/error 事件同样走未投递回执并清空账本', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-squad-monitor-'))
    try {
      const f = makeMonitorFixture({ dataDir: dir, now: () => BASE })
      const member = f.makeMember('m1', 'worker-1')
      member.session.snapshotEvents = () => [{ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '[done] 结束' }] } } }]
      enqueueSteer({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1', text: '未投递指令', source: 'user', now: BASE })
      f.emit('agent/error', { agent: member, error: new Error('socket hang up') })
      await new Promise((resolve) => setTimeout(resolve, 10))
      assert.ok(f.nudges.some((text) => text.includes('[not delivered 1') && text.includes('未投递指令')))
      assert.equal(listUndelivered({ dataDir: dir, rootSessionId: 'root', targetAgentId: 'm1' }).length, 0)
      assert.equal(f.monitor.getMemberState('m1'), undefined)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Monitor：开关与定时器', () => {
  it('关闭 squadMonitorEnabled 或 squadModeEnabled 时 scan 不动作', async () => {
    const off = makeMonitorFixture({ config: { squadMonitorEnabled: false } })
    off.makeMember('m1', 'worker-1')
    off.tasks.push({ id: 't1', subject: 'A', description: '', status: 'in_progress', ownerId: 'm1', ownerName: 'worker-1', revision: 1, updatedAt: BASE })
    assert.equal((await off.monitor.scan(BASE + 60 * MIN)).stalled.length, 0)
    assert.equal(off.nudges.length, 0)
    off.fullConfig.squadMonitorEnabled = true
    off.fullConfig.squadModeEnabled = false
    assert.equal((await off.monitor.scan(BASE + 60 * MIN)).stalled.length, 0)
  })

  it('定时器按 squadMonitorIntervalMinutes 启动（unref 风格注入）、dispose 清理监听与定时器', async () => {
    const intervals = []
    const cleared = []
    let handler
    const listeners = new Map()
    const ctx = {
      get: () => undefined,
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
        return () => listeners.set(event, (listeners.get(event) || []).filter((f) => f !== fn))
      },
      logger: { warn() {} },
    }
    const monitor = createSquadMonitor({
      ctx,
      getLive: () => ({ squadMonitorEnabled: false, squadMonitorIntervalMinutes: 2 }),
      setIntervalFn: (fn, ms) => { handler = fn; intervals.push(ms); return { id: 'timer-1' } },
      clearIntervalFn: (timer) => cleared.push(timer?.id),
    })
    monitor.start()
    assert.equal(monitor.isStarted, true)
    assert.deepEqual(intervals, [2 * MIN])
    assert.equal(typeof handler, 'function')
    await monitor.dispose()
    assert.equal(monitor.isStarted, false)
    assert.deepEqual(cleared, ['timer-1'])
    assert.equal((listeners.get('session/event') || []).length, 0)
    assert.equal((listeners.get('agent/error') || []).length, 0)
  })
})
