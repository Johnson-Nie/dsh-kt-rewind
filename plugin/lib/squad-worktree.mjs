// lib/squad-worktree.mjs — 小队写任务 Worktree 隔离（issue #9）。
//
// 磁盘布局：<dataDir>/squad/<rootSessionId>/wt/<taskId>，分支 squad/<taskId>；
// 任务登记表：<dataDir>/squad/<rootSessionId>/worktrees.json。
// 写任务（write_scopes 非空）在 git 工作区获得独立 worktree；只读任务不建；
// 非 git 工作区降级为 write_scopes 软约束并在派单返回里明示。
//
// 宿主的 subagent 工具原生支持 cwd 参数，但工具的 args 在 pre-execute 之前已冻结，
// 插件无法替队长改写 cwd：本模块提供库 + 可接的 hook（team_task_create 后自动建 worktree 并把
// cwd 附在返回结果、写任务派单缺 cwd 时 pre-execute 拒绝、成员会话按 cwd 注入 worktree 契约），
// 队长仍须按返回结果把 cwd 传给 subagent（预执行门禁会拦住提到任务号却没带 cwd 的派单）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ensureSquadStateDir, pruneSquadStateDirs, squadRootDir, squadStateDir } from './squad-state.mjs'
import { SQUAD_PRESET_ID } from './squad-preset.mjs'
import { buildMemberReceipt, extractMemberAnswer, inferReceiptTaskId, rewriteResultText } from './squad-receipt.mjs'
import { gateMemberCompletion, memberGateAnswer } from './squad-status.mjs'
import { anySquadMemberRunning, buildTeamHint, listRootTasks } from './squad-team-hint.mjs'
import { rewriteCompletionMessages } from './squad-completion.mjs'

const WORKTREE_TOOL_NAME = 'squad_worktree'
const MEMBER_SECTION_NAME = 'squad-worktree:member'
// 宿主 @deepseek-ai/dsh-tool-subagent 按配置派生出的全部子代理工具名（standard 预设动态 toolName）。
const DELEGATION_TOOLS = new Set(['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code'])

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function safeTaskId(taskId) {
  return String(taskId || 'default').replace(/[^A-Za-z0-9._-]/g, '_')
}

export function squadWorktreeBranch(taskId) {
  return `squad/${safeTaskId(taskId)}`
}

export function squadWorktreePath(dataDir, rootSessionId, taskId) {
  return path.join(squadStateDir(dataDir, rootSessionId), 'wt', safeTaskId(taskId))
}

function runGit(cwd, args, { allowFail = false, raw = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error) {
    const message = `git ${args[0]} 无法执行：${result.error.message}`
    if (allowFail) return { ok: false, status: -1, stdout: '', stderr: message }
    throw new Error(message)
  }
  const stdoutRaw = result.stdout == null ? '' : String(result.stdout)
  const stderrRaw = result.stderr == null ? '' : String(result.stderr)
  const res = {
    ok: result.status === 0,
    status: result.status ?? 1,
    stdout: raw ? stdoutRaw : stdoutRaw.trim(),
    stderr: raw ? stderrRaw : stderrRaw.trim(),
  }
  if (!res.ok && !allowFail) {
    throw new Error(`git ${args[0]} 失败：${res.stderr || res.stdout || `exit ${res.status}`}`)
  }
  return res
}

function detectGitWorkspace(dir) {
  const abs = path.resolve(dir)
  if (!fs.existsSync(abs)) return { git: false, repoDir: abs }
  try {
    const inside = runGit(abs, ['rev-parse', '--is-inside-work-tree'], { allowFail: true })
    if (!inside.ok || inside.stdout !== 'true') return { git: false, repoDir: abs }
    const top = runGit(abs, ['rev-parse', '--show-toplevel'], { allowFail: true })
    if (!top.ok || !top.stdout) return { git: false, repoDir: abs }
    return { git: true, repoDir: path.resolve(top.stdout), requestedDir: abs }
  } catch {
    return { git: false, repoDir: abs }
  }
}

function registryPath(stateDir) {
  return path.join(stateDir, 'worktrees.json')
}

function loadRegistry(stateDir) {
  const empty = { version: 1, repoDir: null, git: false, tasks: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath(stateDir), 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.tasks && typeof parsed.tasks === 'object') {
      return { ...empty, ...parsed, tasks: { ...parsed.tasks } }
    }
  } catch { /* 首次或坏文件 */ }
  return empty
}

function saveRegistry(stateDir, registry) {
  fs.mkdirSync(stateDir, { recursive: true })
  const file = registryPath(stateDir)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

function withActive(record) {
  return {
    ...record,
    active: record.mode === 'worktree' && record.status !== 'merged' && record.status !== 'discarded',
  }
}

function writeScopesText(scopes) {
  return scopes.length > 0 ? scopes.join(', ') : '(none)'
}

function worktreeNotice(record) {
  return `写任务已隔离：分支 ${record.branch}，worktree ${record.worktreePath}。派单给子代理（subagent / subagent_fork）时必须传 cwd="${record.worktreePath}"；成员只在 worktree 内修改，主工作区不受影响。成员回报后用 ${WORKTREE_TOOL_NAME} 查看 diffstat，再 merge / rework / discard。`
}

function degradedNotice(scopes) {
  return `非 git 工作区：无法创建隔离 worktree/分支，已降级为现行 write_scopes 软约束（write_scopes=${writeScopesText(scopes)}）。成员共享同一工作区，请确保各成员写范围不重叠；此降级不是隔离。`
}

/**
 * 写任务派单建 worktree；只读不建；非 git 降级。
 * 幂等：同一 taskId 已登记时直接返回原记录。
 */
export function provisionTaskWorktree({ dataDir, rootSessionId, taskId, writeScopes = [], repoDir, now = Date.now() } = {}) {
  if (!dataDir || typeof dataDir !== 'string') throw new Error('provisionTaskWorktree requires dataDir')
  if (!rootSessionId || typeof rootSessionId !== 'string') throw new Error('provisionTaskWorktree requires rootSessionId')
  if (!taskId || typeof taskId !== 'string') throw new Error('provisionTaskWorktree requires taskId')
  if (!repoDir || typeof repoDir !== 'string') throw new Error('provisionTaskWorktree requires repoDir')
  const id = safeTaskId(taskId)
  const stateDir = ensureSquadStateDir(dataDir, rootSessionId)
  const registry = loadRegistry(stateDir)
  const existing = registry.tasks[id]
  if (existing) return { ...withActive(existing), created: false }

  const scopes = Array.isArray(writeScopes) ? writeScopes.map(String) : []
  const write = scopes.length > 0
  const info = detectGitWorkspace(repoDir)
  const repoRoot = info.git ? info.repoDir : path.resolve(repoDir)
  const baseRecord = {
    taskId: id,
    requestedTaskId: String(taskId),
    rootSessionId,
    write,
    writeScopes: scopes,
    repoDir: repoRoot,
    mode: 'read-only',
    status: 'read-only',
    branch: null,
    worktreePath: null,
    cwd: path.resolve(repoDir),
    base: null,
    notice: '',
    createdAt: now,
    updatedAt: now,
    conflict: null,
    mergeInProgress: false,
    cleanedAt: null,
    cleanup: null,
  }

  if (!write) {
    const record = { ...baseRecord, notice: '只读任务（write_scopes 为空）：不创建 worktree/分支，成员在共享工作区只读核查。' }
    registry.tasks[id] = record
    if (!registry.repoDir) registry.repoDir = repoRoot
    saveRegistry(stateDir, registry)
    return { ...withActive(record), created: true }
  }

  if (!info.git) {
    const record = { ...baseRecord, mode: 'degraded', status: 'degraded', notice: degradedNotice(scopes) }
    registry.tasks[id] = record
    if (!registry.repoDir) registry.repoDir = repoRoot
    saveRegistry(stateDir, registry)
    return { ...withActive(record), created: true }
  }

  const branch = `squad/${id}`
  const desired = path.join(stateDir, 'wt', id)
  if (fs.existsSync(desired)) throw new Error(`worktree 路径已存在但未登记，拒绝覆盖：${desired}`)
  const branchCheck = runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true })
  if (branchCheck.ok) throw new Error(`分支 ${branch} 已存在但未登记 worktree，拒绝复用`)
  const headResult = runGit(repoRoot, ['rev-parse', 'HEAD'], { allowFail: true })
  if (!headResult.ok || !headResult.stdout) throw new Error('仓库还没有可用提交（unborn HEAD），无法创建 worktree')
  const base = headResult.stdout
  fs.mkdirSync(path.dirname(desired), { recursive: true })
  runGit(repoRoot, ['worktree', 'add', '-b', branch, desired, base])

  const record = {
    ...baseRecord,
    repoDir: repoRoot,
    mode: 'worktree',
    status: 'active',
    branch,
    worktreePath: desired,
    cwd: desired,
    base,
  }
  record.notice = worktreeNotice(record)
  registry.tasks[id] = record
  registry.repoDir = repoRoot
  registry.git = true
  saveRegistry(stateDir, registry)
  return { ...withActive(record), created: true }
}

