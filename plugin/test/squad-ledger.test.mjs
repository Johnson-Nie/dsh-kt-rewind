// test/squad-ledger.test.mjs — 小队共享验证台账（指纹/记录/复用查询）与状态目录/CLI 安装/清理。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { computeFingerprint, recordEntry, checkReuse, readLedger, main } from '../lib/squad-ledger.mjs'
import { ensureSquadStateDir, pruneSquadStateDirs, squadLedgerCliPath, squadLedgerPath, squadStateDir } from '../lib/squad-state.mjs'

function tmpDir(prefix = 'squad-ledger-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function makeGitRepo() {
  const dir = tmpDir('squad-git-')
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 't@example.com'])
  git(dir, ['config', 'user.name', 't'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  git(dir, ['add', 'a.txt'])
  git(dir, ['commit', '-qm', 'init'])
  return dir
}

describe('squad-ledger 指纹与复用', () => {
  it('git 工作树指纹随已跟踪改动与未跟踪文件变化，同 scope 同指纹同命令的绿记录可复用', () => {
    const repo = makeGitRepo()
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const fp0 = computeFingerprint(repo)
    assert.equal(fp0.git, true)
    const entry = recordEntry({ ledger, cwd: repo, task: 'T1', command: 'npm test', exitCode: 0, scope: ['a.txt'], actor: 'agent-1' })
    assert.equal(entry.task, 'T1')
    assert.equal(readLedger(ledger).length, 1)

    const hit = checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt'] })
    assert.equal(hit.reusable, true)
    assert.equal(hit.entry.id, entry.id)
    // 无 scope 的当前检查（全仓）不复用窄 scope 记录
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test' }).reusable, false, '无 scope 当前检查不得复用窄 scope 记录')
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm run lint', scope: ['a.txt'] }).reusable, false)

    // 已跟踪文件改动 -> 同 scope 指纹失效
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
    assert.notEqual(computeFingerprint(repo).fingerprint, fp0.fingerprint)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt'] }).reusable, false)

    // 回到同一内容 -> 指纹恢复，旧绿记录仍可复用
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt'] }).reusable, true)

    // 未跟踪文件也改变全仓指纹
    fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n')
    assert.notEqual(computeFingerprint(repo).fingerprint, fp0.fingerprint)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt'] }).reusable, true, '同 scope 检查：scope=[a.txt] 的记录不受 scope 外未跟踪文件影响')
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test' }).reusable, false, '无 scope 检查不复用窄记录（且全仓指纹已变）')
  })

  it('非 git 目录退回文件内容哈希并支持 scope 过滤', () => {
    const dir = tmpDir()
    fs.mkdirSync(path.join(dir, 'src'))
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '1')
    fs.writeFileSync(path.join(dir, 'readme.md'), 'r')
    const fp1 = computeFingerprint(dir)
    assert.equal(fp1.git, false)
    fs.writeFileSync(path.join(dir, 'readme.md'), 'r2')
    const fp2 = computeFingerprint(dir)
    assert.notEqual(fp2.fingerprint, fp1.fingerprint)
    const scoped1 = computeFingerprint(dir, { scope: ['src'] })
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '2')
    assert.notEqual(computeFingerprint(dir, { scope: ['src'] }).fingerprint, scoped1.fingerprint)
  })

  it('CLI 入口支持 fingerprint / record / check / list', async () => {
    const repo = makeGitRepo()
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const out = []
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = (chunk) => { out.push(String(chunk)); return true }
    try {
      assert.equal(await main(['record', '--task', 'T9', '--cmd', 'npm test', '--exit', '0', '--cwd', repo, '--ledger', ledger, '--actor', 'agent-2']), 0)
      assert.equal(await main(['check', '--cmd', 'npm test', '--cwd', repo, '--ledger', ledger]), 0)
      assert.equal(await main(['list', '--task', 'T9', '--ledger', ledger]), 0)
      assert.equal(await main(['fingerprint', '--cwd', repo]), 0)
    } finally {
      process.stdout.write = origWrite
    }
    const text = out.join('')
    assert.ok(text.includes('"task": "T9"'))
    assert.ok(text.includes('"reusable": true'))
    assert.ok(text.includes('"git": true'))
  })
})

