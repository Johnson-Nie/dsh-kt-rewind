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
  it('git 工作树指纹随已跟踪改动与未跟踪文件变化，同指纹同命令的绿记录可复用', () => {
    const repo = makeGitRepo()
    const ledger = path.join(tmpDir(), 'ledger.jsonl')
    const fp0 = computeFingerprint(repo)
    assert.equal(fp0.git, true)
    const entry = recordEntry({ ledger, cwd: repo, task: 'T1', command: 'npm test', exitCode: 0, scope: ['a.txt'], actor: 'agent-1' })
    assert.equal(entry.task, 'T1')
    assert.equal(readLedger(ledger).length, 1)

    const hit = checkReuse({ ledger, cwd: repo, command: 'npm test' })
    assert.equal(hit.reusable, true)
    assert.equal(hit.entry.id, entry.id)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm run lint' }).reusable, false)

    // 已跟踪文件改动 -> 指纹失效
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n')
    assert.notEqual(computeFingerprint(repo).fingerprint, fp0.fingerprint)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test' }).reusable, false)

    // 回到同一内容 -> 指纹恢复，旧绿记录仍可复用
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test' }).reusable, true)

    // 未跟踪文件也改变指纹
    fs.writeFileSync(path.join(repo, 'new.txt'), 'x\n')
    assert.notEqual(computeFingerprint(repo).fingerprint, fp0.fingerprint)
    assert.equal(checkReuse({ ledger, cwd: repo, command: 'npm test' }).reusable, true, 'scope=[a.txt] 的记录不受 scope 外未跟踪文件影响')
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
  it('record --scope 后 check 自动按记录 scope 重算：scope 外改动不影响复用，scope 内改动失效，scope 前缀不越界匹配', async () => {
    const { recordEntry, checkReuse } = await import('../lib/squad-ledger.mjs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-nongit-'))
    fs.mkdirSync(path.join(dir, 'src'))
    fs.mkdirSync(path.join(dir, 'src-old'))
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '1')
    fs.writeFileSync(path.join(dir, 'src-old', 'b.js'), '1')
    const ledger = path.join(dir, 'ledger.jsonl')
    recordEntry({ ledger, cwd: dir, task: 'T1', command: 'npm test', exitCode: 0, scope: ['src'] })
    fs.writeFileSync(path.join(dir, 'src-old', 'b.js'), '2')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test' }).reusable, true, 'scope=src 不应被 src-old 改动影响')
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '2')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test' }).reusable, false, 'scope 内文件改动使指纹失效')
  })
})

describe('squad-ledger 逗号写法 scope', () => {
  it('record --scope a,b 后改 a 内文件 check 必须失效', async () => {
    const { recordEntry, checkReuse, main } = await import('../lib/squad-ledger.mjs')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'squad-comma-'))
    fs.mkdirSync(path.join(dir, 'a')); fs.mkdirSync(path.join(dir, 'b'))
    fs.writeFileSync(path.join(dir, 'a', 'x.txt'), '1'); fs.writeFileSync(path.join(dir, 'b', 'y.txt'), '1')
    const ledger = path.join(dir, 'ledger.jsonl')
    const orig = process.stdout.write.bind(process.stdout)
    process.stdout.write = () => true
    try { await main(['record', '--task', 'T', '--cmd', 'npm test', '--exit', '0', '--cwd', dir, '--scope', 'a,b', '--ledger', ledger]) } finally { process.stdout.write = orig }
    fs.writeFileSync(path.join(dir, 'a', 'x.txt'), '2')
    assert.equal(checkReuse({ ledger, cwd: dir, command: 'npm test' }).reusable, false)
  })
})