export function getTaskWorktree({ dataDir, rootSessionId, taskId } = {}) {
  if (!dataDir || !rootSessionId || !taskId) return null
  const registry = loadRegistry(squadStateDir(dataDir, rootSessionId))
  const record = registry.tasks[safeTaskId(taskId)]
  return record ? withActive(record) : null
}

export function listTaskWorktrees({ dataDir, rootSessionId } = {}) {
  if (!dataDir || !rootSessionId) return []
  const registry = loadRegistry(squadStateDir(dataDir, rootSessionId))
  return Object.values(registry.tasks)
    .map(withActive)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.taskId.localeCompare(b.taskId))
}

/** 成员回报完成时把 worktree 状态标成 review（不触发任何 git 改动）。 */
export function markTaskReview({ dataDir, rootSessionId, taskId, now = Date.now() } = {}) {
  if (!dataDir || !rootSessionId || !taskId) return null
  const stateDir = squadStateDir(dataDir, rootSessionId)
  const registry = loadRegistry(stateDir)
  const record = registry.tasks[safeTaskId(taskId)]
  if (!record) return null
  if (record.mode === 'worktree' && (record.status === 'active' || record.status === 'rework')) {
    record.status = 'review'
    record.updatedAt = now
    saveRegistry(stateDir, registry)
  }
  return withActive(record)
}

function readNumstat(cwd, base) {
  const res = runGit(cwd, ['diff', '--numstat', base], { allowFail: true })
  if (!res.ok) return { ok: false, error: res.stderr || res.stdout || 'git diff failed' }
  const files = []
  for (const line of res.stdout.split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const binary = parts[0] === '-' || parts[1] === '-'
    files.push({
      path: parts.slice(2).join('\t'),
      insertions: binary ? 0 : Number(parts[0]) || 0,
      deletions: binary ? 0 : Number(parts[1]) || 0,
      binary,
      untracked: false,
    })
  }
  return { ok: true, files }
}

function countUntracked(cwd, rel) {
  const abs = path.join(cwd, rel)
  try {
    const buf = fs.readFileSync(abs)
    if (buf.includes(0)) return { insertions: 0, binary: true }
    const text = buf.toString('utf8')
    const insertions = text.length === 0 ? 0 : (text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length)
    return { insertions, binary: false }
  } catch {
    return { insertions: 0, binary: true }
  }
}

/** 队长看 diff：返回 worktree（含已提交 + 未提交 + 未跟踪）相对派单 base 的 diffstat。 */
export function diffstatTask({ dataDir, rootSessionId, taskId } = {}) {
  if (!dataDir || !rootSessionId || !taskId) return { ok: false, error: 'diffstatTask requires dataDir, rootSessionId, taskId' }
  const registry = loadRegistry(squadStateDir(dataDir, rootSessionId))
  const record = registry.tasks[safeTaskId(taskId)]
  if (!record) return { ok: false, error: `未找到任务 ${taskId} 的 worktree 记录` }
  if (record.mode !== 'worktree') return { ok: false, mode: record.mode, status: record.status, error: record.notice, notice: record.notice }
  if (!record.worktreePath || !fs.existsSync(record.worktreePath)) {
    return { ok: false, mode: record.mode, status: record.status, error: record.cleanedAt ? 'worktree 已清理（任务已结束）' : 'worktree 目录不存在' }
  }
  const numstat = readNumstat(record.worktreePath, record.base)
  if (!numstat.ok) return { ok: false, mode: record.mode, status: record.status, error: `git diff 失败：${numstat.error}` }

  const files = numstat.files
  const others = runGit(record.worktreePath, ['ls-files', '--others', '--exclude-standard', '-z'], { allowFail: true, raw: true })
  const untrackedPaths = others.ok ? others.stdout.split('\0').filter(Boolean).sort() : []
  for (const rel of untrackedPaths) {
    const { insertions, binary } = countUntracked(record.worktreePath, rel)
    files.push({ path: rel, insertions, deletions: 0, binary, untracked: true })
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  let insertions = 0
  let deletions = 0
  for (const file of files) {
    insertions += file.insertions
    deletions += file.deletions
  }
  const statusResult = runGit(record.worktreePath, ['status', '--porcelain', '-z'], { allowFail: true, raw: true })
  const dirty = statusResult.ok ? statusResult.stdout.length > 0 : false
  let commitCount = 0
  const count = runGit(record.worktreePath, ['rev-list', '--count', `${record.base}..HEAD`], { allowFail: true })
  if (count.ok) commitCount = Number(count.stdout) || 0
  return {
    ok: true,
    taskId: record.taskId,
    mode: 'worktree',
    status: record.status,
    branch: record.branch,
    base: record.base,
    worktreePath: record.worktreePath,
    cwd: record.cwd,
    files,
    filesChanged: files.length,
    insertions,
    deletions,
    untracked: untrackedPaths,
    dirty,
    commitCount,
    summary: `${files.length} file(s) changed, ${insertions} insertion(s)(+), ${deletions} deletion(s)(-)`,
  }
}

function ensureWorktreeCommitted(record) {
  const status = runGit(record.worktreePath, ['status', '--porcelain', '-z'], { raw: true })
  if (!status.stdout) {
    return { committed: false, head: runGit(record.worktreePath, ['rev-parse', 'HEAD']).stdout }
  }
  runGit(record.worktreePath, ['add', '-A'])
  const commit = runGit(record.worktreePath, [
    '-c', 'user.name=Squad', '-c', 'user.email=squad@local',
    'commit', '-m', `squad(${record.taskId}): collect member changes`,
  ], { allowFail: true })
  if (!commit.ok) throw new Error(`提交 worktree 改动失败：${commit.stderr || commit.stdout}`)
  return { committed: true, head: runGit(record.worktreePath, ['rev-parse', 'HEAD']).stdout }
}

function mergeHeadPresent(repoDir) {
  return runGit(repoDir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true }).ok
}

