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
  anySquadMemberRunning,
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

test('#47 截断按整行/整 id 丢弃：不切出半个 id 或半行，每行完整且总字节 ≤1KiB', () => {
  // id 为 ≤80 字符的多字节 CJK（任务板不裁剪 id，但 8 个 id 的字节数会超过 1KiB 预算）
  const longTasks = Array.from({ length: 8 }, (_, i) => ({ id: `task-${'甲'.repeat(70)}-${i}`, status: 'pending', blockedBy: [] }))
  const hint = buildTeamHint(longTasks)
  assert.ok(Buffer.byteLength(hint, 'utf8') <= TEAM_HINT_MAX_BYTES)
  const body = hint.slice(TEAM_HINT_OPEN.length + 1, hint.length - TEAM_HINT_CLOSE.length - 1)
  const lines = body.split('\n')
  assert.ok(lines.length >= 1)
  let shown = 0
  for (const line of lines) {
    const m = line.match(/^可派发\(\d+\): (.+?)( …)?$/u)
    assert.ok(m, `整行应完整：${line}`)
    for (const id of m[1].split(', ')) {
      assert.ok(longTasks.some((t) => t.id === id), `id 应完整：${id}`)
      shown += 1
    }
  }
  assert.ok(shown >= 1 && shown < 8, `应丢弃放不下的整 id（实际展示 ${shown}）`)
  assert.ok(body.endsWith(' …'), '有 id 被丢弃时行尾应带 … 标记')

  // 多类别、每行都很长：只保留放得下的完整行，放不下的整行丢弃
  const many = []
  for (let i = 0; i < 4; i += 1) many.push({ id: `task-done-${'乙'.repeat(60)}-${i}`, status: 'completed', ownerId: 'm1', blockedBy: [] })
  for (let i = 0; i < 4; i += 1) many.push({ id: `task-pending-${'丙'.repeat(60)}-${i}`, status: 'pending', blockedBy: [] })
  const multi = buildTeamHint(many)
  assert.ok(Buffer.byteLength(multi, 'utf8') <= TEAM_HINT_MAX_BYTES)
  assert.ok(multi.length > 0)
  const mBody = multi.slice(TEAM_HINT_OPEN.length + 1, multi.length - TEAM_HINT_CLOSE.length - 1)
  for (const line of mBody.split('\n')) {
    assert.ok(/^(可派发|待 accept|无人跑|全堵|永不可达)\(\d+\): /u.test(line), `整行应完整：${line}`)
    const idPart = line.replace(/^[^:]+: /u, '').replace(/ …$/u, '')
    for (const id of idPart.split(', ')) assert.ok(many.some((t) => t.id === id), `id 应完整：${id}`)
  }
  // 放不下的类别整行丢弃（可派发 + 待 accept 两行放不进 1KiB）
  assert.equal((multi.match(/待 accept\(/gu) || []).length + (multi.match(/可派发\(/gu) || []).length, 1)
})

test('#47 anySquadMemberRunning 只看本 root 小队后代：别的 root 的成员在跑不抑制，本 root 成员在跑才抑制', () => {
  const rootA = { id: 'root-a', session: { header: { id: 'root-a', delegationDepth: 0 } } }
  const rootB = { id: 'root-b', session: { header: { id: 'root-b', delegationDepth: 0 } } }
  const memberA = { id: 'm-a', status: 'running', session: { header: { id: 'm-a', parentSession: 'root-a', delegationDepth: 1 } } }
  const memberB = { id: 'm-b', status: 'running', session: { header: { id: 'm-b', parentSession: 'root-b', delegationDepth: 1 } } }
  const grandA = { id: 'm-a2', status: 'idle', session: { header: { id: 'm-a2', parentSession: 'm-a', delegationDepth: 2 } } }
  const agents = [rootA, rootB, memberA, memberB, grandA]
  const ctx = { get: (s) => (s === 'agents' ? { list: () => agents, get: (id) => agents.find((a) => a.id === id) } : undefined) }
  assert.equal(anySquadMemberRunning(ctx, rootA), true)
  assert.equal(anySquadMemberRunning(ctx, rootB), true)
  memberA.status = 'idle'
  assert.equal(anySquadMemberRunning(ctx, rootA), false)
  assert.equal(anySquadMemberRunning(ctx, rootB), true)
  // 更深后代链
  memberB.status = 'idle'
  grandA.status = 'running'
  assert.equal(anySquadMemberRunning(ctx, rootA), true)
  assert.equal(anySquadMemberRunning(ctx, rootB), false)
})

test('#52 anySquadMemberRunning 读 agent.session.running（与 board isRunning 对齐）', () => {
  const root = { id: 'root-s', session: { header: { id: 'root-s', delegationDepth: 0 } } }
  const member = { id: 'm-s', session: { running: true, header: { id: 'm-s', parentSession: 'root-s', delegationDepth: 1 } } }
  const agents = [root, member]
  const ctx = { get: (s) => (s === 'agents' ? { list: () => agents, get: (id) => agents.find((a) => a.id === id) } : undefined) }
  // 仅 session.running=true（无 agent.running 布尔、无 status）的成员也算在跑
  assert.equal(anySquadMemberRunning(ctx, root), true)
  // session.running=false 且 status 非 running：不算在跑
  member.session.running = false
  member.status = 'idle'
  assert.equal(anySquadMemberRunning(ctx, root), false)
  // 显式 agent.running 布尔优先于 session.running（board isRunning 同款读法）
  member.session.running = true
  member.running = false
  assert.equal(anySquadMemberRunning(ctx, root), false)
})

test('#52 awaitingAccept 启发式：completed 且有 ownerId 视为待 accept，无 owner 不计入', () => {
  const cats = classifyTeamTasks([
    { id: 'task-owned', status: 'completed', ownerId: 'm1', blockedBy: [] },
    { id: 'task-no-owner', status: 'completed', blockedBy: [] },
    { id: 'task-empty-owner', status: 'completed', ownerId: '', blockedBy: [] },
    { id: 'task-open', status: 'in_progress', ownerId: 'm1', blockedBy: [] },
  ])
  assert.deepEqual(cats.awaitingAccept, ['task-owned'])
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
  const otherRoot = { id: 'root-other', session: { header: { id: 'root-other', delegationDepth: 0 } } }
  const otherMember = {
    id: 'm-other',
    status: 'running',
    session: { header: { id: 'm-other', parentSession: 'root-other', delegationDepth: 1 } },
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
      if (service === 'agents') {
        const list = [rootAgent, memberAgent, otherRoot, otherMember]
        return { get: (id) => list.find((a) => (a.id ?? a.session?.header?.id) === id), list: () => list }
      }
      if (service === 'agentTeams') return { listTasks: async () => tasks }
      return undefined
    },
    effect() {},
  }
  const host = installSquadWorktrees({ ctx, dataDir, warn: () => {} })
  try {
    const post = handlers.get('tools/post-execute')[0]
    const answer = '[done] 短结论'
    // 无本 root 成员在跑（别的 root 的成员在跑不抑制）：短回执也附上 team_hint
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
    const reportName = longText.match(/task-next-[A-Za-z0-9_-]+-report\.md/u)?.[0]
    assert.ok(reportName, '长回执应带唯一后缀的报告路径')
    assert.ok(fs.existsSync(path.join(dataDir, reportName)))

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
