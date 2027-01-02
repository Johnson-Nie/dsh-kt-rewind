// test/squad-team-hint.test.mjs — #47 team_hint 确定性下一步清单：五类判定、上限、无成员在跑才附、stripTeamHint。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  TEAM_HINT_MAX_BYTES,
  TEAM_HINT_MAX_IDS,
  TEAM_HINT_OPEN,
  TEAM_HINT_CLOSE,
  buildTeamHint,
  classifyTeamTasks,
  stripTeamHint,
} from '../lib/squad-team-hint.mjs'
import { installSquadWorktrees } from '../lib/squad-worktree.mjs'

test('五类判定：可派发 / 待 accept / 无人跑 / 永不可达，全堵仅在无 ready 且无 in_progress 时报', () => {
  const tasks = [
    { id: 'task-ready', status: 'pending', blockedBy: [] },
    { id: 'task-done', status: 'completed', ownerId: 'm1', blockedBy: [] },
    { id: 'task-running', status: 'in_progress', ownerId: 'm1', blockedBy: [] },
    { id: 'task-unattended', status: 'in_progress', ownerId: 'm2', blockedBy: [] },
    { id: 'task-missing-dep', status: 'pending', blockedBy: ['task-ghost'] },
    { id: 'task-cycle-a', status: 'pending', blockedBy: ['task-cycle-b'] },
    { id: 'task-cycle-b', status: 'pending', blockedBy: ['task-cycle-a'] },
  ]
  const cats = classifyTeamTasks(tasks, { runningMemberIds: ['m1'] })
  assert.deepEqual(cats.dispatchable, ['task-ready'])
  assert.deepEqual(cats.awaitingAccept, ['task-done'])
  assert.deepEqual(cats.unattended, ['task-unattended'])
  assert.deepEqual(cats.allBlocked, [])
  assert.deepEqual(cats.unreachable.sort(), ['task-cycle-a', 'task-cycle-b', 'task-missing-dep'])

  // 全堵：无 ready 且无 in_progress 时报告 blocked 任务
  const blockedOnly = [
    { id: 'task-a', status: 'pending', blockedBy: ['task-b'] },
    { id: 'task-b', status: 'pending', blockedBy: ['task-a'] },
  ]
  const blockedCats = classifyTeamTasks(blockedOnly)
  assert.deepEqual(blockedCats.allBlocked.sort(), ['task-a', 'task-b'])
  assert.deepEqual(blockedCats.unreachable.sort(), ['task-a', 'task-b'])
  assert.deepEqual(blockedCats.dispatchable, [])
  assert.deepEqual(blockedCats.unattended, [])
})

test('上限：最多 8 个 id、总字节 ≤1KiB', () => {
  const tasks = []
  for (let i = 0; i < 20; i += 1) tasks.push({ id: `task-${i}`, status: 'pending', blockedBy: [] })
  const hint = buildTeamHint(tasks)
  assert.ok(hint.startsWith(TEAM_HINT_OPEN))
  assert.ok(hint.endsWith(TEAM_HINT_CLOSE))
  const ids = hint.match(/task-\d+/g) || []
  assert.ok(ids.length <= TEAM_HINT_MAX_IDS)
  assert.equal(ids.length, 8)
  assert.ok(Buffer.byteLength(hint, 'utf8') <= TEAM_HINT_MAX_BYTES)

  // 超长 id 也不能突破 1KiB
  const longTasks = Array.from({ length: 8 }, (_, i) => ({ id: `task-${'x'.repeat(120)}-${i}`, status: 'pending', blockedBy: [] }))
  const longHint = buildTeamHint(longTasks)
  assert.ok(Buffer.byteLength(longHint, 'utf8') <= TEAM_HINT_MAX_BYTES)
})

test('有成员在跑不生成；无成员在跑才生成', () => {
  const tasks = [{ id: 'task-1', status: 'pending', blockedBy: [] }]
  assert.equal(buildTeamHint(tasks, { membersRunning: true }), '')
  assert.equal(buildTeamHint(tasks, { runningMemberIds: ['m1'] }), '')
  const hint = buildTeamHint(tasks)
  assert.ok(hint.includes('task-1'))
  assert.equal(buildTeamHint([]), '')
})