describe('squad-state 目录/CLI/保留策略', () => {
  it('ensureSquadStateDir 建目录并安装可执行的 kt-squad 包装脚本', () => {
    const dataDir = tmpDir('squad-data-')
    const dir = ensureSquadStateDir(dataDir, 'root/abc')
    assert.equal(dir, squadStateDir(dataDir, 'root_abc'))
    assert.equal(fs.existsSync(dir), true)
    const cli = squadLedgerCliPath(dataDir)
    assert.equal(fs.existsSync(cli), true)
    const repo = makeGitRepo()
    const ledger = squadLedgerPath(dataDir, 'root/abc')
    const res = execFileSync(process.execPath, [cli, 'record', '--task', 'T1', '--cmd', 'echo ok', '--exit', '0', '--cwd', repo, '--ledger', ledger], { encoding: 'utf8' })
    assert.ok(res.includes('"exitCode": 0'))
    const check = execFileSync(process.execPath, [cli, 'check', '--cmd', 'echo ok', '--cwd', repo, '--ledger', ledger], { encoding: 'utf8' })
    assert.ok(check.includes('"reusable": true'))
  })

  it('pruneSquadStateDirs 只保留最近 keep 个且不超过 maxAgeMs', () => {
    const dataDir = tmpDir('squad-prune-')
    const root = path.join(dataDir, 'squad')
    fs.mkdirSync(root, { recursive: true })
    const now = Date.now()
    const names = ['d1', 'd2', 'd3', 'd4', 'd5']
    names.forEach((n, i) => {
      const full = path.join(root, n)
      fs.mkdirSync(full)
      const age = (names.length - i) * 1000
      fs.utimesSync(full, new Date(now - age), new Date(now - age))
    })
    const oldDir = path.join(root, 'very-old')
    fs.mkdirSync(oldDir)
    fs.utimesSync(oldDir, new Date(now - 40 * 24 * 3600 * 1000), new Date(now - 40 * 24 * 3600 * 1000))
    const removed = pruneSquadStateDirs(dataDir, { keep: 3, maxAgeMs: 14 * 24 * 3600 * 1000, now })
    assert.deepEqual(removed.sort(), ['d1', 'd2', 'very-old'])
    assert.equal(fs.existsSync(path.join(root, 'd5')), true)
    assert.equal(fs.existsSync(path.join(root, 'd3')), true)
    assert.equal(fs.existsSync(path.join(root, 'd2')), false)
  })
})

describe('squad-ledger 非 git scope 复用端到端', () => {
  it('record --scope 后 check 必须带一致 scope（canonical 相等）：同 scope 下 scope 外改动不影响复用，scope 内改动失效，无 scope check 不复用窄记录', async () => {
    const { recordEntry, checkReuse } = await import('../lib/squad-ledger.mjs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-nongit-'))
    fs.mkdirSync(path.join(dir, 'src'))
    fs.mkdirSync(path.join(dir, 'src-old'))
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '1')
    fs.writeFileSync(path.join(dir, 'src-old', 'b.js'), '1')
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    recordEntry({ ledger, cwd: dir, task: 'T1', command: 'npm test', exitCode: 0, scope: ['src'] })
    fs.writeFileSync(path.join(dir, 'src-old', 'b.js'), '2')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test' }).reusable, false, '无 scope 当前检查（全仓）不复用窄 scope 记录')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: ['src'] }).reusable, true, '同 scope 检查：scope=src 不应被 src-old 改动影响')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: 'src/,src' }).reusable, true, '等价写法（尾斜杠/重复）归一后同 scope 可复用')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: ['src', 'src-old'] }).reusable, false, '不同 scope（更宽）不复用窄记录')
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '2')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: ['src'] }).reusable, false, 'scope 内文件改动使指纹失效')
  })
})

describe('squad-ledger 逗号写法 scope', () => {
  it('record --scope a,b 后同 scope（含等价写法）可复用，改 a 内文件后同 scope 必须失效且无 scope 也不复用', async () => {
    const { checkReuse, main } = await import('../lib/squad-ledger.mjs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-comma-'))
    fs.mkdirSync(path.join(dir, 'a')); fs.mkdirSync(path.join(dir, 'b'))
    fs.writeFileSync(path.join(dir, 'a', 'x.txt'), '1'); fs.writeFileSync(path.join(dir, 'b', 'y.txt'), '1')
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const orig = process.stdout.write.bind(process.stdout)
    process.stdout.write = () => true
    try { await main(['record', '--task', 'T', '--cmd', 'npm test', '--exit', '0', '--cwd', dir, '--scope', 'a,b', '--ledger', ledger]) } finally { process.stdout.write = orig }
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: 'a,b' }).reusable, true)
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: ['b', 'a'] }).reusable, true, '顺序不同的同 scope 归一后相同可复用')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test' }).reusable, false, '无 scope 检查不复用窄记录')
    fs.writeFileSync(path.join(dir, 'a', 'x.txt'), '2')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: 'a,b' }).reusable, false, '同 scope 下 a 内改动使记录失效')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test' }).reusable, false)
  })
})