function unmergedPaths(repoDir) {
  const res = runGit(repoDir, ['diff', '--name-only', '--diff-filter=U', '-z'], { allowFail: true, raw: true })
  return res.ok ? res.stdout.split('\0').filter(Boolean).sort() : []
}

function branchExists(repoDir, branch) {
  return runGit(repoDir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true }).ok
}

function cleanupTaskFiles(record, { force = false } = {}) {
  const result = { worktreeRemoved: !record.worktreePath, branchRemoved: !record.branch }
  const repoDir = record.repoDir
  if (record.worktreePath) {
    if (fs.existsSync(record.worktreePath)) {
      const remove = runGit(repoDir, ['worktree', 'remove', '--force', record.worktreePath], { allowFail: true })
      if (remove.ok) result.worktreeRemoved = true
    }
    if (fs.existsSync(record.worktreePath)) {
      try {
        fs.rmSync(record.worktreePath, { recursive: true, force: true })
        result.worktreeRemoved = true
      } catch { /* 下面用 git 结果判断 */ }
    }
    runGit(repoDir, ['worktree', 'prune'], { allowFail: true })
  }
  if (record.branch) {
    if (!branchExists(repoDir, record.branch)) {
      result.branchRemoved = true
    } else {
      // 未显式 force（正常合并）只允许 -d：未合并分支删除失败就保留并回报，绝不静默 -D。
      const del = runGit(repoDir, ['branch', force ? '-D' : '-d', record.branch], { allowFail: true })
      result.branchRemoved = del.ok
    }
  }
  return result
}

function conflictResult(record, paths, extra = {}) {
  return {
    ok: false,
    taskId: record.taskId,
    status: 'conflict',
    conflict: true,
    paths,
    branch: record.branch,
    worktreePath: record.worktreePath,
    base: record.base,
    notice: '冲突现场已保留：主工作区处于合并冲突态（MERGE_HEAD 存在），冲突文件如上；任务 worktree 与分支完整保留，成员改动已提交在分支上不会丢失。队长决定：在 main 工作区解决冲突并 git add 后再次调用 merge 继续；或 abort 中止合并（保留 worktree 与分支）；或 rework 退回同一成员返工；或 discard 明确丢弃。',
    ...extra,
  }
}

/**
 * 合并任务 worktree 分支到主工作区。
 * 成功：清理 worktree 与分支，标记 merged。
 * 冲突：保留主工作区冲突现场、worktree 与分支，标记 conflict；解决并 git add 后再次调用 merge 完成，
 * 或用 abortMerge / reworkTask / discardTask 决策。
 */
export function mergeTask({ dataDir, rootSessionId, taskId, message, now = Date.now() } = {}) {
  if (!dataDir || !rootSessionId || !taskId) return { ok: false, error: 'mergeTask requires dataDir, rootSessionId, taskId' }
  const stateDir = squadStateDir(dataDir, rootSessionId)
  const registry = loadRegistry(stateDir)
  const record = registry.tasks[safeTaskId(taskId)]
  if (!record) return { ok: false, error: `未找到任务 ${taskId} 的 worktree 记录` }
  if (record.mode !== 'worktree') return { ok: false, mode: record.mode, status: record.status, error: record.notice || '该任务未使用独立 worktree' }
  if (record.status === 'merged') return { ok: true, ...withActive(record), alreadyMerged: true }
  if (record.status === 'discarded') return { ok: false, status: 'discarded', error: '任务已丢弃，不能合并' }
  if (!record.worktreePath || !fs.existsSync(record.worktreePath)) return { ok: false, status: record.status, error: 'worktree 目录不存在，无法合并' }
  if (!branchExists(record.repoDir, record.branch)) return { ok: false, status: record.status, error: `分支 ${record.branch} 不存在，无法合并` }

  const repoDir = record.repoDir
  const merging = mergeHeadPresent(repoDir)

  if (merging) {
    if (record.status === 'conflict' && record.mergeInProgress) {
      const unresolved = unmergedPaths(repoDir)
      if (unresolved.length > 0) {
        record.conflict = { ...record.conflict, paths: unresolved, at: now }
        record.updatedAt = now
        saveRegistry(stateDir, registry)
        return conflictResult(record, unresolved)
      }
      const commit = runGit(repoDir, [
        '-c', 'user.name=Squad', '-c', 'user.email=squad@local',
        'commit', '--no-edit',
      ], { allowFail: true })
      if (!commit.ok) {
        return conflictResult(record, [], { error: `冲突文件已无未合并项，但提交合并失败：${commit.stderr || commit.stdout}` })
      }
      const mergeCommit = runGit(repoDir, ['rev-parse', 'HEAD'], { allowFail: true }).stdout || null
      const cleaned = cleanupTaskFiles(record, { force: false })
      record.status = 'merged'
      record.mergeInProgress = false
      record.conflict = null
      record.cleanedAt = now
      record.updatedAt = now
      record.cleanup = cleaned
      saveRegistry(stateDir, registry)
      return { ok: true, ...withActive(record), status: 'merged', merged: true, resumed: true, mergeCommit, cleaned }
    }
    const other = Object.values(registry.tasks).find((t) => t.taskId !== record.taskId && t.status === 'conflict' && t.mergeInProgress)
    return {
      ok: false,
      status: 'blocked',
      error: `主工作区有未完成的合并（MERGE_HEAD${other ? `，属于任务 ${other.taskId}` : ''}）；请先完成该合并，或 abort / discard 该任务。`,
    }
  }

  const mainStatus = runGit(repoDir, ['status', '--porcelain', '-z'], { allowFail: true, raw: true })
  if (!mainStatus.ok) return { ok: false, status: 'error', error: `读取主工作区状态失败：${mainStatus.stderr || mainStatus.stdout}` }
  if (mainStatus.stdout.length > 0) {
    return { ok: false, status: 'blocked', mainDirty: true, error: '主工作区有未提交改动，无法安全合并；请先让主工作区保持干净，或把改动移到独立 worktree。' }
  }

  try {
    ensureWorktreeCommitted(record)
  } catch (error) {
    return { ok: false, status: 'error', error: messageOf(error) }
  }
  const branchHead = runGit(repoDir, ['rev-parse', record.branch], { allowFail: true }).stdout || ''
  if (!branchHead || branchHead === record.base) {
    const cleaned = cleanupTaskFiles(record, { force: true })
    record.status = 'merged'
    record.mergeInProgress = false
    record.conflict = null
    record.cleanedAt = now
    record.updatedAt = now
    record.cleanup = cleaned
    saveRegistry(stateDir, registry)
    return { ok: true, ...withActive(record), status: 'merged', merged: false, noChanges: true, cleaned, notice: '任务没有改动可合并；已清理 worktree 与分支。' }
  }

  const mergeMessage = typeof message === 'string' && message.trim() ? message.trim() : `squad(${record.taskId}): merge`
  const merge = runGit(repoDir, [
    '-c', 'user.name=Squad', '-c', 'user.email=squad@local',
    'merge', '--no-ff', '--no-edit', '-m', mergeMessage, record.branch,
  ], { allowFail: true })
  if (merge.ok) {
    const mergeCommit = runGit(repoDir, ['rev-parse', 'HEAD'], { allowFail: true }).stdout || null
    const cleaned = cleanupTaskFiles(record, { force: false })
    record.status = 'merged'
    record.mergeInProgress = false
    record.conflict = null
    record.cleanedAt = now
    record.updatedAt = now
    record.cleanup = cleaned
    saveRegistry(stateDir, registry)
    return { ok: true, ...withActive(record), status: 'merged', merged: true, mergeCommit, cleaned, notice: '已合并到主工作区；worktree 与分支已清理。' }
  }

  if (mergeHeadPresent(repoDir)) {
    const paths = unmergedPaths(repoDir)
    record.status = 'conflict'
    record.mergeInProgress = true
    record.conflict = { paths, at: now, branch: record.branch, branchHead }
    record.updatedAt = now
    saveRegistry(stateDir, registry)
    return conflictResult(record, paths, { mergeError: merge.stderr || merge.stdout })
  }
  return { ok: false, status: 'error', error: `git merge 失败：${merge.stderr || merge.stdout}` }
}

