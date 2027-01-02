#!/usr/bin/env node
// scripts/compat-watch/watch.mjs — 定时盯 DSH 新版本，隔离 worktree 自动适配 kt-rewind。
//
// 用法：
//   node scripts/compat-watch/watch.mjs               # 正常巡检（launchd 每 12 小时调用）
//   node scripts/compat-watch/watch.mjs --dry-run     # 只做隔离实测/收尾/旧宿主回归，不 commit/push/发版
//   node scripts/compat-watch/watch.mjs --force       # 忽略「同版本失败后不重试」的短路
//   node scripts/compat-watch/watch.mjs --version X   # 指定候选版本（配合 --dry-run 做端到端冒烟）
//   node scripts/compat-watch/watch.mjs --status      # 读取上次巡检状态
//
// 状态与日志只写 ~/.dsh/kt-rewind-compat-watch/（可用 KT_WATCH_HOME 覆盖），不动工作区文件以外的配置。

import { spawnSync } from 'node:child_process'
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appendVerifiedVersionToCompatTest,
  buildChangelogEntry,
  buildUserChangelogEntry,
  bumpPatch,
  classifyAgentFailure,
  findWeakenedTestAssertions,
  parseFeedVersion,
  preparePackageJson,
  resolveCordisVersion,
  selectCandidateVersion,
  syncLockVersion,
  updateCompatModule,
  updateCompatRange,
  updateCompatibilityDoc,
  updateCompatTestPin,
  upsertUserChangelog,
  upsertChangelog,
  widenRangeForCandidate,
} from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '../..')
const STATE_DIR = process.env.KT_WATCH_HOME || path.join(os.homedir(), '.dsh', 'kt-rewind-compat-watch')
const LOG_DIR = path.join(STATE_DIR, 'logs')
const WORK_ROOT = path.join(STATE_DIR, 'worktrees')
const REPORT_DIR = path.join(STATE_DIR, 'reports')
const STATE_FILE = path.join(STATE_DIR, 'state.json')
const LAST_RUN_FILE = path.join(STATE_DIR, 'last-run.json')
const MODEL_PATCH = path.join(HERE, 'model.patch.yml')
const MODEL_NAME = 'DeepSeek V4.1 Flash · WorkBuddy AI（workbuddy-ai/deepseek-v4.1-flash）'
const REGISTRY = process.env.KT_WATCH_REGISTRY || 'https://registry.npmjs.org'
const HOST_PACKAGE = '@deepseek-ai/dsh-session'
const DESKTOP_ASAR_CANDIDATES = [
  process.env.KT_DSH_APP_ASAR,
  '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar',
  path.join(os.homedir(), 'Applications/DeepSeek Harness.app/Contents/Resources/app.asar'),
].filter(Boolean)
const DESKTOP_FEED_CHANNELS = ['stable', 'develop', 'nightly']
const NPM_TIMEOUT = 300_000
const VERIFY_TIMEOUT = 240_000
const AGENT_TIMEOUT = 20 * 60_000
const MAX_AGENT_ROUNDS = 2

const run = { id: newId(), dir: null, lines: [] }

function newId() {
  return `${new Date().toISOString().replace(/[-:.TZ]/gu, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`
  run.lines.push(line)
  process.stdout.write(`${line}\n`)
}

function saveLog(name, text) {
  if (run.dir === null) return null
  const file = path.join(run.dir, name)
  writeFileSync(file, text)
  return file
}

function tail(text, length = 8000) {
  const value = String(text ?? '')
  return value.length <= length ? value : value.slice(-length)
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function notify(title, message) {
  if (process.env.KT_WATCH_DISABLE_NOTIFY === '1') return
  try {
    const text = String(message).replace(/\s+/gu, ' ').slice(0, 200)
    spawnSync('/usr/bin/osascript', ['-e', `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`], { timeout: 8000 })
  } catch {
    // 通知失败不影响流水线结果
  }
}

/**
 * 同步执行命令，返回退出码与合并输出。
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, input?: string }} [options]
 */
function sh(command, args, { cwd = REPO, timeoutMs = 120_000, input } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    input,
    env: {
      ...process.env,
      CI: '1',
      NO_COLOR: '1',
      GIT_TERMINAL_PROMPT: '0',
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
    },
  })
  let output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.error) output += `\n[spawn error] ${result.error.message}`
  return { ok: result.status === 0 && !result.error, code: result.status ?? -1, output }
}

