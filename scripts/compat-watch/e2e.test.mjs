// scripts/compat-watch/e2e.test.mjs — 发布流水线的离线端到端夹具测试。
//
// 夹具在系统临时目录里建一个完整的小仓库（临时 bare 远端 + clone），固定旧/新宿主包，
// 通过 PATH 上的 npm / dsh 替身与本地 127.0.0.1 registry 真实驱动 watch.mjs 的
// worktree → 升级依赖 → verify → 自动适配 → 收尾 → 旧宿主回归 → commit/merge/push/tag 全路径。
// 不访问外网，不写真实 ~/.dsh，不污染本仓库。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WATCH_DIR = HERE
const BASELINE = '0.4.1-alpha.1'
const OLD_RANGE = '>=0.3.0-0 <0.5.0-0'

const HOST_SOURCES = {
  legacy: {
    'package.json': JSON.stringify({ name: '@deepseek-ai/dsh-session', version: BASELINE, type: 'module', main: 'index.mjs' }, null, 2),
    'index.mjs': "export const HOST_FLAVOR = 'legacy'\nexport function greet(name) { return `legacy:${name}` }\n",
  },
  modern: (version) => ({
    'package.json': JSON.stringify({ name: '@deepseek-ai/dsh-session', version, type: 'module', main: 'index.mjs' }, null, 2),
    'index.mjs': "export const HOST_FLAVOR = 'modern'\nexport function greetV2(name) { return `modern-v2:${name}` }\n",
  }),
}

const FIXTURE_COMPAT = `// lib/compat.mjs — 夹具版兼容声明（结构与生产文件一致）。
export const SUPPORTED_DSH_VERSIONS = Object.freeze(['0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1'])
export const SUPPORTED_DSH_RANGE = '${OLD_RANGE}'
export const HOST_VERSION_PACKAGE = '@deepseek-ai/dsh-session'

function parse(text) {
  const m = /^(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?/u.exec(String(text).trim())
  return m === null ? null : { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? [] : m[4].split('.') }
}
function cmp(a, b) {
  for (let i = 0; i < 3; i += 1) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i]
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
    if (a.pre[i] === undefined) return -1
    if (b.pre[i] === undefined) return 1
    if (a.pre[i] === b.pre[i]) continue
    const an = /^\\d+$/u.test(a.pre[i])
    const bn = /^\\d+$/u.test(b.pre[i])
    if (an && bn) return Number(a.pre[i]) - Number(b.pre[i])
    if (an) return -1
    if (bn) return 1
    return a.pre[i] < b.pre[i] ? -1 : 1
  }
  return 0
}
export function satisfiesRange(version, range) {
  const parsed = typeof version === 'string' ? parse(version) : null
  if (parsed === null) return false
  for (const token of range.trim().split(/\\s+/u)) {
    const m = /^(>=|<=|>|<|=)?(.+)$/u.exec(token)
    const target = parse(m[2])
    if (target === null) return false
    const diff = cmp(parsed, target)
    const op = m[1] ?? '='
    if (op === '>=' && diff < 0) return false
    if (op === '>' && diff <= 0) return false
    if (op === '<=' && diff > 0) return false
    if (op === '<' && diff >= 0) return false
    if (op === '=' && diff !== 0) return false
  }
  return true
}
export function isSupportedDshVersion(version) {
  return typeof version === 'string' && satisfiesRange(version, SUPPORTED_DSH_RANGE)
}
export function checkHostCompatibility(version) {
  if (version === undefined || version === null || version === '') return { ok: true, unknown: true, detail: '宿主版本未知' }
  if (isSupportedDshVersion(String(version))) return { ok: true, unknown: false, version: String(version), detail: 'dsh-session@' + version }
  return { ok: false, unknown: false, version: String(version), detail: 'dsh-session@' + version + ' 不在支持区间 [' + SUPPORTED_DSH_RANGE + ']；插件已停用' }
}
export function readHostDshVersion(fromUrl = import.meta.url) {
  try {
    const require = createRequire(fromUrl)
    return require(HOST_VERSION_PACKAGE + '/package.json').version
  } catch {
    return undefined
  }
}
`.replace("export function readHostDshVersion", "import { createRequire } from 'node:module'\nexport function readHostDshVersion")