describe('squad-ledger scope 覆盖范围规则（验证覆盖范围不得小于原记录）', () => {
  it('git：窄 scope 记录只在同 canonical scope 的当前检查下复用；无 scope/不同 scope 当前检查必须真跑', () => {
    const repo = makeGitRepo()
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b1\n')
    git(repo, ['add', 'b.txt'])
    git(repo, ['commit', '-qm', 'add b'])
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const narrow = recordEntry({ ledger, cwd: repo, task: 'T-narrow', command: 'npm test', exitCode: 0, scope: ['a.txt'], actor: 'alice' })
    assert.deepEqual(narrow.scope, ['a.txt'])

    // 同 scope 未见改动：可复用（尾斜杠/重复/前后空白归一后仍是同一 scope）
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt'] }).reusable, true)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: './a.txt/, a.txt' }).reusable, true)

    // 当前无 scope 的全仓检查：即使工作区未变，也不复用窄 scope 记录
    const noScope = checkReuse({ ledger, cwd: repo, command: 'npm test' })
    assert.equal(noScope.reusable, false, '当前 check 无 scope 不复用窄 scope 记录')
    assert.equal(noScope.entry, null)

    // 不同 scope（更窄/更宽/并列）都不复用窄记录
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['b.txt'] }).reusable, false)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt', 'b.txt'] }).reusable, false, '当前 scope 更宽也不能复用窄记录（要求 canonical 相等）')
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt', 'a.txt/sub'] }).reusable, false)

    // scope 外文件被改坏：全仓指纹变了；无 scope 检查必须真跑；同 scope 检查按窄范围指纹仍可复用
    const beforeFull = computeFingerprint(repo).fingerprint
    fs.writeFileSync(path.join(repo, 'b.txt'), 'BROKEN\n')
    const afterFull = computeFingerprint(repo).fingerprint
    assert.notEqual(afterFull, beforeFull)
    assert.notEqual(afterFull, narrow.fingerprint, '全仓指纹与窄 scope 指纹口径不同')
    const noScopeAfter = checkReuse({ ledger, cwd: repo, command: 'npm test' })
    assert.equal(noScopeAfter.reusable, false, 'scope 外改动后无 scope 检查必须真跑，不得引用窄绿记录')
    assert.equal(noScopeAfter.currentFingerprint, afterFull)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt'] }).reusable, true, '窄 scope 内未变，同 scope 检查仍可复用窄记录')

    // a.txt 内改动 -> 同 scope 也失效
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a2\n')
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test', scope: ['a.txt'] }).reusable, false, 'scope 内改动使窄记录失效')
  })

  it('git：全仓记录（不带 scope）可被无 scope 或带 scope 的当前检查复用，但全仓有任何改动都不命中', () => {
    const repo = makeGitRepo()
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b1\n')
    git(repo, ['add', 'b.txt'])
    git(repo, ['commit', '-qm', 'add b'])
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const full = recordEntry({ ledger, cwd: repo, task: 'T-full', command: 'npm run test:all', exitCode: 0, actor: 'alice' })
    assert.deepEqual(full.scope, [])

    // 全仓记录可被无 scope 检查复用
    const fullHit = checkReuse({ ledger, cwd: repo, command: 'npm run test:all' })
    assert.equal(fullHit.reusable, true)
    assert.equal(fullHit.entry.id, full.id)
    // 全仓记录覆盖更广：窄 scope 的当前检查也可直接引用
    const narrowCheck = checkReuse({ ledger, cwd: repo, command: 'npm run test:all', scope: ['a.txt'] })
    assert.equal(narrowCheck.reusable, true, '全仓绿记录可被带 scope 的当前检查复用')
    assert.equal(narrowCheck.entry.id, full.id)

    // 全仓任一文件（含窄检查范围外）改动：全仓记录不再匹配，任何检查都必须真跑
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b2\n')
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm run test:all' }).reusable, false)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm run test:all', scope: ['a.txt'] }).reusable, false, '全仓记录要求全仓指纹未变')
  })

  it('非 git 目录同样适用覆盖规则：窄记录只认同 scope；无 scope 检查不复用窄记录；全仓记录可被窄检查复用', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-nongit-scope-'))
    fs.mkdirSync(path.join(dir, 'src'))
    fs.mkdirSync(path.join(dir, 'other'))
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '1')
    fs.writeFileSync(path.join(dir, 'other', 'b.js'), '1')
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const narrow = recordEntry({ ledger, cwd: dir, task: 'T1', command: 'npm test', exitCode: 0, scope: ['src'] })
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test' }).reusable, false, '无 scope 检查不复用窄 scope 记录')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: 'src/,src' }).reusable, true)
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: ['src', 'other'] }).reusable, false)
    // scope 外被改坏：全仓检查不复用，同 scope 检查仍可复用
    fs.writeFileSync(path.join(dir, 'other', 'b.js'), 'BROKEN')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test' }).reusable, false, 'scope 外改动后无 scope 检查必须真跑')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test', scope: ['src'] }).reusable, true)
    // 全仓记录可被窄检查复用；全仓改动后不命中
    const full = recordEntry({ ledger, cwd: dir, task: 'T2', command: 'npm run test:all', exitCode: 0 })
    assert.deepEqual(full.scope, [])
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm run test:all', scope: ['src'] }).reusable, true, '全仓记录可被带 scope 的当前检查复用')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm run test:all' }).reusable, true)
    fs.writeFileSync(path.join(dir, 'other', 'b.js'), 'changed-again')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm run test:all', scope: ['src'] }).reusable, false, '全仓记录在全仓改动后不复用')
    assert.equal(narrow.id.length > 0, true)
  })
})