/** 中止冲突合并：恢复主工作区合并前状态，保留 worktree 与分支，状态回到 review。 */
export function abortMerge({ dataDir, rootSessionId, taskId, now = Date.now() } = {}) {
  if (!dataDir || !rootSessionId || !taskId) return { ok: false, error: 'abortMerge requires dataDir, rootSessionId, taskId' }
  const stateDir = squadStateDir(dataDir, rootSessionId)
  const registry = loadRegistry(stateDir)
  const record = registry.tasks[safeTaskId(taskId)]
  if (!record) return { ok: false, error: `未找到任务 ${taskId} 的 worktree 记录` }
  if (record.mode !== 'worktree') return { ok: false, mode: record.mode, status: record.status, error: record.notice || '该任务未使用独立 worktree' }
  const merging = mergeHeadPresent(record.repoDir)
  if (record.mergeInProgress && merging) {
    const aborted = runGit(record.repoDir, ['merge', '--abort'], { allowFail: true })
    if (!aborted.ok) return { ok: false, status: record.status, error: `git merge --abort 失败：${aborted.stderr || aborted.stdout}` }
    record.mergeInProgress = false
    record.status = 'review'
    record.conflict = null
    record.updatedAt = now
    saveRegistry(stateDir, registry)
    return { ok: true, ...withActive(record), aborted: true, status: 'review', notice: '已中止主工作区合并并恢复合并前状态；成员改动仍保留在 worktree 与分支中，可再次 merge、rework 或 discard。' }
  }
  if (record.status === 'conflict') {
    record.mergeInProgress = false
    record.status = 'review'
    record.conflict = null
    record.updatedAt = now
    saveRegistry(stateDir, registry)
    return { ok: true, ...withActive(record), aborted: false, status: 'review', notice: '主工作区没有进行中的合并；已清除任务的 conflict 标记，worktree 与分支保留。' }
  }
  return { ok: true, ...withActive(record), aborted: false, status: record.status, notice: '当前没有进行中的合并。' }
}

/** 返工：沿用同一 worktree 与分支，让原成员会话继续修改；如有本任务的冲突合并先中止。 */
export function reworkTask({ dataDir, rootSessionId, taskId, now = Date.now() } = {}) {
  if (!dataDir || !rootSessionId || !taskId) return { ok: false, error: 'reworkTask requires dataDir, rootSessionId, taskId' }
  const stateDir = squadStateDir(dataDir, rootSessionId)
  const registry = loadRegistry(stateDir)
  const record = registry.tasks[safeTaskId(taskId)]
  if (!record) return { ok: false, error: `未找到任务 ${taskId} 的 worktree 记录` }
  if (record.mode === 'read-only') return { ok: false, mode: record.mode, status: record.status, error: '只读任务没有 worktree，无需返工' }
  if (record.mode === 'degraded') {
    return {
      ok: true,
      ...withActive(record),
      status: record.status,
      rework: true,
      mode: 'degraded',
      worktreePath: null,
      branch: null,
      cwd: record.repoDir,
      notice: '非 git 降级：没有独立 worktree；返工继续在共享工作区按 write_scopes 软约束进行，确保不与其他成员写范围重叠。',
    }
  }
  if (record.status === 'merged' || record.status === 'discarded') return { ok: false, status: record.status, error: `任务已${record.status === 'merged' ? '合并' : '丢弃'}，不能返工` }
  if (!record.worktreePath || !fs.existsSync(record.worktreePath)) return { ok: false, status: record.status, error: 'worktree 目录不存在，无法返工' }
  if (!branchExists(record.repoDir, record.branch)) return { ok: false, status: record.status, error: `分支 ${record.branch} 不存在，无法返工` }
  const merging = mergeHeadPresent(record.repoDir)
  if (merging) {
    if (!record.mergeInProgress) return { ok: false, status: 'blocked', error: '主工作区有其他任务的合并进行中，暂不能返工本任务' }
    const aborted = runGit(record.repoDir, ['merge', '--abort'], { allowFail: true })
    if (!aborted.ok) return { ok: false, status: record.status, error: `中止主工作区冲突合并失败：${aborted.stderr || aborted.stdout}` }
  }
  record.status = 'rework'
  record.mergeInProgress = false
  record.conflict = null
  record.updatedAt = now
  saveRegistry(stateDir, registry)
  return {
    ok: true,
    ...withActive(record),
    status: 'rework',
    rework: true,
    reuseSession: true,
    sameWorktree: true,
    taskId: record.taskId,
    branch: record.branch,
    worktreePath: record.worktreePath,
    cwd: record.cwd,
    base: record.base,
    notice: `返工沿用同一 worktree 与成员会话：继续用 cwd="${record.worktreePath}" 让原成员在分支 ${record.branch} 上修改；完成后再次回报，再调用 diffstat / merge。不要新建 worktree。`,
  }
}