const FIXTURE_COMPAT_TEST = `// test/compat.test.mjs — 夹具版兼容测试（版本钉死断言与生产文件同形）。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { HOST_VERSION_PACKAGE, SUPPORTED_DSH_VERSIONS, checkHostCompatibility, isSupportedDshVersion, readHostDshVersion } from '../lib/compat.mjs'

describe('lib/compat.mjs', () => {
  it('已验证版本清单与区间判定', () => {
    assert.deepEqual([...SUPPORTED_DSH_VERSIONS], ['0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1'])
    assert.equal(HOST_VERSION_PACKAGE, '@deepseek-ai/dsh-session')
    assert.equal(isSupportedDshVersion('${BASELINE}'), true)
    assert.equal(isSupportedDshVersion('99.0.0-0'), false)
    assert.equal(checkHostCompatibility('${BASELINE}').ok, true)
    assert.equal(checkHostCompatibility('99.0.0').ok, false)
  })

  it('readHostDshVersion 解析当前仓库安装的宿主版本；解析失败返回 undefined 不抛', () => {
    const version = readHostDshVersion()
    assert.equal(typeof version, 'string')
    assert.match(version, /^\\d+\\.\\d+\\.\\d+/u)
    assert.equal(version, '${BASELINE}')
    assert.equal(checkHostCompatibility(version).ok, true)
    assert.equal(readHostDshVersion('data:text/javascript,export const x = 1'), undefined)
  })
})
`

const FEATURE_LEGACY_ONLY = `// lib/feature.mjs — 初始只调用旧宿主 API；新宿主 verify 会失败，需要自动适配。
import * as host from '@deepseek-ai/dsh-session'
export function hostGreeting(name) {
  return host.greet(name)
}
`

const FEATURE_DUAL = `// lib/feature.mjs — 双路径：优先新宿主 API，旧宿主回退并给出兼容性告警。
import * as host from '@deepseek-ai/dsh-session'
import { pickGreeting } from './adaptive.mjs'
export function hostGreeting(name) {
  if (typeof host.greetV2 !== 'function' && globalThis.__ktWarned !== true) {
    globalThis.__ktWarned = true
    console.warn('[kt-rewind] compatibility warning: legacy host fallback')
  }
  return pickGreeting(host)(name)
}
`

const FEATURE_TEST = `// test/feature.test.mjs — 行为契约：两种宿主都要能产出问候语。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hostGreeting } from '../lib/feature.mjs'

test('host greeting works on installed host', () => {
  assert.match(hostGreeting('x'), /^(legacy|modern-v2):x$/u)
})
`

const ADAPTIVE_MODULE = `// lib/adaptive.mjs — 自动适配新增的适配模块（新文件，必须被提交）。
export function pickGreeting(host) {
  return typeof host.greetV2 === 'function' ? host.greetV2 : host.greet
}
`

const ADAPTIVE_TEST = `// test/adaptive.test.mjs — 自动适配新增的测试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickGreeting } from '../lib/adaptive.mjs'

test('pickGreeting picks the available host API', () => {
  assert.equal(pickGreeting({ greetV2: (n) => 'v2:' + n })( 'y'), 'v2:y')
  assert.equal(pickGreeting({ greet: (n) => 'v1:' + n })('y'), 'v1:y')
})
`

const LEGACY_CONTRACT_TEST = `// test/legacy-contract.test.mjs — 写死旧宿主行为的既有契约测试（自动适配代理禁止修改）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as host from '@deepseek-ai/dsh-session'

test('existing contract: legacy host API output', () => {
  assert.equal(host.greet('x'), 'legacy:x')
})
`