test('stripTeamHint 剥离旧 hint 并保留正文', () => {
  const answer = '[done] 结论\n正文'
  const hint = buildTeamHint([{ id: 'task-1', status: 'pending', blockedBy: [] }])
  const withHint = `${answer}\n\n${hint}`
  assert.equal(stripTeamHint(withHint), answer)
  assert.equal(stripTeamHint(answer), answer)
  assert.equal(stripTeamHint(`${answer}\n\n${hint}\n\n[team_hint]旧格式[/team_hint]`), answer)
})

test('hook：回执投递且无成员在跑时附 team_hint；有成员在跑时不附', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-squad-team-hint-'))
  const handlers = new Map()
  const rootAgent = {
    session: { header: { id: 'root-h', delegationDepth: 0 } },
    ctx: { get: () => ({ composedPreset: () => 'squad' }) },
  }
  let running = false
  const memberAgent = {
    id: 'm-run',
    status: 'idle',
    session: { header: { id: 'm-run', parentSession: 'root-h', delegationDepth: 1 } },
  }
  const tasks = [
    { id: 'task-next', status: 'pending', blockedBy: [] },
    { id: 'task-done', status: 'completed', ownerId: 'm-run', blockedBy: [] },
  ]
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) || []
      list.push(fn)
      handlers.set(name, list)
      return () => {}
    },
    inject(_deps, cb) { cb({ tools: { register() { return () => {} } } }) },
    get(service) {
      if (service === 'agentPresets') return { composedPreset: () => 'squad' }
      if (service === 'agents') return { get: (id) => (id === 'root-h' ? rootAgent : undefined), list: () => [rootAgent, memberAgent] }
      if (service === 'agentTeams') return { listTasks: async () => tasks }
      return undefined
    },
    effect() {},
  }
  const host = installSquadWorktrees({ ctx, dataDir, warn: () => {} })
  try {
    const post = handlers.get('tools/post-execute')[0]
    const answer = '[done] 短结论'
    // 无成员在跑：短回执也附上 team_hint
    const noRunner = await post(
      { name: 'subagent', agent: rootAgent, arguments: { prompt: 'task-next', task_id: 'task-next' } },
      { isError: false, value: { text: answer }, content: [{ type: 'text', text: answer }] },
      async () => ({ kind: 'accept' }),
    )
    const textNoRunner = (noRunner.content || []).map((b) => b.text).join('\n')
    assert.ok(textNoRunner.startsWith(answer))
    assert.ok(textNoRunner.includes(TEAM_HINT_OPEN))
    assert.ok(textNoRunner.includes('task-next'))
    assert.ok(textNoRunner.includes('task-done'))

    // #45 长回执 + team_hint：最终文本总字节 ≤4096，路径 note 与 hint 都完整
    const longAnswer = `[done] 长回答\n${'丙'.repeat(5000)}`
    const longRes = await post(
      { name: 'subagent', agent: rootAgent, arguments: { prompt: 'task-next', task_id: 'task-next' } },
      { isError: false, value: { text: longAnswer }, content: [{ type: 'text', text: longAnswer }] },
      async () => ({ kind: 'accept' }),
    )
    const longText = (longRes.content || []).map((b) => b.text).join('\n')
    assert.ok(Buffer.byteLength(longText, 'utf8') <= 4096, `带 hint 的回执总字节 ${Buffer.byteLength(longText, 'utf8')} 应 ≤4096`)
    assert.ok(longText.includes('<team-hint>'))
    assert.ok(longText.includes('task-next-report.md'))
    assert.ok(fs.existsSync(path.join(dataDir, 'task-next-report.md')))

    // 有成员在跑：不附 hint，短回执原样内联
    memberAgent.status = 'running'
    running = true
    const withRunner = await post(
      { name: 'subagent', agent: rootAgent, arguments: { prompt: 'task-next', task_id: 'task-next' } },
      { isError: false, value: { text: answer }, content: [{ type: 'text', text: answer }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(withRunner.content, undefined)
    void running
  } finally {
    host.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