/** 丢弃：中止本任务的冲突合并（若在合并中），强制清理 worktree 与分支，改动不可恢复。 */
export function discardTask({ dataDir, rootSessionId, taskId, now = Date.now() } = {}) {
  if (!dataDir || !rootSessionId || !taskId) return { ok: false, error: 'discardTask requires dataDir, rootSessionId, taskId' }
  const stateDir = squadStateDir(dataDir, rootSessionId)
  const registry = loadRegistry(stateDir)
  const record = registry.tasks[safeTaskId(taskId)]
  if (!record) return { ok: false, error: `未找到任务 ${taskId} 的 worktree 记录` }
  if (record.status === 'discarded') return { ok: true, ...withActive(record), alreadyDiscarded: true }
  if (record.mode !== 'worktree') {
    record.status = 'discarded'
    record.updatedAt = now
    saveRegistry(stateDir, registry)
    return {
      ok: true,
      ...withActive(record),
      status: 'discarded',
      discarded: true,
      cleaned: { worktreeRemoved: true, branchRemoved: true },
      notice: record.mode === 'degraded' ? '降级任务没有 worktree/分支可清理；已标记丢弃。' : '只读任务没有 worktree/分支；已标记丢弃。',
    }
  }
  const merging = mergeHeadPresent(record.repoDir)
  if (merging && record.mergeInProgress) {
    const aborted = runGit(record.repoDir, ['merge', '--abort'], { allowFail: true })
    if (!aborted.ok) return { ok: false, status: record.status, error: `git merge --abort 失败，未清理：${aborted.stderr || aborted.stdout}` }
    record.mergeInProgress = false
    record.conflict = null
  }
  const cleaned = cleanupTaskFiles(record, { force: true })
  record.status = 'discarded'
  record.mergeInProgress = false
  record.conflict = null
  record.cleanedAt = now
  record.updatedAt = now
  record.cleanup = cleaned
  saveRegistry(stateDir, registry)
  const clean = cleaned.worktreeRemoved && cleaned.branchRemoved
  return {
    ok: true,
    ...withActive(record),
    status: 'discarded',
    discarded: true,
    cleaned,
    notice: clean
      ? `已丢弃任务改动并清理 worktree 与分支 ${record.branch}（不可恢复）。`
      : `已丢弃任务改动，但清理未完全成功（worktreeRemoved=${cleaned.worktreeRemoved}, branchRemoved=${cleaned.branchRemoved}），请检查残留。`,
  }
}

function isClosedWorktreeStatus(status) {
  return status === 'merged' || status === 'discarded'
}

/**
 * 清理某个状态目录下已明确结束（merged/discarded）任务的残留 worktree/分支。
 * active/review/conflict/rework 等未合并/仍有价值现场一律保留（包括 worktree、分支与状态目录），
 * 放进 skipped 返回，绝不 force 强删。供 prune 删除根目录前调用。
 */
export function cleanupRootWorktrees(stateDir) {
  const registry = loadRegistry(stateDir)
  const cleaned = []
  const skipped = []
  const errors = []
  let changed = false
  for (const record of Object.values(registry.tasks)) {
    if (record.mode !== 'worktree') continue
    if (!isClosedWorktreeStatus(record.status)) {
      skipped.push({
        taskId: record.taskId,
        status: record.status,
        branch: record.branch,
        worktreePath: record.worktreePath,
        reason: `任务状态为 ${record.status}（未合并/仍有价值现场），保留 worktree 与分支`,
      })
      continue
    }
    if (record.cleanup && record.cleanup.worktreeRemoved && record.cleanup.branchRemoved) continue
    try {
      const result = cleanupTaskFiles(record, { force: true })
      cleaned.push({ taskId: record.taskId, status: record.status, ...result })
      record.cleanup = result
      record.cleanedAt = record.cleanedAt || Date.now()
      changed = true
      if (!result.worktreeRemoved || !result.branchRemoved) {
        errors.push({
          taskId: record.taskId,
          status: record.status,
          ...result,
          message: `已结束任务清理不完整（worktreeRemoved=${result.worktreeRemoved}, branchRemoved=${result.branchRemoved}）`,
        })
      }
    } catch (error) {
      errors.push({ taskId: record.taskId, status: record.status, message: `清理失败：${messageOf(error)}` })
    }
  }
  if (changed) {
    try { saveRegistry(stateDir, registry) } catch { /* 状态目录可能已不可写；仍把结果返回给调用方 */ }
  }
  return { cleaned, skipped, errors }
}

/**
 * 清理旧小队状态：保留策略沿用 pruneSquadStateDirs（最近 keep 个且不超过 maxAgeMs），
 * 只清理已明确结束（merged/discarded）任务的残留 worktree 与分支。
 * 仍有未合并/待审/冲突/返工任务（active/review/conflict/rework）的旧根目录整体跳过保留，
 * 不删 worktree/分支/提交/注册表，并通过返回 { skipped, warnings } 与 warn 告警显式报告。
 */
export function pruneSquadWorktrees({ dataDir, keep, maxAgeMs, now = Date.now(), exclude = [], warn } = {}) {
  if (!dataDir || typeof dataDir !== 'string') throw new Error('pruneSquadWorktrees requires dataDir')
  const logWarn = typeof warn === 'function' ? warn : (message) => { try { console.warn(message) } catch { /* ignore */ } }
  const rootDir = squadRootDir(dataDir)
  const excluded = new Set(exclude)
  let rows = []
  try { rows = fs.readdirSync(rootDir, { withFileTypes: true }) } catch { /* 无小队状态 */ }
  const dirs = rows.filter((r) => r.isDirectory()).map((r) => {
    const full = path.join(rootDir, r.name)
    let mtimeMs = 0
    try { mtimeMs = fs.statSync(path.join(full, 'ledger.jsonl')).mtimeMs } catch {
      try { mtimeMs = fs.statSync(full).mtimeMs } catch { mtimeMs = 0 }
    }
    return { name: r.name, full, mtimeMs }
  }).sort((a, b) => b.mtimeMs - a.mtimeMs)

  const protectedRoots = []
  const cleaned = []
  const skipped = []
  const warnings = []
  dirs.forEach((d, idx) => {
    if (excluded.has(d.name) || excluded.has(d.full)) return
    if (!(idx >= keep || now - d.mtimeMs > maxAgeMs)) return
    const inspection = cleanupRootWorktrees(d.full)
    for (const entry of inspection.cleaned) cleaned.push({ root: d.name, ...entry })
    if (inspection.skipped.length > 0 || inspection.errors.length > 0) {
      protectedRoots.push(d.name)
      const activeTasks = inspection.skipped
      const reason = activeTasks.length > 0
        ? `存在未合并/仍有价值现场的任务（${activeTasks.map((t) => `${t.taskId}:${t.status}`).join('、')}），保留 worktree 与分支`
        : `已结束任务的残留清理未完成（${inspection.errors.map((e) => `${e.taskId}:${e.message}`).join('；')}），保留状态目录待重试`
      skipped.push({ root: d.name, reason, tasks: activeTasks, errors: inspection.errors, wouldRemove: true })
      const warning = `[squad-worktree] prune 跳过旧小队 ${d.name}：${reason}。不删除 worktree/分支/提交；请先 merge 或 discard 该任务，再执行清理。`
      warnings.push(warning)
      try { logWarn(warning) } catch { /* ignore */ }
    }
  })

  const removed = pruneSquadStateDirs(dataDir, {
    keep,
    maxAgeMs,
    now,
    exclude: [...excluded, ...protectedRoots],
  })
  return { removed, cleaned, skipped, warnings }
}