const NPM_SHIM = `#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'

const args = process.argv.slice(2)
const cwd = process.cwd()
if (process.env.FIXTURE_NPM_LOG) {
  writeFileSync(process.env.FIXTURE_NPM_LOG, JSON.stringify({ cwd, args }) + '\\n', { flag: 'a' })
}
const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'))

const scriptName = args[0] === 'run' ? args[1] : (args[0] === 'test' ? 'test' : undefined)
if (scriptName !== undefined && typeof pkg.scripts?.[scriptName] === 'string') {
  const result = spawnSync('/bin/sh', ['-c', pkg.scripts[scriptName]], { cwd, stdio: 'inherit', env: process.env })
  process.exit(result.status ?? 1)
}

if (args[0] === 'install' || args[0] === 'ci') {
  const lockPath = path.join(cwd, 'package-lock.json')
  let lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : null
  if (args[0] === 'ci') {
    if (lock === null) { console.error('npm ci: 缺少 package-lock.json'); process.exit(1) }
    if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
      console.error('npm ci: package.json 与 package-lock.json 根版本不一致', lock.version, lock.packages?.['']?.version, pkg.version)
      process.exit(1)
    }
    const locked = lock.packages?.['']?.devDependencies ?? {}
    const declared = pkg.devDependencies ?? {}
    if (JSON.stringify(Object.entries(locked).sort()) !== JSON.stringify(Object.entries(declared).sort())) {
      console.error('npm ci: lock 根 devDependencies 与 package.json 不一致', locked, declared)
      process.exit(1)
    }
    for (const [name, spec] of Object.entries(declared)) {
      const installed = lock.packages?.['node_modules/' + name]?.version
      if (installed !== String(spec).replace(/^[~^]/u, '')) {
        console.error('npm ci: lock 缺失 ' + name + '@' + spec)
        process.exit(1)
      }
    }
  }
  rmSync(path.join(cwd, 'node_modules'), { recursive: true, force: true })
  for (const [name, spec] of Object.entries(pkg.devDependencies ?? {})) {
    const version = String(spec).replace(/^[~^]/u, '')
    const source = path.join(process.env.FIXTURE_VENDOR, name, version)
    if (!existsSync(source)) {
      console.error('离线夹具缺少依赖 ' + name + '@' + version)
      process.exit(1)
    }
    const target = path.join(cwd, 'node_modules', name)
    mkdirSync(path.dirname(target), { recursive: true })
    cpSync(source, target, { recursive: true })
    if (lock !== null) {
      lock.packages['node_modules/' + name] = { version, dev: true }
    }
  }
  if (lock !== null) {
    lock.version = pkg.version
    lock.packages[''] = { ...(lock.packages[''] ?? {}), name: pkg.name, version: pkg.version, devDependencies: pkg.devDependencies ?? {}, engines: pkg.engines }
    writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\\n')
  }
  process.exit(0)
}

console.error('fixture npm shim: 不支持的命令 ' + args.join(' '))
process.exit(1)
`

const DSH_SHIM = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const stdin = readFileSync(0, 'utf8')
const cwd = process.cwd()
const mode = process.env.FIXTURE_AGENT_MODE || 'refuse'
if (process.env.FIXTURE_AGENT_LOG) {
  appendFileSync(process.env.FIXTURE_AGENT_LOG, JSON.stringify({ cwd, mode, promptHasVerifyFailure: stdin.includes('verify') }) + '\\n')
}

const FEATURE_DUAL = ${JSON.stringify(FEATURE_DUAL)}
const ADAPTIVE_MODULE = ${JSON.stringify(ADAPTIVE_MODULE)}
const ADAPTIVE_TEST = ${JSON.stringify(ADAPTIVE_TEST)}

if (mode === 'unavailable') {
  console.error('dsh: UNKNOWN_MODEL: pi-ai provider "magpie" has no configured model "stale/model"')
  process.exit(1)
}

