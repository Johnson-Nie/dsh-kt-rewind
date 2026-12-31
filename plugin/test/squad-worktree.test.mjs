import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  abortMerge,
  diffstatTask,
  discardTask,
  getTaskWorktree,
  installSquadWorktrees,
  listTaskWorktrees,
  markTaskReview,
  mergeTask,
  provisionTaskWorktree,
  pruneSquadWorktrees,
  reworkTask,
} from '../lib/squad-worktree.mjs'
import { checkReuse, computeFingerprint, recordEntry } from '../lib/squad-ledger.mjs'
import { squadStateDir } from '../lib/squad-state.mjs'

function runGit(cwd, args, { allowFail = false } = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  if (res.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`)
  }
  return String(res.stdout || '').trim()
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

function initRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-squad-wt-'))
  const repo = path.join(root, 'repo')
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  writeFile(path.join(repo, 'src', 'shared.js'), 'export const value = "base"\n')
  writeFile(path.join(repo, 'shared.txt'), 'line one\n')
  runGit(repo, ['init', '-q'])
  runGit(repo, ['config', 'user.name', 'Test User'])
  runGit(repo, ['config', 'user.email', 'test@example.com'])
  runGit(repo, ['add', '.'])
  runGit(repo, ['commit', '-q', '-m', 'init'])
  return { root, repo, dataDir, rootSessionId: 'root-1' }
}

function wtPath(dataDir, rootSessionId, taskId) {
  return path.join(dataDir, 'squad', rootSessionId, 'wt', taskId)
}

function branchExists(repo, branch) {
  return spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo }).status === 0
}

function worktreeListed(repo, dir) {
  let real = dir
  try { real = fs.realpathSync(dir) } catch { /* 已清理的目录保留原路径 */ }
  return runGit(repo, ['worktree', 'list', '--porcelain']).split('\n').some((line) => line === `worktree ${real}` || line === `worktree ${dir}`)
}

test('worktree 隔离：两成员改同一文件互不覆盖，各自 diff 完整；只读任务不建 worktree', () => {
  const { repo, dataDir, rootSessionId } = initRepo()
  const t1 = provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-1', writeScopes: ['src/shared.js'], repoDir: repo })
  const t2 = provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-2', writeScopes: ['src/shared.js'], repoDir: repo })
  const ro = provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-ro', writeScopes: [], repoDir: repo })

  assert.equal(t1.created, true)
  assert.equal(t1.mode, 'worktree')
  assert.equal(t1.branch, 'squad/task-1')
  assert.equal(t1.worktreePath, wtPath(dataDir, rootSessionId, 'task-1'))
  assert.equal(t1.cwd, t1.worktreePath)
  assert.equal(t1.base, runGit(repo, ['rev-parse', 'HEAD']))
  assert.equal(t1.notice.includes(t1.worktreePath), true)
  assert.equal(t2.branch, 'squad/task-2')
  assert.equal(t2.worktreePath, wtPath(dataDir, rootSessionId, 'task-2'))
  assert.notEqual(t1.worktreePath, t2.worktreePath)
  assert.equal(worktreeListed(repo, t1.worktreePath), true)
  assert.equal(worktreeListed(repo, t2.worktreePath), true)

  // 只读任务不建 worktree/分支，不创建 wt 目录
  assert.equal(ro.mode, 'read-only')
  assert.equal(ro.worktreePath, null)
  assert.equal(ro.branch, null)
  assert.equal(ro.write, false)
  assert.match(ro.notice, /只读任务/)
  assert.equal(fs.existsSync(wtPath(dataDir, rootSessionId, 'task-ro')), false)
  assert.equal(branchExists(repo, 'squad/task-ro'), false)

  // 同一 taskId 幂等
  const again = provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-1', writeScopes: ['src/shared.js'], repoDir: repo })
  assert.equal(again.created, false)
  assert.equal(again.worktreePath, t1.worktreePath)

  // 成员 1 在 worktree 内修改、提交并新增未跟踪文件；成员 2 修改同一文件但不提交
  writeFile(path.join(t1.worktreePath, 'src/shared.js'), 'export const value = "member-one"\n')
  writeFile(path.join(t1.worktreePath, 'src/one-extra.js'), 'export const extra = 1\nexport const extra2 = 2\n')
  runGit(t1.worktreePath, ['add', 'src/shared.js'])
  runGit(t1.worktreePath, ['commit', '-q', '-m', 'member one change'])
  writeFile(path.join(t2.worktreePath, 'src/shared.js'), 'export const value = "member-two"\n')

  const d1 = diffstatTask({ dataDir, rootSessionId, taskId: 'task-1' })
  const d2 = diffstatTask({ dataDir, rootSessionId, taskId: 'task-2' })
  assert.equal(d1.ok, true)
  assert.equal(d2.ok, true)
  assert.deepEqual(d1.files.map((f) => f.path).sort(), ['src/one-extra.js', 'src/shared.js'])
  assert.deepEqual(d2.files.map((f) => f.path), ['src/shared.js'])
  assert.equal(d1.commitCount > 0, true)
  assert.equal(d1.untracked.includes('src/one-extra.js'), true)
  assert.equal(d1.insertions, 3)
  assert.equal(d1.deletions, 1)
  assert.equal(d2.dirty, true)
  assert.equal(d2.insertions, 1)
  assert.equal(d2.deletions, 1)
  // 各自 diff 完整、互不覆盖，主工作区保持原样
  assert.equal(fs.readFileSync(path.join(t1.worktreePath, 'src/shared.js'), 'utf8'), 'export const value = "member-one"\n')
  assert.equal(fs.readFileSync(path.join(t2.worktreePath, 'src/shared.js'), 'utf8'), 'export const value = "member-two"\n')
  assert.equal(fs.readFileSync(path.join(repo, 'src/shared.js'), 'utf8'), 'export const value = "base"\n')
  assert.equal(fs.existsSync(path.join(repo, 'src/one-extra.js')), false)
})

test('合并与冲突：成功合并自动清理；冲突保留现场可决策，解决后继续合并且不丢成员改动', () => {
  const { repo, dataDir, rootSessionId } = initRepo()
  provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-a', writeScopes: ['shared.txt'], repoDir: repo })
  provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-b', writeScopes: ['shared.txt'], repoDir: repo })
  const aDir = wtPath(dataDir, rootSessionId, 'task-a')
  const bDir = wtPath(dataDir, rootSessionId, 'task-b')
  writeFile(path.join(aDir, 'shared.txt'), 'from task a\n')
  writeFile(path.join(bDir, 'shared.txt'), 'from task b\n')

  const mergeA = mergeTask({ dataDir, rootSessionId, taskId: 'task-a' })
  assert.equal(mergeA.ok, true)
  assert.equal(mergeA.status, 'merged')
  assert.equal(mergeA.merged, true)
  assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'from task a\n')
  assert.equal(fs.existsSync(aDir), false)
  assert.equal(branchExists(repo, 'squad/task-a'), false)
  assert.equal(worktreeListed(repo, aDir), false)
  assert.equal(mergeA.cleaned.worktreeRemoved, true)
  assert.equal(mergeA.cleaned.branchRemoved, true)

  const conflict = mergeTask({ dataDir, rootSessionId, taskId: 'task-b' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.status, 'conflict')
  assert.equal(conflict.conflict, true)
  assert.deepEqual(conflict.paths, ['shared.txt'])
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), true)
  const conflicted = fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8')
  assert.match(conflicted, /<<<<<<< /)
  assert.match(conflicted, /from task a/)
  assert.match(conflicted, /from task b/)
  // worktree 与分支保留，成员改动不丢；diffstat 仍可查看
  assert.equal(fs.existsSync(bDir), true)
  assert.equal(branchExists(repo, 'squad/task-b'), true)
  assert.equal(fs.readFileSync(path.join(bDir, 'shared.txt'), 'utf8'), 'from task b\n')
  const during = diffstatTask({ dataDir, rootSessionId, taskId: 'task-b' })
  assert.equal(during.ok, true)
  assert.equal(during.status, 'conflict')
  assert.equal(during.files[0].path, 'shared.txt')
  assert.equal(getTaskWorktree({ dataDir, rootSessionId, taskId: 'task-b' }).status, 'conflict')

  // 再调一次 merge：冲突未解决仍保持冲突态
  const still = mergeTask({ dataDir, rootSessionId, taskId: 'task-b' })
  assert.equal(still.ok, false)
  assert.equal(still.status, 'conflict')

  // 队长决定继续：在 main 解决冲突并 git add，再次 merge 完成
  writeFile(path.join(repo, 'shared.txt'), 'from task a\nfrom task b\n')
  runGit(repo, ['add', 'shared.txt'])
  const resumed = mergeTask({ dataDir, rootSessionId, taskId: 'task-b' })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.status, 'merged')
  assert.equal(resumed.resumed, true)
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false)
  assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'from task a\nfrom task b\n')
  assert.equal(fs.existsSync(bDir), false)
  assert.equal(branchExists(repo, 'squad/task-b'), false)
  assert.equal(resumed.cleaned.worktreeRemoved, true)
  assert.equal(resumed.cleaned.branchRemoved, true)
})

test('冲突决策：abort 保留改动并恢复主工作区；rework 复用同一 worktree/分支；discard 中止冲突并清理', () => {
  const { repo, dataDir, rootSessionId } = initRepo()
  provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-a', writeScopes: ['shared.txt'], repoDir: repo })
  provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-b', writeScopes: ['shared.txt'], repoDir: repo })
  const aDir = wtPath(dataDir, rootSessionId, 'task-a')
  const bDir = wtPath(dataDir, rootSessionId, 'task-b')
  writeFile(path.join(aDir, 'shared.txt'), 'from task a\n')
  writeFile(path.join(bDir, 'shared.txt'), 'from task b\n')
  assert.equal(mergeTask({ dataDir, rootSessionId, taskId: 'task-a' }).ok, true)
  assert.equal(mergeTask({ dataDir, rootSessionId, taskId: 'task-b' }).status, 'conflict')

  const aborted = abortMerge({ dataDir, rootSessionId, taskId: 'task-b' })
  assert.equal(aborted.ok, true)
  assert.equal(aborted.aborted, true)
  assert.equal(aborted.status, 'review')
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false)
  assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'from task a\n')
  assert.equal(fs.existsSync(bDir), true)
  assert.equal(fs.readFileSync(path.join(bDir, 'shared.txt'), 'utf8'), 'from task b\n')
  assert.equal(branchExists(repo, 'squad/task-b'), true)

  const reworked = reworkTask({ dataDir, rootSessionId, taskId: 'task-b' })
  assert.equal(reworked.ok, true)
  assert.equal(reworked.status, 'rework')
  assert.equal(reworked.reuseSession, true)
  assert.equal(reworked.sameWorktree, true)
  assert.equal(reworked.worktreePath, bDir)
  assert.equal(reworked.branch, 'squad/task-b')
  assert.equal(fs.existsSync(bDir), true)
  // 返工沿用同一 worktree：成员继续修改同一文件
  writeFile(path.join(bDir, 'shared.txt'), 'from task b reworked\n')

  // 再次合并仍冲突，改为 discard：中止合并、强制丢弃改动并清理 worktree 与分支
  const conflictAgain = mergeTask({ dataDir, rootSessionId, taskId: 'task-b' })
  assert.equal(conflictAgain.status, 'conflict')
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), true)
  const discarded = discardTask({ dataDir, rootSessionId, taskId: 'task-b' })
  assert.equal(discarded.ok, true)
  assert.equal(discarded.status, 'discarded')
  assert.equal(discarded.discarded, true)
  assert.equal(discarded.cleaned.worktreeRemoved, true)
  assert.equal(discarded.cleaned.branchRemoved, true)
  assert.equal(fs.existsSync(bDir), false)
  assert.equal(branchExists(repo, 'squad/task-b'), false)
  assert.equal(worktreeListed(repo, bDir), false)
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), false)
  assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'from task a\n')
  // 丢弃后不可再合并/返工
  assert.equal(mergeTask({ dataDir, rootSessionId, taskId: 'task-b' }).status, 'discarded')
  assert.equal(reworkTask({ dataDir, rootSessionId, taskId: 'task-b' }).ok, false)
})

test('主工作区脏时拒绝合并，worktree 与分支保留', () => {
  const { repo, dataDir, rootSessionId } = initRepo()
  provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-a', writeScopes: ['shared.txt'], repoDir: repo })
  const aDir = wtPath(dataDir, rootSessionId, 'task-a')
  writeFile(path.join(aDir, 'shared.txt'), 'from task a\n')
  writeFile(path.join(repo, 'untracked-in-main.txt'), 'dirty\n')
  const blocked = mergeTask({ dataDir, rootSessionId, taskId: 'task-a' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.mainDirty, true)
  assert.equal(fs.existsSync(aDir), true)
  assert.equal(branchExists(repo, 'squad/task-a'), true)
  assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'line one\n')
})

test('非 git 工作区降级为 write_scopes 软约束并明示；不创建 worktree/分支/.git', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-squad-wt-nongit-'))
  const workspace = path.join(root, 'plain')
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
  writeFile(path.join(workspace, 'src', 'a.js'), 'export const a = 1\n')
  const rootSessionId = 'root-plain'

  const degraded = provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-w', writeScopes: ['src/a.js'], repoDir: workspace })
  assert.equal(degraded.mode, 'degraded')
  assert.equal(degraded.status, 'degraded')
  assert.equal(degraded.write, true)
  assert.equal(degraded.worktreePath, null)
  assert.equal(degraded.branch, null)
  assert.equal(degraded.cwd, workspace)
  assert.match(degraded.notice, /非 git 工作区/)
  assert.match(degraded.notice, /降级/)
  assert.match(degraded.notice, /软约束/)
  assert.match(degraded.notice, /src\/a\.js/)
  assert.equal(fs.existsSync(path.join(workspace, '.git')), false)
  assert.equal(fs.existsSync(wtPath(dataDir, rootSessionId, 'task-w')), false)

  const ro = provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-ro', writeScopes: [], repoDir: workspace })
  assert.equal(ro.mode, 'read-only')
  assert.equal(ro.worktreePath, null)

  assert.equal(diffstatTask({ dataDir, rootSessionId, taskId: 'task-w' }).ok, false)
  assert.match(diffstatTask({ dataDir, rootSessionId, taskId: 'task-w' }).error, /非 git 工作区/)
  assert.equal(mergeTask({ dataDir, rootSessionId, taskId: 'task-w' }).ok, false)
  const rework = reworkTask({ dataDir, rootSessionId, taskId: 'task-w' })
  assert.equal(rework.ok, true)
  assert.equal(rework.mode, 'degraded')
  assert.match(rework.notice, /软约束/)
  const discard = discardTask({ dataDir, rootSessionId, taskId: 'task-w' })
  assert.equal(discard.ok, true)
  assert.equal(discard.status, 'discarded')
  assert.equal(discard.cleaned.worktreeRemoved, true)
  assert.equal(discard.cleaned.branchRemoved, true)
})

test('台账隔离：worktree 内指纹带标记，记录带 worktree 字段；主工作区/其他 worktree 不误复用绿记录', () => {
  const { repo, dataDir, rootSessionId } = initRepo()
  const t1 = provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-1', writeScopes: ['src/shared.js'], repoDir: repo })
  const t2 = provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-2', writeScopes: ['src/shared.js'], repoDir: repo })
  const ledger = path.join(squadStateDir(dataDir, rootSessionId), 'ledger.jsonl')

  const mainFp = computeFingerprint(repo)
  const wtFp = computeFingerprint(t1.worktreePath)
  assert.equal(mainFp.worktree, null)
  assert.equal(mainFp.git, true)
  assert.equal(wtFp.git, true)
  assert.equal(wtFp.worktree.linked, true)
  assert.equal(wtFp.worktree.path, fs.realpathSync(t1.worktreePath))
  assert.equal(wtFp.worktree.branch, 'squad/task-1')
  // 同 HEAD、同干净工作区，但 worktree 指纹与主工作区不同
  assert.notEqual(wtFp.fingerprint, mainFp.fingerprint)

  // 主工作区绿记录
  const mainEntry = recordEntry({ ledger, cwd: repo, task: 'task-main', command: 'npm run lint', exitCode: 0 })
  assert.equal(mainEntry.worktree, null)
  assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm run lint' }).reusable, true)
  // worktree 不复用主工作区绿记录
  const wtCheckMain = checkReuse({ ledger, cwd: t1.worktreePath, command: 'npm run lint' })
  assert.equal(wtCheckMain.reusable, false)
  assert.equal(wtCheckMain.worktree.path, fs.realpathSync(t1.worktreePath))

  // worktree 内绿记录带 worktree 标记
  const wtEntry = recordEntry({ ledger, cwd: t1.worktreePath, task: 'task-1', command: 'npm test', exitCode: 0 })
  assert.equal(wtEntry.worktree.linked, true)
  assert.equal(wtEntry.worktree.path, fs.realpathSync(t1.worktreePath))
  assert.equal(wtEntry.worktree.branch, 'squad/task-1')
  assert.equal(wtEntry.fingerprint, wtFp.fingerprint)
  assert.equal(checkReuse({ ledger, cwd: t1.worktreePath, command: 'npm test' }).reusable, true)
  // 主工作区不误复用 worktree 绿记录
  const mainCheckWt = checkReuse({ ledger, cwd: repo, command: 'npm test' })
  assert.equal(mainCheckWt.reusable, false)
  assert.equal(mainCheckWt.worktree, null)
  // 另一个 worktree 也不复用
  assert.equal(checkReuse({ ledger, cwd: t2.worktreePath, command: 'npm test' }).reusable, false)

  // 合并进主工作区后：主工作区 HEAD/内容已变，也不复用 worktree 的绿记录
  writeFile(path.join(t1.worktreePath, 'src/shared.js'), 'export const value = "merged-change"\n')
  const merged = mergeTask({ dataDir, rootSessionId, taskId: 'task-1' })
  assert.equal(merged.ok, true)
  assert.equal(fs.readFileSync(path.join(repo, 'src/shared.js'), 'utf8'), 'export const value = "merged-change"\n')
  const afterMerge = checkReuse({ ledger, cwd: repo, command: 'npm test' })
  assert.equal(afterMerge.reusable, false)
  assert.equal(afterMerge.worktree, null)
  assert.equal(computeFingerprint(repo).worktree, null)

  // 非 git 目录：worktree 标记为 null，行为保持
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-squad-wt-ledger-'))
  writeFile(path.join(plain, 'a.txt'), 'hello\n')
  const plainFp = computeFingerprint(plain)
  assert.equal(plainFp.git, false)
  assert.equal(plainFp.worktree, null)
  recordEntry({ ledger, cwd: plain, command: 'plain-check', exitCode: 0 })
  assert.equal(checkReuse({ ledger, cwd: plain, command: 'plain-check' }).reusable, true)
})

test('prune 跳过旧小队未合并现场：active/review/rework 保留 worktree、分支、提交与未提交改动并显式告警', () => {
  const { repo, dataDir } = initRepo()
  const recentRoot = 'root-recent'
  const recentRec = provisionTaskWorktree({ dataDir, rootSessionId: recentRoot, taskId: 'task-recent', writeScopes: ['shared.txt'], repoDir: repo })
  const recentLedger = path.join(squadStateDir(dataDir, recentRoot), 'ledger.jsonl')
  fs.writeFileSync(recentLedger, '')
  const oldTime = new Date(Date.now() - 30 * 24 * 3600 * 1000)

  const fixtures = []
  for (const status of ['active', 'review', 'rework']) {
    const root = `root-${status}`
    const taskId = `task-${status}`
    const rec = provisionTaskWorktree({ dataDir, rootSessionId: root, taskId, writeScopes: ['shared.txt'], repoDir: repo })
    if (status === 'review') markTaskReview({ dataDir, rootSessionId: root, taskId })
    if (status === 'rework') assert.equal(reworkTask({ dataDir, rootSessionId: root, taskId }).status, 'rework')
    // 未合并分支：一次已提交改动 + 一处未提交改动
    writeFile(path.join(rec.worktreePath, 'shared.txt'), `committed ${status}\n`)
    runGit(rec.worktreePath, ['add', 'shared.txt'])
    runGit(rec.worktreePath, ['commit', '-q', '-m', `member ${status} commit`])
    writeFile(path.join(rec.worktreePath, 'shared.txt'), `uncommitted ${status}\n`)
    const head = runGit(rec.worktreePath, ['rev-parse', 'HEAD'])
    const ledger = path.join(squadStateDir(dataDir, root), 'ledger.jsonl')
    fs.writeFileSync(ledger, '')
    fs.utimesSync(ledger, oldTime, oldTime)
    fixtures.push({ root, taskId, rec, head, status })
  }

  const warned = []
  const result = pruneSquadWorktrees({
    dataDir,
    keep: 1,
    maxAgeMs: 14 * 24 * 3600 * 1000,
    now: Date.now(),
    warn: (message) => warned.push(message),
  })
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.cleaned, [])
  assert.deepEqual(result.skipped.map((s) => s.root).sort(), ['root-active', 'root-review', 'root-rework'])
  assert.equal(result.warnings.length, 3)
  assert.deepEqual(warned, result.warnings)
  for (const fx of fixtures) {
    const skipped = result.skipped.find((s) => s.root === fx.root)
    assert.equal(skipped.wouldRemove, true)
    assert.equal(skipped.tasks.length, 1)
    assert.equal(skipped.tasks[0].taskId, fx.taskId)
    assert.equal(skipped.tasks[0].status, fx.status)
    assert.match(skipped.reason, /未合并|仍有价值现场/)
    const warning = result.warnings.find((w) => w.includes(fx.root))
    assert.match(warning, new RegExp(fx.taskId))
    assert.match(warning, /保留/)
    // worktree 目录、分支、提交、未提交改动与状态注册表全部保留
    assert.equal(fs.existsSync(squadStateDir(dataDir, fx.root)), true)
    assert.equal(fs.existsSync(fx.rec.worktreePath), true)
    assert.equal(branchExists(repo, `squad/${fx.taskId}`), true)
    assert.equal(runGit(repo, ['rev-parse', `squad/${fx.taskId}`]), fx.head)
    assert.equal(runGit(repo, ['log', '-1', '--format=%s', `squad/${fx.taskId}`]), `member ${fx.status} commit`)
    assert.equal(fs.readFileSync(path.join(fx.rec.worktreePath, 'shared.txt'), 'utf8'), `uncommitted ${fx.status}\n`)
    assert.equal(worktreeListed(repo, fx.rec.worktreePath), true)
    assert.equal(getTaskWorktree({ dataDir, rootSessionId: fx.root, taskId: fx.taskId }).status, fx.status)
  }
  // 最近根与 exclude 根不被清理
  assert.equal(fs.existsSync(squadStateDir(dataDir, recentRoot)), true)
  assert.equal(fs.existsSync(recentRec.worktreePath), true)
  assert.equal(branchExists(repo, 'squad/task-recent'), true)
  const excluded = pruneSquadWorktrees({
    dataDir,
    keep: 0,
    maxAgeMs: 0,
    exclude: [recentRoot, ...fixtures.map((f) => f.root)],
    now: Date.now() + 1000,
    warn: () => {},
  })
  assert.deepEqual(excluded.removed, [])
  assert.deepEqual(excluded.skipped, [])
  assert.equal(fs.existsSync(recentRec.worktreePath), true)
})

test('prune 跳过 conflict 旧小队：主工作区冲突现场、worktree、分支与注册表全部保留并告警', () => {
  const { repo, dataDir } = initRepo()
  const root = 'root-conflict'
  provisionTaskWorktree({ dataDir, rootSessionId: root, taskId: 'task-a', writeScopes: ['shared.txt'], repoDir: repo })
  const recB = provisionTaskWorktree({ dataDir, rootSessionId: root, taskId: 'task-b', writeScopes: ['shared.txt'], repoDir: repo })
  const dirA = wtPath(dataDir, root, 'task-a')
  writeFile(path.join(dirA, 'shared.txt'), 'from task a\n')
  writeFile(path.join(recB.worktreePath, 'shared.txt'), 'from task b\n')
  assert.equal(mergeTask({ dataDir, rootSessionId: root, taskId: 'task-a' }).ok, true)
  assert.equal(mergeTask({ dataDir, rootSessionId: root, taskId: 'task-b' }).status, 'conflict')
  const headB = runGit(repo, ['rev-parse', 'squad/task-b'])

  const ledger = path.join(squadStateDir(dataDir, root), 'ledger.jsonl')
  fs.writeFileSync(ledger, '')
  const oldTime = new Date(Date.now() - 30 * 24 * 3600 * 1000)
  fs.utimesSync(ledger, oldTime, oldTime)
  const warned = []
  const result = pruneSquadWorktrees({ dataDir, keep: 0, maxAgeMs: 0, now: Date.now(), warn: (m) => warned.push(m) })
  assert.deepEqual(result.removed, [])
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].root, root)
  assert.deepEqual(result.skipped[0].tasks.map((t) => [t.taskId, t.status]), [['task-b', 'conflict']])
  assert.equal(warned.length, 1)
  assert.match(warned[0], /task-b:conflict/)
  // 冲突现场、worktree、分支提交与状态目录均未丢失
  assert.equal(fs.existsSync(squadStateDir(dataDir, root)), true)
  assert.equal(fs.existsSync(recB.worktreePath), true)
  assert.equal(fs.readFileSync(path.join(recB.worktreePath, 'shared.txt'), 'utf8'), 'from task b\n')
  assert.equal(branchExists(repo, 'squad/task-b'), true)
  assert.equal(runGit(repo, ['rev-parse', 'squad/task-b']), headB)
  assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), true)
  assert.match(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), /<<<<<<< /)
  assert.equal(getTaskWorktree({ dataDir, rootSessionId: root, taskId: 'task-b' }).status, 'conflict')
})

test('prune 清理已合并/已丢弃旧小队并沿用 squad-state 保留策略', () => {
  const { repo, dataDir } = initRepo()
  const closedRoot = 'root-closed'
  const recentRoot = 'root-recent'
  const mergedRec = provisionTaskWorktree({ dataDir, rootSessionId: closedRoot, taskId: 'task-merged', writeScopes: ['shared.txt'], repoDir: repo })
  const discardedRec = provisionTaskWorktree({ dataDir, rootSessionId: closedRoot, taskId: 'task-discarded', writeScopes: ['src/shared.js'], repoDir: repo })
  const recentRec = provisionTaskWorktree({ dataDir, rootSessionId: recentRoot, taskId: 'task-recent', writeScopes: ['shared.txt'], repoDir: repo })
  writeFile(path.join(mergedRec.worktreePath, 'shared.txt'), 'merged change\n')
  const merged = mergeTask({ dataDir, rootSessionId: closedRoot, taskId: 'task-merged' })
  assert.equal(merged.ok, true)
  assert.equal(merged.status, 'merged')
  const discarded = discardTask({ dataDir, rootSessionId: closedRoot, taskId: 'task-discarded' })
  assert.equal(discarded.ok, true)
  assert.equal(discarded.status, 'discarded')

  const ledger = path.join(squadStateDir(dataDir, closedRoot), 'ledger.jsonl')
  fs.writeFileSync(ledger, '')
  const oldTime = new Date(Date.now() - 30 * 24 * 3600 * 1000)
  fs.utimesSync(ledger, oldTime, oldTime)
  const recentLedger = path.join(squadStateDir(dataDir, recentRoot), 'ledger.jsonl')
  fs.writeFileSync(recentLedger, '')

  const warned = []
  const result = pruneSquadWorktrees({
    dataDir,
    keep: 1,
    maxAgeMs: 14 * 24 * 3600 * 1000,
    now: Date.now(),
    warn: (m) => warned.push(m),
  })
  assert.deepEqual(result.removed, [closedRoot])
  assert.deepEqual(result.skipped, [])
  assert.deepEqual(result.warnings, [])
  assert.deepEqual(warned, [])
  assert.equal(fs.existsSync(squadStateDir(dataDir, closedRoot)), false)
  assert.equal(fs.existsSync(mergedRec.worktreePath), false)
  assert.equal(fs.existsSync(discardedRec.worktreePath), false)
  assert.equal(branchExists(repo, 'squad/task-merged'), false)
  assert.equal(branchExists(repo, 'squad/task-discarded'), false)
  assert.equal(worktreeListed(repo, mergedRec.worktreePath), false)
  // 最近根保留，其 worktree 与分支不动
  assert.equal(fs.existsSync(squadStateDir(dataDir, recentRoot)), true)
  assert.equal(fs.existsSync(recentRec.worktreePath), true)
  assert.equal(branchExists(repo, 'squad/task-recent'), true)
  // 活跃根 exclude 时不被清理
  const excluded = pruneSquadWorktrees({ dataDir, keep: 0, maxAgeMs: 0, exclude: [recentRoot], now: Date.now() + 1000, warn: () => {} })
  assert.deepEqual(excluded.removed, [])
  assert.deepEqual(excluded.skipped, [])
  assert.equal(fs.existsSync(recentRec.worktreePath), true)
})

test('宿主接线：team_task_create 自动建 worktree 并附 cwd；派单缺 cwd 被拒；成员注入契约；工具可 diffstat/merge', async () => {
  const { repo, dataDir } = initRepo()
  const handlers = new Map()
  const tools = []
  const sections = []
  const cwdBySession = new Map()
  const agentsById = new Map()
  const rootAgent = {
    session: { header: { id: 'root-1', delegationDepth: 0 } },
    ctx: { get: () => ({ composedPreset: () => 'squad' }) },
  }
  cwdBySession.set(rootAgent.session, repo)
  agentsById.set('root-1', rootAgent)
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) || []
      list.push(fn)
      handlers.set(name, list)
      return () => {}
    },
    inject(_deps, cb) {
      cb({ tools: { register(def) { tools.push(def); return () => {} } } })
    },
    get(service) {
      if (service === 'agentPresets') return { composedPreset: () => 'squad' }
      if (service === 'workingDirectory') return { get: (session) => cwdBySession.get(session) }
      if (service === 'agents') return { get: (id) => agentsById.get(id) }
      return undefined
    },
    effect() {},
  }
  const host = installSquadWorktrees({ ctx, dataDirOf: () => dataDir, warn: () => {} })
  assert.equal(handlers.get('tools/post-execute').length, 1)
  assert.equal(handlers.get('tools/pre-execute').length, 1)
  assert.equal(handlers.get('agent/created').length, 1)
  assert.equal(tools.some((t) => t.name === 'squad_worktree'), true)

  const post = handlers.get('tools/post-execute')[0]
  const pre = handlers.get('tools/pre-execute')[0]
  const created = handlers.get('agent/created')[0]

  // 写任务创建：返回结果附 worktree 路径/分支/cwd 指令，磁盘真实建出 worktree
  const createDecision = await post(
    { name: 'team_task_create', agent: rootAgent, arguments: { write_scopes: ['shared.txt'] } },
    { isError: false, value: { id: 'task-h1', writeScopes: ['shared.txt'] }, content: [{ type: 'text', text: '{"id":"task-h1"}' }] },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(createDecision.kind, 'accept')
  const createText = createDecision.content.map((b) => b.text).join('\n')
  const expectedDir = wtPath(dataDir, 'root-1', 'task-h1')
  assert.match(createText, /squad\/task-h1/)
  assert.match(createText, new RegExp(expectedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(createText, /cwd=/)
  assert.equal(fs.existsSync(expectedDir), true)
  assert.equal(branchExists(repo, 'squad/task-h1'), true)

  // 只读任务不建 worktree，返回明示
  const roDecision = await post(
    { name: 'team_task_create', agent: rootAgent, arguments: { write_scopes: [] } },
    { isError: false, value: { id: 'task-hro', writeScopes: [] }, content: [{ type: 'text', text: '{"id":"task-hro"}' }] },
    async () => ({ kind: 'accept' }),
  )
  assert.match(roDecision.content.map((b) => b.text).join('\n'), /只读任务/)
  assert.equal(fs.existsSync(wtPath(dataDir, 'root-1', 'task-hro')), false)
  assert.equal(branchExists(repo, 'squad/task-hro'), false)

  // 派单门禁：有活跃写任务 worktree 时，所有派生工具（subagent/subagent_fork/…）必须显式传 cwd 指向活跃 worktree；
  // 不再依赖 prompt 是否提到任务号（自然语言绕过无效）。
  const denied = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '请完成任务 task-h1 并回报', preset: 'engineer' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /squad\/task-h1/)
  assert.match(denied.reason, new RegExp(expectedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  const noTaskId = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '把登录功能实现一下并提交', description: '实现登录' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(noTaskId.kind, 'deny', '不提任务号的写派单也必须要求 cwd')
  assert.match(noTaskId.reason, /必须显式传 cwd/)
  assert.match(noTaskId.reason, new RegExp(expectedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  const noTaskIdAtMain = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '把登录功能实现一下并提交', cwd: repo } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(noTaskIdAtMain.kind, 'deny', '把无任务号的写派单指向主工作区也要被拒')
  assert.match(noTaskIdAtMain.reason, /不在任何活跃写任务 worktree 内/)
  const wrongCwd = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '请完成任务 task-h1 并回报', cwd: repo } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(wrongCwd.kind, 'deny')
  const allowed = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '请完成任务 task-h1 并回报', cwd: expectedDir } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(allowed.kind, 'allow')
  // 活跃写任务存在时，只读措辞但未带 worktree cwd 的派单同样被拒（不能用自然语言绕过）
  const deniedRoWhileWriteActive = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '只读核查 task-hro' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(deniedRoWhileWriteActive.kind, 'deny')
  // 受控 fork 同样受门禁约束：宿主 dsh-tool-subagent 的 subagent_fork 共享含 cwd 的参数 schema
  const forkNoCwd = await pre(
    { name: 'subagent_fork', agent: rootAgent, arguments: { prompt: '继续把登录功能实现完', description: '续写登录' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(forkNoCwd.kind, 'deny')
  assert.match(forkNoCwd.reason, /subagent_fork/)
  assert.match(forkNoCwd.reason, new RegExp(expectedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  const forkWrongCwd = await pre(
    { name: 'subagent_fork', agent: rootAgent, arguments: { prompt: '继续把登录功能实现完', cwd: repo } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(forkWrongCwd.kind, 'deny')
  const forkAllowed = await pre(
    { name: 'subagent_fork', agent: rootAgent, arguments: { prompt: '继续把登录功能实现完', cwd: expectedDir } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(forkAllowed.kind, 'allow')
  // 其他同源派生工具名（宿主 standard 预设可配置的 codex/claude_code 工具）也被覆盖
  for (const toolName of ['subagent_codex', 'subagent_claude_code']) {
    const deniedOther = await pre(
      { name: toolName, agent: rootAgent, arguments: { prompt: '实现并提交' } },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(deniedOther.kind, 'deny')
    const allowedOther = await pre(
      { name: toolName, agent: rootAgent, arguments: { prompt: '实现并提交', cwd: expectedDir } },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(allowedOther.kind, 'allow')
  }
  // 非派生工具不受影响
  const ordinaryTool = await pre(
    { name: 'bash', agent: rootAgent, arguments: { command: 'pwd' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(ordinaryTool.kind, 'allow')

  // 成员会话（cwd=worktree）注入 worktree 契约
  const memberPrompt = {
    getSectionOrder: () => 0,
    section(def) { sections.push(def); return () => {} },
  }
  const childAgent = {
    session: { header: { id: 'child-1', parentSession: 'root-1', delegationDepth: 1 } },
    ctx: { get: (service) => (service === 'systemPrompt' ? memberPrompt : undefined) },
  }
  cwdBySession.set(childAgent.session, expectedDir)
  agentsById.set('child-1', childAgent)
  created({ agent: childAgent })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const memberSection = sections.find((def) => def.name === 'squad-worktree:member')
  assert.ok(memberSection)
  assert.match(memberSection.text, /squad\/task-h1/)
  assert.match(memberSection.text, new RegExp(expectedDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(memberSection.text, /worktree 标记/)

  // 工具：diffstat 看改动 → merge 合并 → 清理；成员不能 merge
  const toolDef = tools.find((t) => t.name === 'squad_worktree')
  writeFile(path.join(expectedDir, 'shared.txt'), 'tool merge change\n')
  const diffOut = await toolDef.execute({ action: 'diffstat', task_id: 'task-h1' }, { agent: rootAgent })
  assert.equal(diffOut.ok, true)
  const diffJson = JSON.parse(diffOut.text)
  assert.equal(diffJson.ok, true)
  assert.equal(diffJson.files.some((f) => f.path === 'shared.txt'), true)
  const deniedByMember = await toolDef.execute({ action: 'merge', task_id: 'task-h1' }, { agent: childAgent })
  assert.equal(deniedByMember.ok, false)
  assert.match(deniedByMember.text, /只有小队队长/)
  const mergeOut = await toolDef.execute({ action: 'merge', task_id: 'task-h1' }, { agent: rootAgent })
  assert.equal(mergeOut.ok, true)
  const mergeJson = JSON.parse(mergeOut.text)
  assert.equal(mergeJson.status, 'merged')
  assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'tool merge change\n')
  assert.equal(fs.existsSync(expectedDir), false)
  // 活跃写任务已合并/清理后：无 cwd 的只读/普通 subagent 与 fork 派发放行，不误伤
  const roAfterMerge = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '只读核查 task-hro' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(roAfterMerge.kind, 'allow')
  const forkAfterMerge = await pre(
    { name: 'subagent_fork', agent: rootAgent, arguments: { prompt: '只读复审 task-hro' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(forkAfterMerge.kind, 'allow')
  const listOut = await toolDef.execute({ action: 'list' }, { agent: rootAgent })
  assert.equal(listOut.ok, true)
  assert.equal(JSON.parse(listOut.text).tasks.length, 2)

  host.dispose()
})

test('listTaskWorktrees 返回按创建时间排序的任务记录', () => {
  const { repo, dataDir, rootSessionId } = initRepo()
  provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-b', writeScopes: ['shared.txt'], repoDir: repo, now: 200 })
  provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-a', writeScopes: ['shared.txt'], repoDir: repo, now: 100 })
  provisionTaskWorktree({ dataDir, rootSessionId, taskId: 'task-ro', writeScopes: [], repoDir: repo, now: 300 })
  const rows = listTaskWorktrees({ dataDir, rootSessionId })
  assert.deepEqual(rows.map((r) => r.taskId), ['task-a', 'task-b', 'task-ro'])
  assert.equal(rows[0].active, true)
  assert.equal(rows[2].active, false)
})

test('派单门禁：仅只读任务（无活跃写任务 worktree）时放行无 cwd 的 subagent/subagent_fork 派发', async () => {
  const { repo, dataDir } = initRepo()
  const handlers = new Map()
  const rootAgent = {
    session: { header: { id: 'root-ro', delegationDepth: 0 } },
    ctx: { get: () => ({ composedPreset: () => 'squad' }) },
  }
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
      if (service === 'workingDirectory') return { get: () => repo }
      if (service === 'agents') return { get: (id) => (id === 'root-ro' ? rootAgent : undefined) }
      return undefined
    },
    effect() {},
  }
  const host = installSquadWorktrees({ ctx, dataDirOf: () => dataDir, warn: () => {} })
  const post = handlers.get('tools/post-execute')[0]
  const pre = handlers.get('tools/pre-execute')[0]
  // 只读任务 write_scopes 为空：不建 worktree，也不产生活跃写任务
  await post(
    { name: 'team_task_create', agent: rootAgent, arguments: { write_scopes: [] } },
    { isError: false, value: { id: 'task-ro', writeScopes: [] }, content: [{ type: 'text', text: '{}' }] },
    async () => ({ kind: 'accept' }),
  )
  assert.equal(listTaskWorktrees({ dataDir, rootSessionId: 'root-ro' }).some((t) => t.active), false)
  const sub = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '整理一下调研结论', description: '调研' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(sub.kind, 'allow')
  const fork = await pre(
    { name: 'subagent_fork', agent: rootAgent, arguments: { prompt: '只读复审当前实现', description: '复审' } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(fork.kind, 'allow')
  const plain = await pre(
    { name: 'subagent', agent: rootAgent, arguments: { prompt: '运行只读检查', cwd: repo } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(plain.kind, 'allow')
  host.dispose()
})
