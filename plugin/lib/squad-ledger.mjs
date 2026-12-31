// lib/squad-ledger.mjs — 小队共享验证台账（纯函数 + CLI main）。
//
// 台账是 JSONL 文件（默认 <dataDir>/squad/<rootSessionId>/ledger.jsonl），每条记录：
// { id, ts, task, command, exitCode, cwd, fingerprint, scope, actor }
// 代码指纹：git 仓库 = HEAD + `git diff HEAD --binary` 哈希 + 未跟踪文件内容哈希；
// 非 git 目录 = 工作区文件（按 scope 前缀过滤，跳过 .git/node_modules）内容哈希。
// 复用规则：命令相同 + exitCode === 0 + 指纹相同 + 覆盖范围不缩水 → reusable=true，任何成员直接引用不重跑。
// 覆盖规则（当前检查的验证覆盖范围不得小于原记录）：
// - 记录不带 scope（全仓）：覆盖最广，可被无 scope 或任意带 scope 的当前检查复用，按全仓指纹是否仍相同判定；
// - 记录带 scope（窄范围）：只被 canonical scope 完全一致的当前检查复用（顺序/重复/逗号/末尾斜杠归一后相同）；
//   当前检查不带 scope 或 scope 不同（含更宽/包含原范围的组合）一律不复用，必须重跑。
//   窄记录只证明记录 scope 内当时是绿的，scope 外改动会让全仓检查失效，不能拿窄记录充当全仓绿记录。

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const SKIP_DIRS = new Set(['.git', 'node_modules'])
const MAX_HASH_FILE_BYTES = 8 * 1024 * 1024

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

function git(cwd, args, { buffer = true } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: buffer ? 'buffer' : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

function isGitWorkTree(cwd) {
  try {
    return git(cwd, ['rev-parse', '--is-inside-work-tree'], { buffer: false }).trim() === 'true'
  } catch {
    return false
  }
}

/**
 * 判断目录是否位于 git 链接 worktree（而非主工作区）。
 * 链接 worktree 的 --git-dir 指向 <common>/worktrees/<name>，与 --git-common-dir 不同；
 * 主工作区两者相同（返回 null）。台账指纹与记录都带上这个标记，主工作区不会误复用 worktree 里的绿记录。
 * @param {string} cwd
 * @returns {{linked: true, path: string, branch: string|null}|null}
 */
export function worktreeMarker(cwd = process.cwd()) {
  const abs = path.resolve(cwd)
  if (!isGitWorkTree(abs)) return null
  try {
    const gitDir = path.resolve(abs, git(abs, ['rev-parse', '--git-dir'], { buffer: false }).trim())
    const commonDir = path.resolve(abs, git(abs, ['rev-parse', '--git-common-dir'], { buffer: false }).trim())
    if (gitDir === commonDir) return null
    let top = abs
    try { top = path.resolve(git(abs, ['rev-parse', '--show-toplevel'], { buffer: false }).trim()) } catch { /* 保留 abs */ }
    let branch = null
    try {
      const name = git(abs, ['rev-parse', '--abbrev-ref', 'HEAD'], { buffer: false }).trim()
      branch = name && name !== 'HEAD' ? name : null
    } catch { branch = null }
    return { linked: true, path: top, branch }
  } catch {
    return null
  }
}

function worktreeKey(marker) {
  return marker && marker.linked === true ? `${marker.path}\u0000${marker.branch || ''}` : ''
}

function sameWorktree(a, b) {
  return worktreeKey(a) === worktreeKey(b)
}

function hashFileOrStat(absPath, relPath) {
  try {
    const st = fs.statSync(absPath)
    if (!st.isFile()) return `${relPath}:not-file`
    if (st.size > MAX_HASH_FILE_BYTES) return `${relPath}:size:${st.size}:mtime:${Math.trunc(st.mtimeMs)}`
    return `${relPath}:${sha256Hex(fs.readFileSync(absPath))}`
  } catch {
    return `${relPath}:missing`
  }
}

function normalizeScope(scope) {
  const raw = Array.isArray(scope) ? scope : (scope ? [scope] : [])
  return raw.flatMap((s) => String(s).split(',')).map((s) => s.trim().replace(/^\.\//, '')).filter(Boolean)
}

/** 规范化 scope：归一后去重、去末尾斜杠、排序，用于覆盖范围比较与指纹计算（顺序/写法不影响语义）。 */
export function canonicalScope(scope) {
  const cleaned = normalizeScope(scope).map((s) => (s.length > 1 ? s.replace(/\/+$/, '') : s)).filter(Boolean)
  return [...new Set(cleaned)].sort()
}

function inScope(relPath, scope) {
  if (scope.length === 0) return true
  return scope.some((prefix) => {
    if (prefix.endsWith('/**')) {
      const base = prefix.slice(0, -3).replace(/\/$/, '')
      return relPath === base || relPath.startsWith(base === '' ? '' : base + '/')
    }
    const clean = prefix.replace(/\/$/, '')
    return relPath === clean || relPath.startsWith(clean + '/')
  })
}

/**
 * 计算工作区当前代码指纹。
 * @param {string} [cwd] - 工作区目录。
 * @param {{scope?: string[]|string}} [options] - 非 git 回退时的路径前缀过滤。
 * @returns {{fingerprint: string, git: boolean, cwd: string, worktree: {linked: true, path: string, branch: string|null}|null}}
 */
export function computeFingerprint(cwd = process.cwd(), { scope } = {}) {
  const abs = path.resolve(cwd)
  const scopes = canonicalScope(scope)
  if (isGitWorkTree(abs)) {
    const wt = worktreeMarker(abs)
    let head = 'unborn'
    try {
      head = git(abs, ['rev-parse', 'HEAD'], { buffer: false }).trim()
    } catch { /* 无提交仓库按 unborn 处理 */ }
    let diff = Buffer.alloc(0)
    let trackedTree = ''
    const pathArgs = scopes.length > 0 ? ['--', ...scopes] : []
    try {
      trackedTree = head === 'unborn'
        ? git(abs, ['ls-files', '--stage', '-z', ...pathArgs], { buffer: false })
        : git(abs, ['ls-tree', '-r', 'HEAD', ...pathArgs], { buffer: false })
    } catch { trackedTree = '' }
    try {
      diff = git(abs, head === 'unborn' ? ['diff', '--binary', ...pathArgs] : ['diff', 'HEAD', '--binary', ...pathArgs])
    } catch { diff = Buffer.alloc(0) }
    let untracked = []
    try {
      const out = git(abs, ['ls-files', '--others', '--exclude-standard', '-z', ...pathArgs], { buffer: false })
      untracked = out.split('\0').filter(Boolean).sort().map((rel) => hashFileOrStat(path.join(abs, rel), rel))
    } catch { untracked = [] }
    // 有 scope 时只按 scope 内跟踪树/改动/未跟踪文件算指纹；无 scope 保持整仓 HEAD 指纹。
    // 链接 worktree 额外带 worktree 标记进哈希；主工作区（wt=null）保持与旧记录一致的 payload。
    const fingerprint = sha256Hex(JSON.stringify({
      v: 1,
      git: true,
      head: (scopes.length > 0 || head === 'unborn') ? undefined : head,
      tree: scopes.length > 0 ? trackedTree : undefined,
      diff: sha256Hex(diff),
      untracked,
      ...(wt ? { worktree: wt } : {}),
    }))
    return { fingerprint, git: true, cwd: abs, worktree: wt }
  }

  const files = []
  const walk = (dir, relBase) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(path.join(dir, entry.name), relBase ? `${relBase}/${entry.name}` : entry.name)
      } else if (entry.isFile()) {
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name
        if (inScope(rel, scopes)) files.push(hashFileOrStat(path.join(dir, entry.name), rel))
      }
    }
  }
  walk(abs, '')
  files.sort()
  const fingerprint = sha256Hex(JSON.stringify({ v: 1, git: false, files }))
  return { fingerprint, git: false, cwd: abs, worktree: null }
}