async function fetchJson(url, timeoutMs = 30_000, attempts = 3) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'kt-rewind-compat-watch' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`)
      return await response.json()
    } catch (error) {
      lastError = error
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt * attempt))
    }
  }
  throw lastError
}

/**
 * 从 app.asar 里读取指定条目的文本（不整包解压）。用于确认本机桌面实际加载的宿主版本。
 * @param {string} asarPath
 * @param {string} entryPath
 * @returns {string}
 */
function readAsarEntry(asarPath, entryPath) {
  const fd = openSync(asarPath, 'r')
  try {
    const lead = Buffer.alloc(16)
    readSync(fd, lead, 0, 16, 0)
    const headerSize = lead.readUInt32LE(4)
    const jsonSize = lead.readUInt32LE(12)
    const headerBuffer = Buffer.alloc(jsonSize)
    readSync(fd, headerBuffer, 0, jsonSize, 16)
    let node = JSON.parse(headerBuffer.toString('utf8'))
    for (const part of entryPath.split('/')) {
      node = node.files?.[part]
      if (node === undefined) throw new Error(`asar 中没有 ${entryPath}`)
    }
    const content = Buffer.alloc(node.size)
    readSync(fd, content, 0, node.size, 8 + headerSize + Number(node.offset))
    return content.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * 本机桌面 App 实际内置的宿主版本（不是仓库里 devDependencies 钉的版本）。
 * @returns {{ version: string, asarPath: string } | null}
 */
function detectInstalledDesktop() {
  for (const asarPath of DESKTOP_ASAR_CANDIDATES) {
    if (!existsSync(asarPath)) continue
    try {
      const pkg = JSON.parse(readAsarEntry(asarPath, 'dsh/node_modules/@deepseek-ai/dsh-session/package.json'))
      if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/u.test(pkg.version)) return { version: pkg.version, asarPath }
    } catch {
      // 换下一个候选路径
    }
  }
  return null
}

/**
 * 读取桌面自动更新通道清单（stable / develop / nightly），它们可能比 npm 更早或包含不同内容。
 * @returns {Promise<Record<string, string>>}
 */
async function fetchDesktopFeeds() {
  const target = process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64'
  const feeds = {}
  for (const channel of DESKTOP_FEED_CHANNELS) {
    try {
      const url = `https://download.deepseek.com/dsh-desk/feeds/${target}/${channel}-mac.yml?t=${Date.now()}`
      const response = await fetch(url, {
        headers: { 'user-agent': 'kt-rewind-compat-watch', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) continue
      const version = parseFeedVersion(await response.text())
      if (version !== null) feeds[channel] = version
    } catch {
      // 单个通道取不到就跳过，不阻塞 npm 巡检
    }
  }
  return feeds
}

function parseArgs(argv) {
  const args = { dryRun: false, force: false, status: false, version: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--force') args.force = true
    else if (arg === '--status') args.status = true
    else if (arg === '--version') args.version = argv[++index] ?? null
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 13).join('\n'))
      process.exit(0)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  if (args.version !== null && !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(args.version)) throw new Error(`--version 无效：${args.version}`)
  return args
}

function readCompatState() {
  const source = readFileSync(path.join(REPO, 'plugin/lib/compat.mjs'), 'utf8')
  const versions = [...(/export const SUPPORTED_DSH_VERSIONS = Object\.freeze\(\[([^\]]*)\]\)/u.exec(source)?.[1] ?? '').matchAll(/'([^']+)'/gu)].map((m) => m[1])
  const range = /export const SUPPORTED_DSH_RANGE = '([^']+)'/u.exec(source)?.[1]
  if (versions.length === 0 || range === undefined) throw new Error('读取 plugin/lib/compat.mjs 的版本清单或区间失败')
  return { source, versions, range }
}

async function fetchUpgradeNotes(baseline) {
  if (process.env.KT_WATCH_OFFLINE === '1') return '（离线夹具：跳过 upgrade-guide 拉取）'
  try {
    const api = `https://api.github.com/repos/deepseek-ai/deepseek-harness/contents/docs/upgrade-guide/v${encodeURIComponent(baseline)}?ref=master`
    const response = await fetch(api, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'kt-rewind-compat-watch' },
      signal: AbortSignal.timeout(20_000),
    })
    if (!response.ok) return `（未取到 v${baseline} 的官方 upgrade-guide：HTTP ${response.status}）`
    const items = await response.json()
    if (!Array.isArray(items)) return '（upgrade-guide 目录为空）'
    let notes = ''
    for (const item of items.filter((entry) => entry.type === 'dir').slice(0, 8)) {
      const url = `https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master/docs/upgrade-guide/v${encodeURIComponent(baseline)}/${encodeURIComponent(item.name)}/guide.zh.md`
      try {
        const guide = await fetch(url, { signal: AbortSignal.timeout(15_000) })
        if (!guide.ok) continue
        notes += `### ${item.name}\n${(await guide.text()).trim()}\n\n`
        if (notes.length > 24_000) break
      } catch {
        // 单篇取不到就跳过
      }
    }
    return notes.trim() || '（该版本目录没有可读取的指南）'
  } catch (error) {
    return `（取官方 upgrade-guide 失败：${error.message}）`
  }
}

function buildAgentPrompt({ candidate, baseline, failure, attempt, notes, verifyCmd }) {
  return [
    `你是 kt-rewind 插件的自动适配代理。DSH 新版本 ${candidate} 已发布，当前仓库（工作目录）是隔离的 git worktree，plugin/devDependencies 里与旧基线一致的 DSH 包已经升到 ${candidate}。`,
    '',
    `刚跑完 \`npm run verify\` 失败（第 ${attempt} 轮修复）。失败输出末尾：`,
    '```',
    tail(failure, 9000),
    '```',
    '',
    '你的任务：只修改 plugin/ 下的源码和必要的测试，让 `npm run verify` 全部通过，并保持对当前已安装桌面版宿主（基线 ' + baseline + '）的向后兼容——同一份源码要在新旧宿主都能工作，接口差异用能力探测/双路径回退，不要硬编码只走新版。',
    '',
    '硬性约束：',
    '- 先读 plugin/AGENTS.md，遵守其中的约定。',
    '- 只允许改 plugin/ 内的文件；不要执行 git commit / push / tag，不要运行发版命令。',
    `- 不要改动版本号、CHANGELOG、plugin/lib/compat.mjs 的 SUPPORTED_DSH_VERSIONS/SUPPORTED_DSH_RANGE、plugin/docs/compatibility.md，这些由流水线收尾统一处理。`,
    '- 不要为了让测试变绿而删除或放宽既有测试断言；新增行为可以补测试。已由流水线机械更新的版本钉死断言不用管。',
    '- 你可以运行 `cd plugin && npm run verify`（或 `npm test`）反复验证；npm install 已完成，不需要也不要换回旧宿主依赖。',
    '- 修不动就如实说明卡在哪个接口/哪个测试和你的判断，不要猜测性大改。',
    '',
    `可用的官方升级说明（从基线 v${baseline} 出发相关条目，来自 deepseek-harness 仓库 docs/upgrade-guide）：`,
    notes,
    '',
    '完成后最后一行给出一句话改动摘要。',
  ].join('\n')
}

