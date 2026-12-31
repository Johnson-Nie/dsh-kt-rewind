import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  collectLiveStateSnapshot, renderLiveStateBlock, stripLiveStateBlocks, describeRecentActivity,
  LIVE_STATE_TOKEN_LIMIT,
} from '../lib/live-state.mjs'

function tempLedger(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-live-state-'))
  const file = path.join(dir, 'ledger.jsonl')
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8')
  return file
}

function fakeHost({ failSubagents = false } = {}) {
  const now = 1700000000000
  const sessions = new Map([
    ['child-1', { snapshotEvents: () => [
      { seq: 1, type: 'user/message', time: now - 60000, data: { content: [{ type: 'text', text: 'do work' }] } },
      { seq: 2, type: 'assistant/message', time: now - 5000, data: { content: [{ type: 'text', text: '正在核对验收清单' }] } },
    ] }],
    ['child-2', { snapshotEvents: () => [{ seq: 1, type: 'assistant/message', time: now - 90000, data: { content: [{ type: 'text', text: '旧成员已经结束' }] } }] }],
  ])
  const agents = new Map([
    ['child-1', { status: 'running', model: { current: () => ({ provider: 'deepseek', model: 'v4' }) }, session: sessions.get('child-1') }],
    ['child-2', { status: 'inactive', model: { current: () => ({ provider: 'deepseek', model: 'v4' }) }, session: sessions.get('child-2') }],
  ])
  const rootAgent = { id: 'root', session: { id: 'root' } }
  const services = {
    agents: { get: id => agents.get(id) },
    sessions: { get: id => sessions.get(id) },
    subagents: {
      rootOf: () => rootAgent,
      capacityOf: () => ({ running: 1, limit: 6 }),
      listDescendants: async () => {
        if (failSubagents) throw new Error('catalog unavailable')
        return [
          { kind: 'child', id: 'child-1', parentId: 'root', depth: 1, path: 'reviewer', mode: 'continuable', label: 'reviewer', activity: 'running' },
          { kind: 'child', id: 'child-2', parentId: 'root', depth: 1, path: 'old-helper', mode: 'continuable', label: 'old', activity: 'inactive' },
          { kind: 'child', id: 'child-3', parentId: 'root', depth: 1, path: 'oneshot', mode: 'one-shot', label: 'oneshot', activity: 'running' },
          { kind: 'diagnostic', id: 'bad', parentId: 'root', depth: 1, reason: 'corrupt' },
        ]
      },
    },
    agentPresets: { presetForSession: s => (s === sessions.get('child-1') ? 'reviewer-preset' : null) },
    agentTeams: {
      isEnabled: () => true,
      listTasks: async () => [
        { id: 'task-8', subject: '压缩账目 + live-state', status: 'in_progress', ownerId: 'child-1', ownerName: 'reviewer' },
        { id: 'task-9', subject: '已完成任务', status: 'completed', ownerId: 'child-2', ownerName: 'old-helper' },
        { id: 'task-10', subject: '未认领', status: 'pending' },
      ],
    },
  }
  const ctx = { get: name => services[name] }
  return { ctx, agent: rootAgent, session: { id: 'root' }, now }
}