/** 读取台账条目（文件不存在或坏行容错）。 */
export function readLedger(ledgerPath) {
  let text = ''
  try { text = fs.readFileSync(ledgerPath, 'utf8') } catch { return [] }
  const entries = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') entries.push(parsed)
    } catch { /* 坏行跳过 */ }
  }
  return entries
}

/** 追加一条台账记录并返回该条记录。 */
export function recordEntry({ ledger, cwd = process.cwd(), task = null, command, exitCode, scope, actor = null } = {}) {
  if (!command || typeof command !== 'string') throw new Error('record requires --cmd "<command>"')
  const code = Number(exitCode)
  if (!Number.isFinite(code)) throw new Error('record requires --exit <exitCode>')
  const canonical = canonicalScope(scope)
  const fp = computeFingerprint(cwd, { scope: canonical })
  const entry = {
    id: `e-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    ts: new Date().toISOString(),
    git: fp.git,
    task: task || null,
    command,
    exitCode: code,
    cwd: fp.cwd,
    fingerprint: fp.fingerprint,
    scope: canonical,
    actor: actor || null,
    worktree: fp.worktree || null,
  }
  const target = ledger || defaultLedgerPath()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.appendFileSync(target, JSON.stringify(entry) + '\n', 'utf8')
  return entry
}

/**
 * 查同指纹同命令的绿记录（可复用即不重跑）。
 * 覆盖规则（当前检查的验证覆盖范围不得小于原记录）：
 * - 记录无 scope（全仓）：可被无 scope 或任意带 scope 的当前检查复用；按全仓当前指纹与记录比对，全仓有任何改动都不命中。
 * - 记录带 scope（窄范围）：只被 canonical scope 完全一致的当前检查复用；当前 check 无 scope 或 scope 不同一律不复用。
 * - 指纹比较一律按「记录自己的 canonical scope」在当前工作区重算，与记录 fingerprint 相等才算绿记录仍成立。
 */
export function checkReuse({ ledger, cwd = process.cwd(), command, scope } = {}) {
  if (!command || typeof command !== 'string') throw new Error('check requires --cmd "<command>"')
  const target = ledger || defaultLedgerPath()
  const fp = computeFingerprint(cwd, { scope })
  const checkScope = canonicalScope(scope)
  const checkKey = JSON.stringify(checkScope)
  // 台账隔离：只认同一 worktree 标记的记录。主工作区（null）不会命中有 worktree 标记的绿记录；
  // 某个 worktree 也不会复用主工作区或其他 worktree 的绿记录。
  const entries = readLedger(target).filter(e => e && e.command === command && Number(e.exitCode) === 0
    && (typeof e.cwd !== 'string' || e.cwd === fp.cwd)
    && sameWorktree(e.worktree, fp.worktree))
  const fullFp = checkScope.length === 0 ? fp.fingerprint : null
  const fpAtScope = new Map()
  const currentFingerprintAt = (sc) => {
    const key = JSON.stringify(sc)
    if (!fpAtScope.has(key)) {
      fpAtScope.set(key, sc.length === 0
        ? (fullFp ?? computeFingerprint(cwd).fingerprint)
        : computeFingerprint(cwd, { scope: sc }).fingerprint)
    }
    return fpAtScope.get(key)
  }
  let hit = null
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    // git / 非 git 指纹算法不同，只与同类型记录比对（旧记录缺 git 字段时按兼容处理）。
    if (fp.git && e.git === false) continue
    if (!fp.git && e.git === true) continue
    const recScope = canonicalScope(e.scope)
    // 覆盖范围不得小于原记录：窄记录只接受同 canonical scope 的当前检查；
    // 无 scope 当前检查（全仓）不复用任何窄 scope 记录；更宽/包含原记录的不同 scope 也不复用。
    if (recScope.length > 0 && JSON.stringify(recScope) !== checkKey) continue
    if (e.fingerprint === currentFingerprintAt(recScope)) { hit = e; break }
  }
  return {
    reusable: Boolean(hit),
    entry: hit,
    currentFingerprint: hit ? hit.fingerprint : fp.fingerprint,
    git: fp.git,
    worktree: fp.worktree || null,
    ledger: target,
  }
}

export function defaultLedgerPath() {
  const env = process.env.KT_SQUAD_LEDGER
  if (env) return path.resolve(env)
  return path.join(os.homedir(), '.dsh', 'kt-rewind', 'squad', 'default', 'ledger.jsonl')
}

export function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) { out._.push(arg); continue }
    const eq = arg.indexOf('=')
    if (eq > 0) {
      pushOption(out, arg.slice(2, eq), arg.slice(eq + 1))
    } else {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out[key] = true
      else { pushOption(out, key, next); i++ }
    }
  }
  return out
}

function pushOption(out, key, value) {
  if (key === 'scope') {
    out.scope = [...(Array.isArray(out.scope) ? out.scope : out.scope ? [out.scope] : []), value]
  } else {
    out[key] = value
  }
}

const USAGE = [
  'kt-squad — 小队共享验证台账 CLI',
  '用法：',
  '  kt-squad fingerprint [--cwd DIR] [--scope PREFIX]',
  '  kt-squad record --task ID --cmd "<command>" --exit <code> [--cwd DIR] [--scope PREFIX] [--ledger FILE] [--actor NAME]   # 不传 --scope = 全仓范围记录',
  '  kt-squad check --cmd "<command>" [--cwd DIR] [--scope PREFIX] [--ledger FILE]   # 带 scope 记录只被同 scope 检查复用；不带 --scope 的全仓检查不复用窄 scope 记录',
  '  kt-squad list [--task ID] [--ledger FILE]',
].join('\n')

/** CLI 入口；返回进程退出码。 */
export async function main(argv) {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === '--help' || cmd === 'help') {
    process.stdout.write(USAGE + '\n')
    return 0
  }
  const args = parseArgs(rest)
  try {
    if (cmd === 'fingerprint') {
      process.stdout.write(JSON.stringify(computeFingerprint(args.cwd || process.cwd(), { scope: args.scope }), null, 2) + '\n')
      return 0
    }
    if (cmd === 'record') {
      const entry = recordEntry({
        ledger: args.ledger,
        cwd: args.cwd || process.cwd(),
        task: args.task,
        command: args.cmd,
        exitCode: args.exit,
        scope: args.scope,
        actor: args.actor,
      })
      process.stdout.write(JSON.stringify(entry, null, 2) + '\n')
      return 0
    }
    if (cmd === 'check') {
      const res = checkReuse({ ledger: args.ledger, cwd: args.cwd || process.cwd(), command: args.cmd, scope: args.scope })
      process.stdout.write(JSON.stringify(res, null, 2) + '\n')
      return 0
    }
    if (cmd === 'list') {
      const entries = readLedger(args.ledger || defaultLedgerPath()).filter((e) => !args.task || e.task === args.task)
      process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
      return 0
    }
    process.stderr.write(`未知子命令：${cmd}\n${USAGE}\n`)
    return 1
  } catch (error) {
    process.stderr.write(`kt-squad: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