// ---------------------------------------------------------------------------
// 宿主接线：post-execute / pre-execute / agent-created / squad_worktree 工具
// ---------------------------------------------------------------------------

function depthOf(agent, header) {
  const h = Number.isSafeInteger(header?.delegationDepth) ? header.delegationDepth : 0
  const r = Number.isSafeInteger(agent?.options?.subagentDepth) ? agent.options.subagentDepth : 0
  return Math.max(h, r)
}

function currentPresetId(ctx, agent) {
  try {
    const presets = ctx.get('agentPresets')
    return presets && typeof presets.composedPreset === 'function' ? presets.composedPreset(agent.ctx) : undefined
  } catch {
    return undefined
  }
}

function isSquadRootAgent(ctx, agent) {
  const header = agent?.session?.header
  if (!header) return false
  if (depthOf(agent, header) > 0 || header.parentSession) return false
  return currentPresetId(ctx, agent) === SQUAD_PRESET_ID
}

/** 成员（非根子代理）且其根会话是 squad 预设。 */
function isSquadMemberAgent(ctx, agent) {
  const header = agent?.session?.header
  if (!header) return false
  if (!(depthOf(agent, header) > 0 || header.parentSession)) return false
  const rootId = rootSessionIdOf(ctx, agent)
  if (!rootId) return false
  let rootAgent
  try {
    const agents = ctx.get?.('agents')
    rootAgent = agents?.get?.(rootId)
    if (!rootAgent && typeof agents?.list === 'function') {
      rootAgent = agents.list().find((a) => a?.id === rootId || a?.session?.header?.id === rootId)
    }
  } catch { rootAgent = undefined }
  if (!rootAgent) return false
  return currentPresetId(ctx, rootAgent) === SQUAD_PRESET_ID
}

function lookupHeader(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return undefined
  try {
    const agents = ctx.get?.('agents') ?? ctx.agents
    const direct = agents?.get?.(sessionId)
    if (direct?.session?.header) return direct.session.header
    if (direct?.header) return direct.header
    if (typeof agents?.list === 'function') {
      for (const a of agents.list()) if (a?.session?.header?.id === sessionId) return a.session.header
    }
  } catch { /* ignore */ }
  try {
    const sessions = ctx.get?.('sessions') ?? ctx.sessions
    const s = sessions?.get?.(sessionId)
    if (s?.header) return s.header
  } catch { /* ignore */ }
  return undefined
}

function rootSessionIdOf(ctx, agent) {
  const header = agent?.session?.header
  if (!header) return undefined
  let id = header.id
  let pid = header.parentSession
  const seen = new Set()
  while (pid && !seen.has(pid) && seen.size < 32) {
    seen.add(pid)
    id = pid
    const ph = lookupHeader(ctx, pid)
    if (!ph) break
    pid = ph.parentSession
  }
  return id
}

function agentWorkspaceDir(ctx, agent) {
  const session = agent?.session
  try {
    const wd = ctx.get?.('workingDirectory')
    if (wd && typeof wd.get === 'function' && session) {
      const dir = wd.get(session)
      if (typeof dir === 'string' && dir) return path.resolve(dir)
    }
  } catch { /* fallthrough */ }
  const header = session?.header
  if (typeof header?.cwd === 'string' && header.cwd) return path.resolve(header.cwd)
  if (typeof agent?.options?.cwd === 'string' && agent.options.cwd) return path.resolve(agent.options.cwd)
  return undefined
}

function isSameOrInside(target, root) {
  let t = path.resolve(target)
  let r = path.resolve(root)
  try { t = fs.realpathSync(t) } catch { /* 保留 resolve 结果 */ }
  try { r = fs.realpathSync(r) } catch { /* 保留 resolve 结果 */ }
  return t === r || t.startsWith(r + path.sep)
}

function appendContent(decision, result, text) {
  if (decision.kind !== 'accept') return decision
  if (decision.value !== undefined && decision.content === undefined) return decision
  const base = Array.isArray(decision.content) ? decision.content : (Array.isArray(result?.content) ? result.content : [])
  const content = base.map((block) => (block && typeof block === 'object' ? { ...block } : block))
  content.push({ type: 'text', text })
  return {
    kind: 'accept',
    content,
    ...(decision.additionalContexts ? { additionalContexts: decision.additionalContexts } : {}),
  }
}

/**
 * 安装小队 Worktree 宿主接线。
 * @param {{ctx:any, getLive?:()=>any, warn?:(m:string)=>void, dataDirOf?:()=>string, dataDir?:string}} deps
 */