test('live-state：运行中压缩采集运行成员/任务板/最近绿记录，已结束成员不出现', async () => {
  const ledgerPath = tempLedger([
    { ts: '2027-01-01T00:00:00.000Z', task: 'task-8', command: 'npm run verify', exitCode: 0, actor: 'reviewer' },
    { ts: '2027-01-01T00:05:00.000Z', task: 'task-8', command: 'npm test', exitCode: 1, actor: 'reviewer' },
    { ts: '2027-01-01T00:06:00.000Z', task: 'task-7', command: 'node --test', exitCode: 0, actor: 'lead' },
  ])
  const host = fakeHost()
  const snapshot = await collectLiveStateSnapshot({ ...host, ledgerPath, warn: () => { throw new Error('不应告警') } })
  assert.equal(snapshot.members.length, 1)
  assert.deepEqual(snapshot.members[0], {
    id: 'child-1',
    name: 'reviewer',
    status: 'running',
    preset: 'reviewer-preset',
    model: 'deepseek/v4',
    claimedTask: '压缩账目 + live-state',
    recentActivity: 'assistant: 正在核对验收清单',
    lastActivityAt: host.now - 5000,
    description: 'reviewer',
  })
  assert.deepEqual(snapshot.tasks.map(t => t.id), ['task-8'])
  assert.deepEqual(snapshot.squadGreen.map(g => g.command), ['node --test', 'npm run verify'])
  assert.deepEqual(snapshot.capacity, { running: 1, limit: 6 })

  const block = renderLiveStateBlock(snapshot)
  assert.ok(block.startsWith('<live-state>\n'))
  assert.ok(block.endsWith('\n</live-state>'))
  assert.ok(block.includes('subagent_capacity: running=1 limit=6'))
  assert.ok(block.includes('name=reviewer | id=child-1 | status=running | preset=reviewer-preset | model=deepseek/v4 | task=压缩账目 + live-state | recent=assistant: 正在核对验收清单'))
  assert.ok(block.includes('tasks_in_progress:'))
  assert.ok(block.includes('id=task-8 | subject=压缩账目 + live-state | owner=reviewer | status=in_progress'))
  assert.ok(block.includes('squad_ledger_recent_green:'))
  assert.ok(block.includes('command=node --test'))
  assert.ok(!block.includes('old-helper'))
  assert.ok(!block.includes('旧成员已经结束'))
  assert.ok(!block.includes('npm test'))
  assert.ok(!block.includes('task-9'))
})

test('live-state：无运行成员且无 in-progress 任务时不生成空块', async () => {
  const host = fakeHost()
  host.ctx.get('subagents').listDescendants = async () => []
  host.ctx.get('agentTeams').listTasks = async () => [{ id: 't', subject: 's', status: 'completed' }]
  const snapshot = await collectLiveStateSnapshot({ ...host, ledgerPath: tempLedger([{ ts: 'x', command: 'c', exitCode: 0 }]), warn: () => {} })
  assert.equal(snapshot.members.length, 0)
  assert.equal(snapshot.tasks.length, 0)
  assert.equal(snapshot.squadGreen.length, 0)
  assert.equal(renderLiveStateBlock(snapshot), '')
  assert.equal(renderLiveStateBlock({ capturedAt: 'x', members: [], tasks: [], squadGreen: [] }), '')
  assert.equal(renderLiveStateBlock({ members: [{ id: 'a', status: 'inactive' }], tasks: [], squadGreen: [] }), '')
})