function runVerify(dir) {
  log(`运行 verify：${dir}`)
  const started = Date.now()
  const result = sh('npm', ['run', 'verify'], { cwd: path.join(dir, 'plugin'), timeoutMs: VERIFY_TIMEOUT })
  log(`verify 退出码=${result.code} 用时=${Math.round((Date.now() - started) / 1000)}s`)
  return result
}

function statusSummary(status, extra = {}) {
  return { status, at: new Date().toISOString(), runId: run.id, logDir: run.dir, ...extra }
}

function finish(result) {
  saveLog('run.log', `${run.lines.join('\n')}\n\n${JSON.stringify(result.summary, null, 2)}\n`)
  const state = readJson(STATE_FILE) ?? {}
  state.lastCheckedAt = new Date().toISOString()
  state.lastRunId = run.id
  state.lastResult = result.summary
  if (result.summary.candidate) state.lastSeenVersion = result.summary.candidate
  if (result.summary.candidate && ['published', 'dry-run-success', 'failed'].includes(result.summary.status) && state.awaitedVersion === result.summary.candidate) {
    delete state.awaitedVersion
  }
  if (result.summary.status === 'published' || result.summary.status === 'dry-run-success') {
    if (state.lastFailedVersion === result.summary.candidate) delete state.lastFailedVersion
  } else if (result.summary.status === 'failed' && result.summary.candidate && result.summary.stage !== 'agent-unavailable') {
    state.lastFailedVersion = result.summary.candidate
  }
  writeJson(STATE_FILE, state)
  writeJson(LAST_RUN_FILE, result.summary)
  process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`)
  process.exit(result.exitCode ?? (result.summary.status === 'failed' ? 1 : 0))
}

/**
 * 在隔离 worktree 里执行一次完整适配。
 * @param {string} candidate
 * @param {{ baseline: string, oldVersion: string, meta: object, args: object, compat: object }} context
 */
async function runPipeline(candidate, { baseline, oldVersion, meta, args, compat }) {
  const branch = `auto/compat-${candidate}-${run.id}`
  const workDir = path.join(WORK_ROOT, `${candidate}-${run.id}`)
  const oldHostDir = path.join(WORK_ROOT, `${candidate}-${run.id}-oldhost`)
  const pluginDir = path.join(workDir, 'plugin')
  const cleanupWorktree = () => {
    sh('git', ['worktree', 'remove', '--force', workDir], { timeoutMs: 60_000 })
    sh('git', ['branch', '-D', branch], { timeoutMs: 30_000 })
  }

  log(`候选版本 ${candidate}（当前仓库基线 ${baseline}，插件版本 ${oldVersion}），创建隔离 worktree ${workDir}`)
  const add = sh('git', ['worktree', 'add', '-B', branch, workDir, 'main'], { timeoutMs: 60_000 })
  if (!add.ok) return { summary: statusSummary('failed', { candidate, stage: 'worktree', detail: tail(add.output, 2000) }) }
  const baseSha = sh('git', ['rev-parse', 'main']).output.trim()
  saveLog('git-worktree-add.log', add.output)
  // 自动适配代理只能新增测试或新增断言；先快照既有测试（compat 版本钉死断言由流水线机械维护，单独排除）。
  const testSnapshot = collectExistingTests(pluginDir)

  // 1) 依赖与版本钉死断言准备
  const pkgPath = path.join(pluginDir, 'package.json')
  const lockPath = path.join(pluginDir, 'package-lock.json')
  const originalPkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const candidateMeta = meta.versions?.[candidate] ?? {}
  let cordisVersion
  if (typeof candidateMeta.peerDependencies?.['@deepseek-ai/cordis'] === 'string') {
    try {
      const cordisPackument = await fetchJson(`${REGISTRY}/@deepseek-ai%2Fcordis`)
      cordisVersion = resolveCordisVersion(candidateMeta, Object.keys(cordisPackument.versions ?? {}))
    } catch (error) {
      log(`无法查询 Cordis 版本，保留当前值：${error.message}`)
    }
  }
  const prepared = preparePackageJson(originalPkg, { baseline, candidate, cordisVersion, supportedRange: compat.range })
  if (prepared.changed) writeFileSync(pkgPath, `${JSON.stringify(prepared.pkg, null, 2)}\n`)
  const testPath = path.join(pluginDir, 'test/compat.test.mjs')
  const testSource = readFileSync(testPath, 'utf8')
  const pinnedTest = updateCompatTestPin(testSource, { baseline, candidate })
  if (pinnedTest !== testSource) writeFileSync(testPath, pinnedTest)
  // 候选跨区间上界时，必须在第一次新宿主 verify 前把 compat.mjs 的支持区间扩到包含候选，
  // 否则兼容性断言必然失败，只能被逼去改测试或改白名单。已验证清单仍留到收尾复测通过后再追加。
  const prepareCompatPath = path.join(pluginDir, 'lib/compat.mjs')
  const prepareCompatSource = readFileSync(prepareCompatPath, 'utf8')
  const preparedRange = widenRangeForCandidate(compat.range, candidate)
  const rangedCompat = updateCompatRange(prepareCompatSource, preparedRange)
  if (rangedCompat !== prepareCompatSource) writeFileSync(prepareCompatPath, rangedCompat)
  log(prepared.changed ? `已升级 devDependencies（Cordis=${cordisVersion ?? '保持原值'}）` : 'package.json 无需升级')

  const install = prepared.changed
    ? sh('npm', ['install', '--no-audit', '--no-fund', '--legacy-peer-deps'], { cwd: pluginDir, timeoutMs: NPM_TIMEOUT })
    : sh('npm', ['ci', '--no-audit', '--no-fund'], { cwd: pluginDir, timeoutMs: NPM_TIMEOUT })
  saveLog('npm-install-new-host.log', install.output)
  log(`依赖安装退出码=${install.code}`)

  // 2) 新宿主 verify；失败才请编码代理修
  let verify = install.ok
    ? runVerify(workDir)
    : { ok: false, code: install.code, output: install.output }
  if (!install.ok) log('依赖安装失败，交给编码代理尝试修复')
  let agentRounds = 0
  let lastFailureFile = saveLog('verify-attempt0.log', verify.output)
  while (!verify.ok && agentRounds < MAX_AGENT_ROUNDS) {
    agentRounds += 1
    const notes = await fetchUpgradeNotes(baseline)
    saveLog(`upgrade-notes-round${agentRounds}.md`, notes)
    const prompt = buildAgentPrompt({ candidate, baseline, failure: verify.output, attempt: agentRounds, notes })
    log(`启动自动适配代理（第 ${agentRounds} 轮，模型 ${MODEL_NAME}）`)
    const agent = sh('dsh', ['--profile', 'headless', '--patch', MODEL_PATCH, '-'], {
      cwd: workDir,
      timeoutMs: AGENT_TIMEOUT,
      input: prompt,
    })
    saveLog(`agent-round${agentRounds}.log`, `${agent.output}\n\n===== PROMPT =====\n${prompt}\n`)
    log(`代理退出码=${agent.code}，输出末尾：${tail(agent.output.trim(), 300).replace(/\s+/gu, ' ')}`)
    const agentFailure = classifyAgentFailure(agent)
    if (agentFailure.unavailable) {
      log(`自动适配代理不可用（启动阶段失败），立即中止：${agentFailure.detail}`)
      const report = [
        `# kt-rewind 自动适配中止：代理不可用（DSH ${candidate}）`,
        '',
        `- 时间：${new Date().toISOString()}`,
        `- 基线：${baseline}`,
        `- 代理轮数：${agentRounds}（模型 ${MODEL_NAME}）`,
        `- worktree：${workDir}`,
        `- 代理日志：${path.join(run.dir, `agent-round${agentRounds}.log`)}`,
        '',
        '## 代理错误',
        '',
        '```',
        tail(agent.output.trim(), 2000),
        '```',
        '',
        '## 结论（基础设施故障，不是候选版本或插件源码的问题）',
        '',
        '- 自动适配代理在启动阶段就失败了，没有对 plugin/ 做任何改动；重试下一轮没有意义，流水线已立即中止。',
        `- 请检查 scripts/compat-watch/model.patch.yml 指定的模型是否仍在 ~/.dsh/profiles/headless 的模型列表里（当前：${MODEL_NAME}），修正后重跑。`,
        '- 本次不记入 lastFailedVersion，下一轮定时巡检会自动重试。',
        '- 本次未执行 git commit / merge / push / tag / npm 发布；worktree 与日志已保留。',
      ].join('\n')
      const reportFile = path.join(REPORT_DIR, `failed-agent-unavailable-${candidate}-${run.id}.md`)
      mkdirSync(REPORT_DIR, { recursive: true })
      writeFileSync(reportFile, `${report}\n`)
      notify('kt-rewind 自动适配中止：代理不可用', `DSH ${candidate} 的自动适配代理未启动成功：${agentFailure.detail}（${reportFile}）`)
      return { summary: statusSummary('failed', { candidate, stage: 'agent-unavailable', agentRounds, worktree: workDir, report: reportFile, detail: agentFailure.detail }) }
    }
    const integrityProblems = findWeakenedTestAssertions(testSnapshot, collectExistingTests(pluginDir))
    if (integrityProblems.length > 0) {
      saveLog(`test-integrity-round${agentRounds}.log`, `${integrityProblems.join('\n')}\n`)
      const report = [
        `# kt-rewind 自动适配中止：DSH ${candidate} 改动了既有测试断言`,
        '',
        `- 时间：${new Date().toISOString()}`,
        `- 基线：${baseline}`,
        `- 代理轮数：${agentRounds}（模型 ${MODEL_NAME}）`,
        `- worktree：${workDir}`,
        '',
        '## 完整性校验发现的问题',
        '',
        ...integrityProblems.map((problem) => `- ${problem}`),
        '',
        '## 结论（需人工处理）',
        '',
        '自动适配代理删除、跳过或改弱了既有测试断言，违反「禁止为让测试变绿而删除或放宽既有测试断言」的约束，流水线已中止：',
        '本次未执行 git commit / merge / push / tag / npm 发布。请人工审查该 worktree 与上述测试文件：',
        '若新宿主确实改变了契约，需人工决定改写测试并补充兼容说明，或暂缓支持该宿主；处理后可用 --force 重跑。',
      ].join('\n')
      const reportFile = path.join(REPORT_DIR, `failed-test-integrity-${candidate}-${run.id}.md`)
      mkdirSync(REPORT_DIR, { recursive: true })
      writeFileSync(reportFile, `${report}\n`)
      notify('kt-rewind 自动适配中止', `DSH ${candidate} 的自动适配改动了既有测试断言：${reportFile}`)
      return { summary: statusSummary('failed', { candidate, stage: 'test-integrity', agentRounds, worktree: workDir, report: reportFile }) }
    }
    // 代理可能动了依赖声明：补一次安装（失败也继续看 verify 输出）
    const reinstall = sh('npm', ['install', '--no-audit', '--no-fund', '--legacy-peer-deps'], { cwd: pluginDir, timeoutMs: NPM_TIMEOUT })
    saveLog(`agent-round${agentRounds}-reinstall.log`, reinstall.output)
    verify = runVerify(workDir)
    lastFailureFile = saveLog(`verify-attempt${agentRounds}.log`, verify.output)
  }
  if (!verify.ok) {
    const report = [
      `# kt-rewind 自动适配失败：DSH ${candidate}`,
      '',
      `- 时间：${new Date().toISOString()}`,
      `- 基线：${baseline}`,
      `- 代理轮数：${agentRounds}（模型 ${MODEL_NAME}）`,
      `- worktree：${workDir}`,
      `- 完整 verify 日志：${lastFailureFile}`,
      '',
      '## 结论（需人工处理）',
      '',
      '- 自动适配代理在允许范围内（只改 plugin/ 源码或新增测试；禁止删除、跳过或放宽既有测试断言）未能让新宿主 verify 通过。',
      '- 常见原因是既有测试把旧宿主行为写死，而新宿主改变了契约：请人工判断是适配插件源码、显式调整既有断言并补充兼容说明，还是暂缓支持该宿主；流水线不会自动弱化既有测试。',
      '- 本次未执行 git commit / merge / push / tag / npm 发布；worktree 与日志已保留，处理后可用 --force 重跑。',
      '',
      '## verify 输出末尾',
      '```',
      tail(verify.output, 6000),
      '```',
    ].join('\n')
    const reportFile = path.join(REPORT_DIR, `failed-${candidate}-${run.id}.md`)
    mkdirSync(REPORT_DIR, { recursive: true })
    writeFileSync(reportFile, `${report}\n`)
    notify('kt-rewind 自动适配失败', `DSH ${candidate} 适配未通过，已保留 worktree 与报告：${reportFile}`)
    return { summary: statusSummary('failed', { candidate, stage: 'verify', agentRounds, worktree: workDir, report: reportFile }) }
  }
  log('新宿主 verify 全绿')

  // 3) 收尾：版本号、已验证清单、文档、CHANGELOG、锁文件版本
  const currentPkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const newVersion = currentPkg.version === oldVersion ? bumpPatch(oldVersion) : currentPkg.version
  const sourceChanged = sh('git', ['status', '--porcelain', '--', 'plugin'], { cwd: workDir })
    .output.split('\n')
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .filter((file) => !['plugin/package.json', 'plugin/package-lock.json', 'plugin/CHANGELOG.md', 'plugin/lib/compat.mjs', 'plugin/docs/compatibility.md', 'plugin/test/compat.test.mjs'].includes(file))
  currentPkg.version = newVersion
  writeFileSync(pkgPath, `${JSON.stringify(currentPkg, null, 2)}\n`)

  const compatPath = path.join(pluginDir, 'lib/compat.mjs')
  const compatSource = readFileSync(compatPath, 'utf8')
  const updatedRange = widenRangeForCandidate(compat.range, candidate)
  const updatedCompat = updateCompatModule(compatSource, { candidate, supportedRange: updatedRange })
  writeFileSync(compatPath, updatedCompat)
  const verifiedVersions = [...(/export const SUPPORTED_DSH_VERSIONS = Object\.freeze\(\[([^\]]*)\]\)/u.exec(updatedCompat)?.[1] ?? '').matchAll(/'([^']+)'/gu)].map((m) => m[1])

  const docPath = path.join(pluginDir, 'docs/compatibility.md')
  writeFileSync(docPath, updateCompatibilityDoc(readFileSync(docPath, 'utf8'), verifiedVersions))

  const finalizedTest = appendVerifiedVersionToCompatTest(readFileSync(testPath, 'utf8'), { baseline, candidate })
  writeFileSync(testPath, finalizedTest)

  const date = new Date().toLocaleDateString('sv-SE')
  const entry = buildChangelogEntry({ newVersion, date, candidate, baseline, changedFiles: sourceChanged, agentRounds })
  const changelogPath = path.join(pluginDir, 'CHANGELOG.md')
  writeFileSync(changelogPath, upsertChangelog(readFileSync(changelogPath, 'utf8'), newVersion, entry))
  // 根 CHANGELOG 是用户向版本说明，发布 workflow 从它生成 GitHub Release notes；缺失时跳过（夹具/旧仓兼容）。
  const userChangelogPath = path.join(workDir, 'CHANGELOG.md')
  if (existsSync(userChangelogPath)) {
    const userEntry = buildUserChangelogEntry({ newVersion, date, candidate, changedFiles: sourceChanged })
    writeFileSync(userChangelogPath, upsertUserChangelog(readFileSync(userChangelogPath, 'utf8'), newVersion, userEntry))
  }

  if (existsSync(lockPath)) writeFileSync(lockPath, syncLockVersion(readFileSync(lockPath, 'utf8'), newVersion))
  log(`收尾完成：插件版本 ${oldVersion} → ${newVersion}，已验证宿主 ${verifiedVersions.join('、')}`)

  // 4) 收尾后新宿主复测
  verify = runVerify(workDir)
  saveLog('verify-new-host-final.log', verify.output)
  if (!verify.ok) {
    const reportFile = path.join(REPORT_DIR, `failed-finalize-${candidate}-${run.id}.md`)
    mkdirSync(REPORT_DIR, { recursive: true })
    writeFileSync(reportFile, `# kt-rewind 自动适配收尾后失败：${candidate}\n\n- worktree：${workDir}\n- 日志：${saveLog('verify-new-host-final.log', verify.output)}\n\n\`\`\`\n${tail(verify.output, 5000)}\n\`\`\`\n`)
    notify('kt-rewind 自动适配失败', `DSH ${candidate} 收尾后复测未通过：${reportFile}`)
    return { summary: statusSummary('failed', { candidate, stage: 'finalize-verify', agentRounds, newVersion, worktree: workDir, report: reportFile }) }
  }
  log('收尾后新宿主 verify 全绿')

  // 5) 旧宿主回归：候选源码 + 主仓（当前）package.json / lock
  log('开始旧宿主回归（用主仓当前依赖跑 candidate 源码的自测）')
  fsRm(oldHostDir)
  cpSync(pluginDir, oldHostDir, { recursive: true, filter: (source) => !source.split(path.sep).includes('node_modules') })
  for (const file of ['package.json', 'package-lock.json']) {
    cpSync(path.join(REPO, 'plugin', file), path.join(oldHostDir, file))
  }
  // 旧宿主副本装的是基线依赖，版本钉死断言必须改回 baseline（只改旧宿主副本，不影响 workDir 的候选版本断言）。
  try {
    const oldCompatTestPath = path.join(oldHostDir, 'test/compat.test.mjs')
    const oldCompatSource = readFileSync(oldCompatTestPath, 'utf8')
    const oldPinned = updateCompatTestPin(oldCompatSource, { baseline: candidate, candidate: baseline })
    if (oldPinned !== oldCompatSource) writeFileSync(oldCompatTestPath, oldPinned)
  } catch (error) {
    log(`旧宿主 compat 版本断言回置失败：${error.message}`)
  }
  const oldInstall = sh('npm', ['ci', '--no-audit', '--no-fund'], { cwd: oldHostDir, timeoutMs: NPM_TIMEOUT })
  saveLog('npm-install-old-host.log', oldInstall.output)
  let oldVerify = oldInstall.ok
    ? sh('npm', ['run', 'verify'], { cwd: oldHostDir, timeoutMs: VERIFY_TIMEOUT })
    : { ok: false, code: oldInstall.code, output: oldInstall.output }
  saveLog('verify-old-host.log', oldVerify.output)
  log(`旧宿主回归退出码=${oldVerify.code}`)
  fsRm(oldHostDir)
  if (!oldVerify.ok) {
    const reportFile = path.join(REPORT_DIR, `failed-oldhost-${candidate}-${run.id}.md`)
    mkdirSync(REPORT_DIR, { recursive: true })
    writeFileSync(reportFile, `# kt-rewind 旧宿主回归失败：${candidate}\n\n- 基线 ${baseline}\n- worktree：${workDir}\n- 日志：${saveLog('verify-old-host.log', oldVerify.output)}\n\n\`\`\`\n${tail(oldVerify.output, 5000)}\n\`\`\`\n`)
    notify('kt-rewind 自动适配失败', `DSH ${candidate} 通过新宿主但旧宿主 ${baseline} 回归失败：${reportFile}`)
    return { summary: statusSummary('failed', { candidate, stage: 'old-host-verify', agentRounds, newVersion, worktree: workDir, report: reportFile }) }
  }
  log('旧宿主回归全绿')

  // 6) 改动范围检查：只允许 plugin/ 内文件与流水线维护的根 CHANGELOG.md
  const status = sh('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: workDir })
  const changed = status.output.split('\n').filter(Boolean).map((line) => line.slice(3).trim())
  const outside = changed.filter((file) => !file.startsWith('plugin/') && file !== 'CHANGELOG.md')
  if (outside.length > 0) {
    notify('kt-rewind 自动适配失败', `DSH ${candidate} 适配改动越出 plugin/：${outside.slice(0, 3).join('、')}`)
    return { summary: statusSummary('failed', { candidate, stage: 'scope-check', agentRounds, newVersion, worktree: workDir, outside }) }
  }
  const baseSummary = { candidate, baseline, previousVersion: oldVersion, newVersion, agentRounds, sourceChanged, changedFiles: changed }
  if (args.dryRun) {
    log('dry-run：跳过 commit / 合并 / push / tag / 发版，清理隔离 worktree')
    cleanupWorktree()
    return { summary: statusSummary('dry-run-success', baseSummary) }
  }

  // 7) 提交并快进主分支（主分支在本次工作期间不能被别人推进）
  // 适配 agent 允许新增测试/适配模块：范围检查已确认只有 plugin/ 与根 CHANGELOG.md 变更，提交前把新增与未跟踪文件一并纳入暂存区。
  const addPaths = ['add', '-A', '--', 'plugin']
  if (existsSync(path.join(workDir, 'CHANGELOG.md'))) addPaths.push('CHANGELOG.md')
  const addAll = sh('git', addPaths, { cwd: workDir, timeoutMs: 60_000 })
  if (!addAll.ok) {
    notify('kt-rewind 自动适配失败', `git add 失败：${tail(addAll.output, 120)}`)
    return { summary: statusSummary('failed', { ...baseSummary, stage: 'git-add', worktree: workDir }) }
  }
  const commit = sh('git', ['commit', '-m', `fix: 自动适配 DSH ${candidate}，发布 ${newVersion}`], { cwd: workDir, timeoutMs: 60_000 })
  saveLog('git-commit.log', commit.output)
  if (!commit.ok) {
    notify('kt-rewind 自动适配失败', `git commit 失败：${tail(commit.output, 120)}`)
    return { summary: statusSummary('failed', { ...baseSummary, stage: 'git-commit', worktree: workDir }) }
  }
  const mainHead = sh('git', ['rev-parse', 'main']).output.trim()
  const mainDirty = sh('git', ['status', '--porcelain', '--untracked-files=no']).output.trim()
  if (mainHead !== baseSha || mainDirty !== '') {
    notify('kt-rewind 自动适配未合并', `主分支在适配期间有变化，改动留在分支 ${branch}`)
    return { summary: statusSummary('failed', { ...baseSummary, stage: 'main-moved', branch, worktree: workDir }) }
  }
  const merge = sh('git', ['merge', '--ff-only', branch], { timeoutMs: 60_000 })
  saveLog('git-merge.log', merge.output)
  if (!merge.ok) {
    notify('kt-rewind 自动适配未合并', `合并主分支失败：${tail(merge.output, 120)}`)
    return { summary: statusSummary('failed', { ...baseSummary, stage: 'git-merge', branch, worktree: workDir }) }
  }
  // 主仓本地 devDependencies 与 lock 对齐，保证下次本地 verify 不缺包
  const mainInstall = sh('npm', ['ci', '--no-audit', '--no-fund'], { cwd: path.join(REPO, 'plugin'), timeoutMs: NPM_TIMEOUT })
  saveLog('npm-install-main.log', mainInstall.output)
  if (!mainInstall.ok) log(`warning: 主仓 npm ci 失败（不阻塞发版）：退出码 ${mainInstall.code}`)

  const push = sh('git', ['push', 'origin', 'main'], { timeoutMs: 120_000 })
  saveLog('git-push-main.log', push.output)
  if (!push.ok) {
    notify('kt-rewind 自动适配已合并但推送失败', `DSH ${candidate} 已进本地 main，推送 origin 失败，未打 tag`)
    return { summary: statusSummary('failed', { ...baseSummary, stage: 'git-push-main', worktree: workDir }) }
  }
  const tag = `v${newVersion}`
  const tagCreate = sh('git', ['tag', tag], { timeoutMs: 30_000 })
  if (!tagCreate.ok) {
    notify('kt-rewind 自动适配已合并但打 tag 失败', `DSH ${candidate} 已推送 main，创建 tag ${tag} 失败：${tail(tagCreate.output, 120)}`)
    return { summary: statusSummary('failed', { ...baseSummary, stage: 'git-tag', worktree: workDir }) }
  }
  const tagPush = sh('git', ['push', 'origin', tag], { timeoutMs: 120_000 })
  saveLog('git-push-tag.log', `${tagPush.output}`)
  if (!tagPush.ok) {
    notify('kt-rewind 自动适配已合并但推送 tag 失败', `DSH ${candidate} 已推送 main，推送 tag ${tag} 失败`)
    return { summary: statusSummary('failed', { ...baseSummary, stage: 'git-push-tag', worktree: workDir }) }
  }
  cleanupWorktree()
  notify('kt-rewind 已自动适配 DSH', `${candidate} → 插件 ${tag}，已推送 main 与 tag，Publish workflow 接手 npm 发布`)
  log(`已推送 main 与 tag ${tag}，Publish workflow 接手 npm 发布`)
  return { summary: statusSummary('published', { ...baseSummary, tag }) }
}