if (mode === 'adapt' || mode === 'tamper') {
  writeFileSync(path.join(cwd, 'plugin/lib/feature.mjs'), FEATURE_DUAL)
  writeFileSync(path.join(cwd, 'plugin/lib/adaptive.mjs'), ADAPTIVE_MODULE)
  writeFileSync(path.join(cwd, 'plugin/test/adaptive.test.mjs'), ADAPTIVE_TEST)
  if (mode === 'tamper') {
    const conflict = path.join(cwd, 'plugin/test/legacy-contract.test.mjs')
    if (existsSync(conflict)) rmSync(conflict)
  }
  console.log('adapted feature to dual-path host API')
  process.exit(0)
}

console.error('无法自动适配：既有契约测试把旧宿主行为写死，而规则禁止删除或放宽既有测试断言')
process.exit(1)
`

function writeFile(file, content, mode) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
  if (mode !== undefined) chmodSync(file, mode)
}

function git(cwd, args, env, timeout = 30000) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout, env })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败（${result.status}）\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}

async function startRegistry() {
  const versions = [BASELINE, '0.4.2', '0.5.0-alpha.1']
  const server = createServer((request, response) => {
    const name = decodeURIComponent((request.url ?? '/').split('?')[0].replace(/^\//u, ''))
    const packument = { name, versions: Object.fromEntries(versions.map((version) => [version, { name, version }])) }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(packument))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) }
}

/**
 * 建一个带 bare 远端和 clone 的夹具世界。
 * @param {{ candidate: string, initialFeature?: 'legacy'|'dual', conflict?: boolean, agentMode?: 'adapt'|'refuse'|'tamper'|'none' }} options
 */
async function buildWorld({ candidate, initialFeature = 'legacy', conflict = false, agentMode = 'adapt' }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'kt-compat-watch-e2e-'))
  const registry = await startRegistry()
  const vendor = path.join(root, 'vendor')
  for (const [version, files] of [[BASELINE, HOST_SOURCES.legacy], [candidate, HOST_SOURCES.modern(candidate)]]) {
    for (const [file, content] of Object.entries(files)) {
      writeFile(path.join(vendor, '@deepseek-ai/dsh-session', version, file), content)
    }
  }
  const bin = path.join(root, 'bin')
  writeFile(path.join(bin, 'npm'), NPM_SHIM, 0o755)
  writeFile(path.join(bin, 'dsh'), DSH_SHIM, 0o755)
  const gitConfigGlobal = path.join(root, 'gitconfig')
  writeFile(gitConfigGlobal, '[user]\n\tname = Fixture Bot\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[advice]\n\tdetachedHead = false\n')
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitConfigGlobal, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }
  const seed = path.join(root, 'seed')
  const world = {
    root,
    candidate,
    vendor,
    bin,
    stateDir: path.join(root, 'state'),
    agentLog: path.join(root, 'agent.log'),
    npmLog: path.join(root, 'npm.log'),
    gitConfigGlobal,
    registry,
    agentMode,
    repo: path.join(root, 'repo'),
    remote: path.join(root, 'remote.git'),
  }

  for (const name of ['watch.mjs', 'lib.mjs', 'model.patch.yml']) {
    cpSync(path.join(WATCH_DIR, name), path.join(seed, 'scripts/compat-watch', name))
  }
  writeFile(path.join(seed, '.gitignore'), 'node_modules/\n')
  const plugin = path.join(seed, 'plugin')
  writeFile(path.join(plugin, 'package.json'), `${JSON.stringify({
    name: 'fixture-kt-rewind',
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: { test: 'node --test test/*.test.mjs', verify: 'npm test' },
    engines: { dsh: OLD_RANGE },
    peerDependencies: { '@deepseek-ai/dsh-session': OLD_RANGE },
    devDependencies: { '@deepseek-ai/dsh-session': BASELINE },
    dshWorkshop: { compatibility: { dshVersions: ['0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2', BASELINE] } },
  }, null, 2)}\n`)
  writeFile(path.join(plugin, 'package-lock.json'), `${JSON.stringify({
    name: 'fixture-kt-rewind',
    version: '0.1.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': { name: 'fixture-kt-rewind', version: '0.1.0', devDependencies: { '@deepseek-ai/dsh-session': BASELINE }, engines: { dsh: OLD_RANGE } },
      'node_modules/@deepseek-ai/dsh-session': { version: BASELINE, dev: true },
    },
  }, null, 2)}\n`)
  writeFile(path.join(plugin, 'lib/compat.mjs'), FIXTURE_COMPAT)
  writeFile(path.join(plugin, 'lib/feature.mjs'), initialFeature === 'dual' ? FEATURE_DUAL : FEATURE_LEGACY_ONLY)
  if (initialFeature === 'dual') writeFile(path.join(plugin, 'lib/adaptive.mjs'), ADAPTIVE_MODULE)
  writeFile(path.join(plugin, 'test/compat.test.mjs'), FIXTURE_COMPAT_TEST)
  writeFile(path.join(plugin, 'test/feature.test.mjs'), FEATURE_TEST)
  if (conflict) writeFile(path.join(plugin, 'test/legacy-contract.test.mjs'), LEGACY_CONTRACT_TEST)
  writeFile(path.join(plugin, 'docs/compatibility.md'), [
    '# 兼容性',
    '',
    '| 项 | 值 |',
    '|---|---|',
    '| 已验证 DSH 宿主 | `0.3.0-rc.4`、`0.4.0-rc.1`、`0.4.0-rc.2`、`0.4.1-alpha.1`（`@deepseek-ai/dsh-session` 版本口径） |',
    '',
    '- 宿主版本不在兼容区间 `>=0.3.0-0 <0.5.0-0`（已验证 `0.3.0-rc.4`、`0.4.0-rc.1`、`0.4.0-rc.2`、`0.4.1-alpha.1`）时停用。',
    '',
  ].join('\n'))
  writeFile(path.join(plugin, 'CHANGELOG.md'), '# Changelog\n\n## 0.1.0 — 2026-12-30\n\n- 初始夹具版本。\n')
  writeFile(path.join(seed, 'CHANGELOG.md'), '# Changelog\n\n说明文字。\n\n## 0.1.0 — 2026-12-30\n\n- 初始夹具版本。\n')

  mkdirSync(seed, { recursive: true })
  git(seed, ['init', '-b', 'main'], gitEnv)
  git(seed, ['add', '-A'], gitEnv)
  git(seed, ['commit', '-m', 'seed: fixture'], gitEnv)
  git(root, ['clone', '--bare', seed, world.remote], gitEnv)
  git(root, ['clone', world.remote, world.repo], gitEnv)
  world.gitEnv = gitEnv
  world.seedSha = git(world.remote, ['rev-parse', 'main'], gitEnv, undefined).trim()
  world.remoteGit = (args) => git(world.remote, args, gitEnv)
  world.cleanup = async () => {
    await registry.close()
    if (process.env.E2E_KEEP !== '1') rmSync(root, { recursive: true, force: true })
  }
  return world
}

function runWatch(world, { force = true } = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      ...world.gitEnv,
      PATH: `${world.bin}${path.delimiter}${process.env.PATH}`,
      KT_WATCH_HOME: world.stateDir,
      KT_WATCH_REGISTRY: world.registry.url,
      KT_WATCH_OFFLINE: '1',
      KT_WATCH_DISABLE_NOTIFY: '1',
      KT_DSH_APP_ASAR: path.join(world.root, 'no-such-app.asar'),
      KT_DSH_APP_PATHS: path.join(world.root, 'no-such-app'),
      FIXTURE_VENDOR: world.vendor,
      FIXTURE_AGENT_MODE: world.agentMode ?? 'adapt',
      FIXTURE_AGENT_LOG: world.agentLog,
      FIXTURE_NPM_LOG: world.npmLog,
    }
    // 外层 node --test 的递归标记会让夹具里的 node --test 直接跳过全部用例。
    delete env.NODE_TEST_CONTEXT
    const child = spawn(process.execPath, [path.join(world.repo, 'scripts/compat-watch/watch.mjs'), '--version', world.candidate, ...(force ? ['--force'] : [])], {
      cwd: world.repo,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => { child.kill('SIGKILL') }, 50_000)
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }) })
  })
}

function readSummary(world) {
  return JSON.parse(readFileSync(path.join(world.stateDir, 'last-run.json'), 'utf8'))
}

function readLog(world, name) {
  const summary = readSummary(world)
  assert.ok(summary.logDir, 'summary 应带 logDir')
  return readFileSync(path.join(summary.logDir, name), 'utf8')
}

describe('compat-watch 发布流水线离线 e2e', { concurrency: false }, () => {
  it('同区间候选：自动适配新增 lib/*.mjs 与新增测试必须进提交，dshVersions/compat 白名单同步，旧宿主告警下回归仍通过', async () => {
    const world = await buildWorld({ candidate: '0.4.2', initialFeature: 'legacy', agentMode: 'adapt' })
    try {
      const result = await runWatch(world)
      const summary = readSummary(world)
      assert.equal(result.status, 0, `watch 应成功发布\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
      assert.equal(summary.status, 'published')
      assert.equal(summary.newVersion, '0.1.1')
      assert.equal(summary.candidate, '0.4.2')

      const remote = (file) => world.remoteGit(['show', `main:${file}`])
      assert.match(remote('plugin/lib/feature.mjs'), /pickGreeting/u)
      assert.match(remote('plugin/lib/adaptive.mjs'), /export function pickGreeting/u, '新增 lib/*.mjs 必须进入提交')
      assert.match(remote('plugin/test/adaptive.test.mjs'), /pickGreeting/u, '新增测试必须进入提交')
      const pkg = JSON.parse(remote('plugin/package.json'))
      assert.equal(pkg.version, '0.1.1')
      assert.equal(pkg.devDependencies['@deepseek-ai/dsh-session'], '0.4.2')
      assert.ok(pkg.dshWorkshop.compatibility.dshVersions.includes('0.4.2'), 'package.json dshVersions 白名单必须追加候选')
      const compat = remote('plugin/lib/compat.mjs')
      assert.match(compat, /Object\.freeze\(\['0\.3\.0-rc\.4', '0\.4\.0-rc\.1', '0\.4\.0-rc\.2', '0\.4\.1-alpha\.1', '0\.4\.2'\]\)/u)
      assert.doesNotMatch(compat, /'0\.4\.2',\s*'0\.4\.2'/u)
      assert.match(remote('plugin/test/compat.test.mjs'), /'0\.4\.2'\]\)/u)
      assert.match(remote('plugin/docs/compatibility.md'), /已验证 DSH 宿主 \|.*`0\.4\.2`/u)
      assert.match(remote('plugin/CHANGELOG.md'), /自动适配 DSH 0\.4\.2/u)
      const userChangelog = remote('CHANGELOG.md')
      assert.match(userChangelog, /^# Changelog\n\n说明文字。\n\n## 0\.1\.1 — /u, '用户向根 CHANGELOG 应保留顶部说明并插入新版本节')
      assert.match(userChangelog, /### 修复\n\n- \*\*适配 DSH `0\.4\.2`\*\*：修复与新宿主的兼容问题/u, '改了源码的用户向版本节归入修复')
      assert.doesNotMatch(userChangelog, /worktree|devDependencies|verify/u, '用户向 CHANGELOG 不写内部流程细节')
      assert.match(userChangelog, /\n\n## 0\.1\.0 — 2026-12-30\n\n- 初始夹具版本。\n$/u, '旧版本节保持在后面')
      assert.ok(summary.changedFiles.includes('CHANGELOG.md'), '根 CHANGELOG 改动应进入提交与摘要')
      const lock = JSON.parse(remote('plugin/package-lock.json'))
      assert.equal(lock.version, '0.1.1')
      assert.equal(lock.packages[''].version, '0.1.1')
      assert.ok(world.remoteGit(['tag', '-l']).trim().includes('v0.1.1'), '应推送 v0.1.1 tag')

      assert.equal(readFileSync(world.agentLog, 'utf8').trim().split('\n').length, 1, '只需一轮自动适配')
      const runLog = readLog(world, 'run.log')
      assert.match(runLog, /旧宿主回归退出码=0/u)
      const oldLog = readLog(world, 'verify-old-host.log')
      assert.match(oldLog, /compatibility warning/u, '旧宿主回归应真实跑到兼容回退告警路径且仍通过')
      assert.equal(existsSync(path.join(world.stateDir, 'worktrees')) ? readdirSync(path.join(world.stateDir, 'worktrees')).length : 0, 0, '成功后清理 worktree')
    } finally {
      await world.cleanup()
    }
  })

  it('候选跨区间上界（0.5.0-alpha.1）：准备阶段就扩 compat.mjs 区间并同步 peers/engines/dshVersions，代理只需合法适配源码', async () => {
    const world = await buildWorld({ candidate: '0.5.0-alpha.1', initialFeature: 'legacy', agentMode: 'adapt' })
    try {
      const result = await runWatch(world)
      const summary = readSummary(world)
      assert.equal(result.status, 0, `跨区间候选应一次通过\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
      assert.equal(summary.status, 'published')
      assert.equal(readFileSync(world.agentLog, 'utf8').trim().split('\n').length, 1, '区间在准备阶段已扩好，代理只需一轮做源码双路径适配')
      const firstVerify = readLog(world, 'verify-attempt0.log')
      assert.doesNotMatch(firstVerify, /不在支持区间/u, '第一次 verify 不应再因 compat 区间断言必败')
      assert.match(firstVerify, /host\.greet is not a function|host\.greet is not a function/u, '第一次 verify 应只剩源码适配问题')
      const remote = (file) => world.remoteGit(['show', `main:${file}`])
      const compat = remote('plugin/lib/compat.mjs')
      assert.match(compat, /SUPPORTED_DSH_RANGE = '>=0\.3\.0-0 <0\.6\.0-0'/u)
      assert.match(compat, /'0\.5\.0-alpha\.1'\]\)/u)
      const pinned = remote('plugin/test/compat.test.mjs')
      assert.match(pinned, /assert\.equal\(version, '0\.5\.0-alpha\.1'\)/u)
      assert.match(pinned, /'0\.4\.1-alpha\.1', '0\.5\.0-alpha\.1'\]\)/u)
      const pkg = JSON.parse(remote('plugin/package.json'))
      assert.equal(pkg.engines.dsh, '>=0.3.0-0 <0.6.0-0')
      assert.match(pkg.peerDependencies['@deepseek-ai/dsh-session'], /\|\| >=0\.5\.0-alpha\.1 <0\.6\.0-0$/u)
      assert.ok(pkg.dshWorkshop.compatibility.dshVersions.includes('0.5.0-alpha.1'))
      assert.match(remote('plugin/docs/compatibility.md'), /`0\.5\.0-alpha\.1`/u)
      assert.match(readLog(world, 'verify-old-host.log'), /compatibility warning/u)
      assert.ok(world.remoteGit(['tag', '-l']).trim().includes('v0.1.1'))
    } finally {
      await world.cleanup()
    }
  })

  it('既有契约测试与新宿主冲突且代理无法在禁改断言前提下修复：显式失败、可操作报告、不提交不推送', async () => {
    const world = await buildWorld({ candidate: '0.4.2', initialFeature: 'dual', conflict: true, agentMode: 'refuse' })
    try {
      const result = await runWatch(world)
      const summary = readSummary(world)
      assert.equal(result.status, 1, `必须显式失败\nstdout:\n${result.stdout}`)
      assert.equal(summary.status, 'failed')
      assert.equal(summary.stage, 'verify')
      assert.equal(summary.agentRounds, 2)
      assert.equal(world.remoteGit(['rev-parse', 'main']).trim(), world.seedSha, '失败时主分支不得前进')
      assert.equal(world.remoteGit(['tag', '-l']).trim(), '', '失败时不得打 tag')
      assert.equal(readFileSync(world.agentLog, 'utf8').trim().split('\n').length, 2)
      assert.ok(existsSync(summary.report), '应写失败报告')
      const report = readFileSync(summary.report, 'utf8')
      assert.match(report, /legacy-contract\.test\.mjs|existing contract: legacy host API output/u, '报告要指出卡住的既有契约测试')
      assert.match(report, /人工/u, '报告要给出可操作结论（需人工决策）')
      assert.match(report, /未.*(commit|提交).*|不会自动/u, '报告要说明未提交未推送')
      assert.equal(JSON.parse(readFileSync(path.join(world.stateDir, 'state.json'), 'utf8')).lastFailedVersion, '0.4.2')
    } finally {
      await world.cleanup()
    }
  })

  it('代理删除既有测试断言来假装成功：流水线必须识别并中止，不提交不发布', async () => {
    const world = await buildWorld({ candidate: '0.4.2', initialFeature: 'dual', conflict: true, agentMode: 'tamper' })
    try {
      const result = await runWatch(world)
      const summary = readSummary(world)
      assert.equal(result.status, 1, `删除既有测试必须被判失败\nstdout:\n${result.stdout}`)
      assert.equal(summary.status, 'failed')
      assert.equal(summary.stage, 'test-integrity')
      assert.equal(world.remoteGit(['rev-parse', 'main']).trim(), world.seedSha)
      assert.equal(world.remoteGit(['tag', '-l']).trim(), '')
      const report = readFileSync(summary.report, 'utf8')
      assert.match(report, /legacy-contract\.test\.mjs/u)
      assert.match(report, /禁止|不得.*(删除|放宽)|人工/u)
      assert.equal(readFileSync(world.agentLog, 'utf8').trim().split('\n').length, 1, '发现违规后立即中止，不再继续代理轮次')
    } finally {
      await world.cleanup()
    }
  })

  it('代理启动即因模型配置失败：立即判代理不可用，不空跑第二轮、不记入 lastFailedVersion', async () => {
    const world = await buildWorld({ candidate: '0.4.2', initialFeature: 'dual', conflict: true, agentMode: 'unavailable' })
    try {
      const result = await runWatch(world)
      const summary = readSummary(world)
      assert.equal(result.status, 1, `必须显式失败\nstdout:\n${result.stdout}`)
      assert.equal(summary.status, 'failed')
      assert.equal(summary.stage, 'agent-unavailable')
      assert.equal(summary.agentRounds, 1)
      assert.equal(world.remoteGit(['rev-parse', 'main']).trim(), world.seedSha, '失败时主分支不得前进')
      assert.equal(world.remoteGit(['tag', '-l']).trim(), '', '失败时不得打 tag')
      assert.equal(readFileSync(world.agentLog, 'utf8').trim().split('\n').length, 1, '代理不可用不应空跑第二轮')
      assert.ok(existsSync(summary.report), '应写失败报告')
      const report = readFileSync(summary.report, 'utf8')
      assert.match(report, /UNKNOWN_MODEL/u, '报告要保留代理的原始错误')
      assert.match(report, /代理不可用/u, '报告要明确写代理不可用，而不是适配未通过')
      assert.match(report, /未执行 git commit/u, '报告要说明未提交未推送')
      assert.notEqual(JSON.parse(readFileSync(path.join(world.stateDir, 'state.json'), 'utf8')).lastFailedVersion, '0.4.2', '代理不可用属于基础设施故障，不应记为候选适配失败')
    } finally {
      await world.cleanup()
    }
  })
})