test('live-state：采集失败降级缺省不阻塞压缩', async () => {
  const host = fakeHost({ failSubagents: true })
  const warnings = []
  const snapshot = await collectLiveStateSnapshot({ ...host, ledgerPath: tempLedger([]), warn: m => warnings.push(m) })
  assert.equal(snapshot.members.length, 0)
  assert.deepEqual(snapshot.tasks.map(t => t.id), ['task-8'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /live subagent 采集降级/)
  // 全服务不可用也不抛错
  const empty = await collectLiveStateSnapshot({ ctx: { get: () => { throw new Error('unavailable') } }, warn: () => {}, agent: {} })
  assert.deepEqual(empty.members, [])
  assert.equal(renderLiveStateBlock(empty), '')
})

test('live-state：再次压缩以最新快照覆盖旧块，不累积、不残留已结束成员', async () => {
  const host = fakeHost()
  const first = renderLiveStateBlock(await collectLiveStateSnapshot({ ...host, ledgerPath: tempLedger([]), warn: () => {} }))
  assert.ok(first.includes('reviewer'))
  // 模型把旧块抄进新摘要正文：先剥旧块，再附最新采集（此时 reviewer 已结束）。
  const oldMarkdown = `## 进度\n旧内容\n\n${first}\n\n## 下一步\n等旧成员`
  host.ctx.get('subagents').listDescendants = async () => [
    { kind: 'child', id: 'child-9', parentId: 'root', depth: 1, path: 'builder', mode: 'continuable', label: 'builder', activity: 'running' },
  ]
  host.ctx.get('agents').get = id => (id === 'child-9' ? { status: 'running', model: { current: () => ({ provider: 'deepseek', model: 'v4' }) }, session: { snapshotEvents: () => [{ seq: 1, type: 'tool/result', time: host.now - 1000, data: { toolName: 'bash' } }] } } : undefined)
  host.ctx.get('agentTeams').listTasks = async () => []
  const secondSnap = await collectLiveStateSnapshot({ ...host, ledgerPath: tempLedger([]), warn: () => {} })
  const second = renderLiveStateBlock(secondSnap)
  const composed = [stripLiveStateBlocks(oldMarkdown), second].filter(Boolean).join('\n\n')
  assert.equal((composed.match(/<live-state>/g) || []).length, 1)
  assert.ok(composed.includes('builder'))
  assert.ok(!composed.includes('reviewer'))
  assert.ok(!composed.includes('id=child-1'))
  assert.ok(composed.includes('## 下一步'))
})

test('live-state：超约 2k token 上限时按最近活动截断并注明省略数', () => {
  const snap = {
    capturedAt: '2027-01-01T00:00:00.000Z',
    members: Array.from({ length: 8 }, (_, i) => ({
      id: `m-${i}`, name: `member-${i}`, status: 'running', preset: 'p', model: 'deepseek/v4',
      claimedTask: `task-${i}`, recentActivity: `assistant: activity ${i} ${'x'.repeat(40)}`, lastActivityAt: 1000 + i,
    })),
    tasks: [],
    squadGreen: [],
  }
  const full = renderLiveStateBlock(snap, { maxTokens: LIVE_STATE_TOKEN_LIMIT, estimateTokens: t => Math.ceil(t.length / 3) })
  assert.equal((full.match(/id=m-/g) || []).length, 8)
  assert.ok(!full.includes('omitted:'))
  const small = renderLiveStateBlock(snap, { maxTokens: 230, estimateTokens: t => Math.ceil(t.length / 3) })
  assert.ok(small.includes('omitted:'))
  assert.ok(small.includes('oldest subagent(s)'))
  // 最近活动的成员留下，最旧的被省略
  assert.ok(small.includes('id=m-7'))
  assert.ok(!small.includes('id=m-0'))
  const omittedCount = Number(small.match(/omitted: (\d+) oldest subagent/)[1])
  const keptCount = (small.match(/id=m-/g) || []).length
  assert.equal(omittedCount + keptCount, 8)
  assert.ok(Math.ceil(small.length / 3) <= 230)
})

test('live-state：最近活动提取优先 assistant 文本，缺 session 时降级', () => {
  assert.deepEqual(describeRecentActivity([]), { summary: 'no recorded activity', at: undefined })
  const events = [
    { seq: 1, type: 'assistant/message', time: 10, data: { content: [{ type: 'text', text: '第一行\n第二行' }] } },
    { seq: 2, type: 'tool/result', time: 20, data: { toolName: 'grep' } },
  ]
  assert.deepEqual(describeRecentActivity(events), { summary: 'tool/grep', at: 20 })
  assert.deepEqual(describeRecentActivity(events.slice(0, 1)), { summary: 'assistant: 第一行 第二行', at: 10 })
})

test('live-state：摘要指南声明 Next Steps 以 <live-state> 为准', async () => {
  const { buildCompactionPrompt } = await import('../lib/compaction.mjs')
  const prompt = buildCompactionPrompt({ guide: '', transcript: '', focus: '' })
  assert.match(prompt.system, /<live-state> block in the compaction metadata as authoritative/)
})