function fsRm(target) {
  rmSync(target, { recursive: true, force: true })
}

/**
 * 收集插件里既有的测试文件内容（相对 plugin/ 的路径 → 文本），排除由流水线机械维护的 compat.test.mjs。
 * @param {string} pluginDir
 * @returns {Record<string, string>}
 */
function collectExistingTests(pluginDir) {
  const snapshot = {}
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(absolute)
        continue
      }
      if (!entry.name.endsWith('.test.mjs')) continue
      const relativePath = `plugin/${path.relative(pluginDir, absolute).split(path.sep).join('/')}`
      if (relativePath === 'plugin/test/compat.test.mjs') continue
      snapshot[relativePath] = readFileSync(absolute, 'utf8')
    }
  }
  walk(path.join(pluginDir, 'test'))
  walk(path.join(pluginDir, 'client'))
  return snapshot
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.status) {
    process.stdout.write(`${JSON.stringify({ state: readJson(STATE_FILE), lastRun: readJson(LAST_RUN_FILE) }, null, 2)}\n`)
    return
  }
  mkdirSync(LOG_DIR, { recursive: true })
  mkdirSync(WORK_ROOT, { recursive: true })
  run.dir = path.join(LOG_DIR, run.id)
  mkdirSync(run.dir, { recursive: true })
  log(`开始巡检（dryRun=${args.dryRun} force=${args.force} version=${args.version ?? '自动'}，模型=${MODEL_NAME}）`)

  const compat = readCompatState()
  const pkg = JSON.parse(readFileSync(path.join(REPO, 'plugin/package.json'), 'utf8'))
  const baseline = String(pkg.devDependencies[HOST_PACKAGE]).replace(/^[\^~]/u, '')
  const oldVersion = pkg.version
  const state = readJson(STATE_FILE) ?? {}
  const installedDesktop = detectInstalledDesktop()
  log(`本机桌面实际运行时：${installedDesktop ? installedDesktop.version : '未找到已安装的 DeepSeek Harness.app'}（仓库 devDependencies 锁定基线 ${baseline}，插件版本 ${oldVersion}）`)

  let candidate = args.version
  let meta = null
  if (candidate === null) {
    let packument
    try {
      packument = await fetchJson(`${REGISTRY}/@deepseek-ai%2Fdsh-session`)
    } catch (error) {
      const detail = `${error.message}${error.cause ? ` (${error.cause.code ?? ''} ${error.cause.message ?? ''})`.trim() : ''}`
      log(`查询 npm 失败：${detail}`)
      return finish({ summary: statusSummary('failed', { stage: 'registry-query', detail }), exitCode: 1 })
    }
    meta = packument
    const npmVersions = Object.keys(packument.versions ?? {})
    const npmLatest = selectCandidateVersion('0.0.0-0', npmVersions)
    const desktopFeeds = await fetchDesktopFeeds()
    const feedSummary = Object.entries(desktopFeeds).map(([channel, version]) => `${channel}=${version}`).join(' ') || '（均未取到）'
    const externalVersions = [...Object.values(desktopFeeds), installedDesktop?.version]
    const observed = { baseline, npmLatest, desktopFeeds, installedDesktop: installedDesktop?.version ?? null }
    log(`版本源：npm 最高 ${npmLatest}；桌面通道 ${feedSummary}；本机桌面运行时 ${installedDesktop?.version ?? '未知'}`)
    candidate = selectCandidateVersion(baseline, npmVersions)
    if (candidate === null) {
      const externalCandidate = selectCandidateVersion(baseline, externalVersions)
      if (externalCandidate !== null) {
        log(`桌面已到 ${externalCandidate}，但 npm 上没有可安装的 @deepseek-ai/dsh-session@${externalCandidate}（npm 最高 ${npmLatest}），无法自动升级 devDependencies`)
        if (state.awaitedVersion !== externalCandidate) {
          notify('kt-rewind 巡检：桌面版本领先 npm', `本机桌面/桌面通道已是 ${externalCandidate}，npm 上没有同版本包；等 npm 发布后下一轮自动适配`)
          state.awaitedVersion = externalCandidate
        }
        return finish({ summary: statusSummary('awaiting-npm', { ...observed, candidate: externalCandidate }) })
      }
      log(`没有高于基线 ${baseline} 的新版（npm 最高 ${npmLatest}；桌面通道 ${feedSummary}；本机桌面运行时 ${installedDesktop?.version ?? '未知'}）`)
      return finish({ summary: statusSummary('up-to-date', { ...observed, candidate: null }) })
    }
    if (state.lastFailedVersion === candidate && !args.force) {
      log(`候选 ${candidate} 上次自动适配已失败，按短路策略不再重试（需人工处理后用 --force 重试）`)
      return finish({ summary: statusSummary('skipped-failed-before', { ...observed, candidate }) })
    }
  } else {
    try {
      meta = await fetchJson(`${REGISTRY}/@deepseek-ai%2Fdsh-session`)
    } catch (error) {
      log(`warning: 查询候选元数据失败，使用空元数据：${error.message}`)
      meta = { versions: {} }
    }
  }
  log(`发现候选 DSH 版本：${candidate}`)
  try {
    const result = await runPipeline(candidate, { baseline, oldVersion, meta, args, compat })
    return finish(result)
  } catch (error) {
    log(`流水线异常：${error.stack ?? error.message}`)
    notify('kt-rewind 自动适配异常', `${candidate}：${error.message}`)
    return finish({ summary: statusSummary('failed', { candidate, stage: 'exception', detail: error.message }) })
  }
}

await main()