export function installSquadWorktrees({ ctx, getLive, warn, dataDirOf, dataDir } = {}) {
  const logWarn = typeof warn === 'function' ? warn : () => {}
  const hasExplicitDataDir = typeof dataDirOf === 'function' || (typeof dataDir === 'string' && dataDir.length > 0)
  const resolveDataDir = () => {
    try {
      if (typeof dataDirOf === 'function') {
        const d = dataDirOf()
        if (typeof d === 'string' && d) return d
      }
      if (typeof dataDir === 'string' && dataDir) return dataDir
    } catch { /* fallthrough */ }
    return path.join(os.tmpdir(), 'kt-rewind-squad')
  }
  void getLive
  void hasExplicitDataDir

  let disposed = false
  const disposers = []
  const registerDisposer = (fn) => { if (typeof fn === 'function') disposers.push(fn) }

  const removePost = ctx.on?.('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (disposed || !decision || decision.kind !== 'accept') return decision
    const name = exec?.name
    // #46 成员状态行 gating：成员把任务置 complete 但状态行 partial/blocked 时恢复 claim 前状态（pending、无 owner）。
    if (name === 'team_task_update' && isSquadMemberAgent(ctx, exec.agent)) {
      try {
        const value = result && result.isError === false && result.value && typeof result.value === 'object' ? result.value : null
        if (!value || value.status !== 'completed' || typeof value.id !== 'string') return decision
        const gate = gateMemberCompletion({ answer: memberGateAnswer(exec.agent, exec), task: value })
        if (gate.allow) return decision
        let restored = false
        try {
          const teams = ctx.get?.('agentTeams')
          if (teams && typeof teams.updateTask === 'function') {
            await teams.updateTask(exec.agent, { id: value.id, taskId: value.id, expectedRevision: value.revision, action: 'reopen' })
            restored = true
          }
        } catch (error) {
          logWarn(`squad-status: 恢复任务 ${value.id} claim 前状态失败：${messageOf(error)}`)
        }
        return appendContent(decision, result, `\n[squad-status] 成员回报状态行 [${gate.status}] ${gate.reason || ''}：任务 ${value.id} 未关闭${restored ? '，已恢复 claim 前状态（pending，无 owner）' : '（恢复失败，请队长人工处理）'}。`)
      } catch (error) {
        logWarn(`squad-status: 成员状态行 gating 失败：${messageOf(error)}`)
        return decision
      }
    }
    // #45 成员回执：队长收到成员最终回答（派单工具结果）时组装回执；≤4KiB 原样内联，超限落盘并改写结果。
    if (DELEGATION_TOOLS.has(name)) {
      try {
        if (!isSquadRootAgent(ctx, exec.agent)) return decision
        const answer = extractMemberAnswer(result, { ctx })
        if (!answer) return decision
        // #47 回执投递且无成员在跑时扫板生成 team_hint 附在回执尾部。
        let hint = ''
        if (!anySquadMemberRunning(ctx, exec.agent)) {
          hint = buildTeamHint(await listRootTasks(ctx, exec.agent))
        }
        // #45 回执总长 ≤4KiB：把追加的 "\n\n" + team_hint 字节数作为预留传给回执组装。
        const reserveBytes = hint ? Buffer.byteLength(`\n\n${hint}`, 'utf8') : 0
        const receipt = buildMemberReceipt({ taskId: inferReceiptTaskId(exec, result), answer, dataDir: resolveDataDir(), reserveBytes })
        const text = hint ? `${receipt.text}\n\n${hint}` : receipt.text
        if (text === answer) return decision
        return rewriteResultText(decision, result, text)
      } catch (error) {
        logWarn(`squad-receipt: 回执组装失败：${messageOf(error)}`)
        return decision
      }
    }
    if (name !== 'team_task_create' && name !== 'team_task_update') return decision
    try {
      if (!isSquadRootAgent(ctx, exec.agent)) return decision
      const rootId = rootSessionIdOf(ctx, exec.agent)
      if (!rootId) return decision
      const data = resolveDataDir()
      const value = result && result.isError === false && result.value && typeof result.value === 'object' ? result.value : null
      if (!value || typeof value.id !== 'string') return decision
      if (name === 'team_task_create') {
        const scopes = Array.isArray(value.writeScopes)
          ? value.writeScopes
          : (Array.isArray(exec?.arguments?.write_scopes) ? exec.arguments.write_scopes : [])
        const repoDir = agentWorkspaceDir(ctx, exec.agent) || process.cwd()
        let record
        try {
          record = provisionTaskWorktree({ dataDir: data, rootSessionId: rootId, taskId: value.id, writeScopes: scopes, repoDir })
        } catch (error) {
          return appendContent(decision, result, `\n[squad-worktree] 任务 ${value.id} 创建独立 worktree 失败：${messageOf(error)}。该任务暂未隔离；派单请留在主工作区并遵守 write_scopes 软约束。`)
        }
        if (record.mode === 'worktree') {
          return appendContent(decision, result, `\n[squad-worktree] ${record.notice}`)
        }
        if (record.mode === 'degraded') return appendContent(decision, result, `\n[squad-worktree] ${record.notice}`)
        return appendContent(decision, result, `\n[squad-worktree] ${record.notice}`)
      }
      if (value.status === 'completed') {
        const before = getTaskWorktree({ dataDir: data, rootSessionId: rootId, taskId: value.id })
        const record = markTaskReview({ dataDir: data, rootSessionId: rootId, taskId: value.id })
        if (record && record.mode === 'worktree' && record.worktreePath && (before?.status === 'active' || before?.status === 'rework')) {
          return appendContent(decision, result, `\n[squad-worktree] 成员已回报任务 ${record.taskId} 完成，worktree 保留在 ${record.worktreePath}（分支 ${record.branch}）。队长可调用 ${WORKTREE_TOOL_NAME}：action=diffstat 查看改动，再 action=merge / rework / discard。`)
        }
      }
    } catch (error) {
      try { logWarn(`squad-worktree: 观察团队任务失败：${messageOf(error)}`) } catch { /* ignore */ }
    }
    return decision
  })
  registerDisposer(removePost)

  // #53 异步 completion：宿主 subagent 派单当场返回，成员完成通知走 subagent-settled/agent-message；
  // 在队长 agent/pre-step 把进入该步的完成通知改写为小队回执（≤4KiB 内联、超限落盘、必要时附 team_hint）。
  const removeCompletionStep = ctx.on?.('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter' || !isSquadRootAgent(ctx, payload?.agent)) return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : payload?.messages
      const rewritten = await rewriteCompletionMessages({ ctx, rootAgent: payload.agent, messages, dataDir: resolveDataDir() })
      return rewritten === messages ? decision : { ...decision, messages: rewritten }
    } catch (error) {
      try { logWarn(`squad-worktree: 异步 completion 回执改写失败：${messageOf(error)}`) } catch { /* ignore */ }
      return decision
    }
  })
  if (typeof removeCompletionStep === 'function') registerDisposer(removeCompletionStep)

  // 写任务派单门禁：宿主 subagent/subagent_fork/subagent_codex/subagent_claude_code 都是
  // @deepseek-ai/dsh-tool-subagent 的派生工具，参数在 pre-execute 前已冻结，cwd 无法由插件代填。
  // 只要小队还有活跃写任务 worktree，所有派生调用一律要求显式传 cwd 指向某个活跃 worktree；
  // 不再根据 prompt 是否提到任务号判断（自然语言可绕过）。无活跃写任务时放行只读/普通派发。
  const removePre = ctx.on?.('tools/pre-execute', async (exec, next) => {
    if (disposed) return next()
    if (!DELEGATION_TOOLS.has(exec?.name) || !isSquadRootAgent(ctx, exec.agent)) return next()
    try {
      const rootId = rootSessionIdOf(ctx, exec.agent)
      const data = resolveDataDir()
      if (!rootId) return next()
      const tasks = listTaskWorktrees({ dataDir: data, rootSessionId: rootId })
        .filter((t) => t.mode === 'worktree' && t.active && t.worktreePath)
      if (tasks.length === 0) return next()
      const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
      const requested = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : null
      const baseDir = agentWorkspaceDir(ctx, exec.agent) || process.cwd()
      const resolved = requested ? path.resolve(baseDir, requested) : null
      if (resolved && tasks.some((t) => isSameOrInside(resolved, t.worktreePath))) return next()
      const optionsText = tasks.map((t) => `${t.taskId} -> cwd: "${t.worktreePath}"（分支 ${t.branch}）`).join('；')
      const kindText = exec.name === 'subagent_fork' ? 'subagent_fork（fork 继承父上下文与 cwd，同样受写隔离约束）' : exec.name
      const head = requested
        ? `[squad-worktree] ${kindText} 传入的 cwd="${requested}" 不在任何活跃写任务 worktree 内。`
        : `[squad-worktree] 当前有 ${tasks.length} 个活跃写任务 worktree，派发 ${kindText} 必须显式传 cwd 指向其中一个活跃 worktree（省略会继承主工作区，可写主工作区）。`
      return {
        kind: 'deny',
        reason: `${head} 可用：${optionsText}。不要把写任务或 fork 派到主工作区；等活跃写任务 merge/discard 后再做无 cwd 的只读/普通派发。`,
      }
    } catch (error) {
      try { logWarn(`squad-worktree: 派单门禁异常：${messageOf(error)}`) } catch { /* ignore */ }
    }
    return next()
  })
  registerDisposer(removePre)

  // 成员会话契约：按实际 cwd 命中的 worktree 注入台账标记与边界提醒（只读成员不注入）。
  const removeCreated = ctx.on?.('agent/created', ({ agent } = {}) => {
    queueMicrotask(() => {
      if (disposed || !agent) return
      try {
        const header = agent.session?.header
        if (!header) return
        if (!(depthOf(agent, header) > 0 || header.parentSession)) return
        const cwd = agentWorkspaceDir(ctx, agent)
        if (!cwd) return
        const rootId = rootSessionIdOf(ctx, agent)
        if (!rootId) return
        const registry = loadRegistry(squadStateDir(resolveDataDir(), rootId))
        const record = Object.values(registry.tasks).find((t) => t.mode === 'worktree' && t.worktreePath && t.status !== 'merged' && t.status !== 'discarded' && isSameOrInside(cwd, t.worktreePath))
        if (!record) return
        const systemPrompt = agent.ctx?.get?.('systemPrompt') ?? ctx.get?.('systemPrompt')
        if (!systemPrompt || typeof systemPrompt.section !== 'function') return
        const baseOrder = typeof systemPrompt.getSectionOrder === 'function' ? systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') : 0
        const removeSection = systemPrompt.section({
          name: MEMBER_SECTION_NAME,
          order: baseOrder + 2,
          retirement: '该小队任务的 worktree 已结束，隔离工作区提示不再适用。',
          text: `[squad-worktree] 你在任务 ${record.taskId} 的隔离 worktree 中工作：cwd=${cwd}（worktree 根 ${record.worktreePath}，分支 ${record.branch}）。所有改动只落在此 worktree，不要切回主工作区写；主工作区不会看到未合并的改动。验证台账请以当前目录（worktree）为 cwd 运行，记录会带 worktree 标记（${record.worktreePath} @ ${record.branch}），主工作区不会复用这里的绿记录。`,
        })
        if (typeof removeSection === 'function') registerDisposer(removeSection)
      } catch (error) {
        try { logWarn(`squad-worktree: 注入成员 worktree 契约失败：${messageOf(error)}`) } catch { /* ignore */ }
      }
    })
  })
  registerDisposer(removeCreated)

  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['tools'], (scope) => {
        try {
          if (disposed || !scope?.tools?.register) return
          const unregister = scope.tools.register(defineTool({
            name: WORKTREE_TOOL_NAME,
            host: 'independent',
            description: '管理小队任务的隔离 worktree。写任务在 team_task_create 时自动建 worktree（结果里附路径/分支；只要小队有活跃写任务 worktree，派发 subagent / subagent_fork 等子代理都必须把该路径作为 cwd 传入，否则被拒绝）；只读任务不建，非 git 降级并在返回里明示。成员回报后队长用 action=diffstat 看改动，再 action=merge 合并（冲突会保留主工作区现场、worktree 与分支，解决并 git add 后再 merge 继续，或 abort/rework/discard 决策）；action=rework 沿用同一 worktree 与成员会话返工；action=discard 丢弃并清理 worktree 与分支；action=info/list 查状态；action=provision 手动补建。',
            parameters: {
              action: { type: 'string', required: true, enum: ['list', 'info', 'diffstat', 'merge', 'rework', 'abort', 'discard', 'provision'], description: '操作类型。' },
              task_id: { type: 'string', description: '任务 id（info/diffstat/merge/rework/abort/discard/provision 必填）。' },
              message: { type: 'string', description: 'merge 可选：合并提交信息。' },
              write_scopes: { type: 'array', items: { type: 'string' }, description: 'provision 可选：写范围；为空则只读不建。' },
            },
            output: {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  ok: { type: 'boolean', required: true },
                  text: { type: 'string', required: true },
                },
              },
              render: (_args, value) => [{ type: 'text', text: value.text }],
            },
            isConcurrencySafe: () => false,
            async execute(args, exec) {
              try {
                const action = String(args?.action || '')
                const agent = exec?.agent
                if (!agent) return { ok: false, text: 'squad_worktree 需要小队会话调用。' }
                const rootId = rootSessionIdOf(ctx, agent)
                if (!rootId) return { ok: false, text: 'squad_worktree 找不到所属小队根会话。' }
                const data = resolveDataDir()
                const readOnly = action === 'list' || action === 'info' || action === 'diffstat'
                if (!readOnly && !isSquadRootAgent(ctx, agent)) {
                  return { ok: false, text: `只有小队队长可以执行 ${action}；成员请回报队长。` }
                }
                const taskId = typeof args?.task_id === 'string' && args.task_id.trim() ? args.task_id.trim() : ''
                const needTask = action !== 'list' && action !== 'provision'
                if (needTask && !taskId) return { ok: false, text: `squad_worktree ${action} 需要 task_id。` }
                let result
                if (action === 'list') {
                  const tasks = listTaskWorktrees({ dataDir: data, rootSessionId: rootId })
                  result = { ok: true, tasks }
                } else if (action === 'info') {
                  const record = getTaskWorktree({ dataDir: data, rootSessionId: rootId, taskId })
                  result = record ? { ok: true, task: record } : { ok: false, error: `未找到任务 ${taskId} 的 worktree 记录` }
                } else if (action === 'diffstat') {
                  result = diffstatTask({ dataDir: data, rootSessionId: rootId, taskId })
                } else if (action === 'provision') {
                  if (!taskId) return { ok: false, text: 'squad_worktree provision 需要 task_id。' }
                  const repoDir = agentWorkspaceDir(ctx, agent) || process.cwd()
                  result = { ok: true, task: provisionTaskWorktree({ dataDir: data, rootSessionId: rootId, taskId, writeScopes: args?.write_scopes, repoDir }) }
                } else if (action === 'merge') {
                  result = mergeTask({ dataDir: data, rootSessionId: rootId, taskId, message: args?.message })
                } else if (action === 'rework') {
                  result = reworkTask({ dataDir: data, rootSessionId: rootId, taskId })
                } else if (action === 'abort') {
                  result = abortMerge({ dataDir: data, rootSessionId: rootId, taskId })
                } else if (action === 'discard') {
                  result = discardTask({ dataDir: data, rootSessionId: rootId, taskId })
                } else {
                  result = { ok: false, error: `未知 action：${action}` }
                }
                return { ok: Boolean(result?.ok), text: JSON.stringify(result, null, 2) }
              } catch (error) {
                return { ok: false, text: `squad_worktree 失败：${messageOf(error)}` }
              }
            },
          }))
          registerDisposer(unregister)
        } catch (error) {
          try { logWarn(`squad-worktree: 注册 ${WORKTREE_TOOL_NAME} 工具失败：${messageOf(error)}`) } catch { /* ignore */ }
        }
      })
    } catch (error) {
      try { logWarn(`squad-worktree: 注入工具失败：${messageOf(error)}`) } catch { /* ignore */ }
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const fn of disposers.splice(0).reverse()) {
      try { fn() } catch { /* ignore */ }
    }
  }

  return { dispose }
}
