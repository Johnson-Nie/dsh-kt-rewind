// test/release-notes.test.mjs — 发版说明提取脚本的自检（issue #18）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildFallbackNotes,
  extractVersionSection,
  normalizeVersion,
  resolveReleaseNotes,
} from '../scripts/release-notes.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIR = path.join(HERE, 'fixtures', 'release-notes')
const FIXTURE_CHANGELOG = path.join(FIXTURE_DIR, 'CHANGELOG.md')
const FIXTURE_COMMITS = path.join(FIXTURE_DIR, 'commits.txt')
const SCRIPT = path.join(HERE, '..', 'scripts', 'release-notes.mjs')
const fixtureText = readFileSync(FIXTURE_CHANGELOG, 'utf8')

describe('scripts/release-notes.mjs', () => {
  it('版本节命中：只返回对应版本正文，不波及其他版本与未发布节', () => {
    assert.equal(normalizeVersion(' v0.4.9 '), '0.4.9')
    const linked = extractVersionSection(fixtureText, '0.5.0')
    assert.ok(linked !== null)
    assert.match(linked, /链接式标题下的一条版本说明/u)
    assert.match(linked, /链接式标题下的第二条版本说明/u)
    assert.doesNotMatch(linked, /^## /mu)

    const plain = extractVersionSection(fixtureText, '0.4.10')
    assert.match(plain, /0\.4\.10 的版本说明/u)
    assert.doesNotMatch(plain, /0\.4\.1 的版本说明/u)

    const prefixed = extractVersionSection(fixtureText, 'v0.4.9')
    assert.match(prefixed, /带 v 前缀标题的版本说明/u)
    assert.doesNotMatch(prefixed, /仅属于 0\.4\.1/u)

    const standard = extractVersionSection(fixtureText, '0.4.1')
    assert.match(standard, /仅属于 0\.4\.1 的版本说明/u)
    assert.doesNotMatch(standard, /0\.4\.10/u)
    assert.equal(extractVersionSection(fixtureText, '9.9.9'), null)
    assert.equal(extractVersionSection(fixtureText, '0.4.0'), null, '空版本节视为缺失')
    assert.equal(extractVersionSection(fixtureText, '0.5'), null)
  })

  it('版本节命中时 resolve 返回 CHANGELOG 来源且无告警', () => {
    const result = resolveReleaseNotes({
      changelogText: fixtureText,
      version: '0.4.9',
      tag: 'v0.4.9',
      commits: ['feat: 不应被使用'],
    })
    assert.equal(result.source, 'changelog')
    assert.equal(result.warning, null)
    assert.match(result.notes, /带 v 前缀标题的版本说明/u)
    assert.doesNotMatch(result.notes, /不应被使用/u)
  })

  it('版本节缺失时回退 tag 提交列表：notes 非空且带告警', () => {
    const commits = ['feat: 新增导出命令', 'fix: 修复重复条目']
    const result = resolveReleaseNotes({ changelogText: fixtureText, version: '1.2.3', tag: 'v1.2.3', commits })
    assert.equal(result.source, 'fallback')
    assert.ok(result.notes.trim().length > 0)
    assert.match(result.notes, /^## v1\.2\.3$/mu)
    assert.match(result.notes, /CHANGELOG\.md 中没有本版本的版本节/u)
    assert.match(result.notes, /- feat: 新增导出命令/u)
    assert.match(result.notes, /- fix: 修复重复条目/u)
    assert.ok(result.warning !== null)
    assert.match(result.warning, /1\.2\.3/u)
    assert.match(result.warning, /回退/u)
    assert.match(result.warning, /不阻断发布/u)
  })

  it('版本节缺失且没有提交列表时仍保证 notes 非空并告警', () => {
    for (const input of [
      { commits: [] },
      { commits: [], commitsError: 'fatal: no such tag' },
    ]) {
      const result = resolveReleaseNotes({ changelogText: fixtureText, version: '1.2.3', tag: 'v1.2.3', ...input })
      assert.equal(result.source, 'fallback')
      assert.ok(result.notes.trim().length > 0)
      assert.match(result.notes, /^## v1\.2\.3$/mu)
      assert.ok(result.warning !== null)
      assert.match(result.warning, /1\.2\.3/u)
    }
    const direct = buildFallbackNotes({ tag: 'v2.0.0', version: '2.0.0', commits: [] })
    assert.ok(direct.trim().length > 0)
    assert.match(direct, /- v2\.0\.0 发布/u)
  })

  it('CLI 命中版本节：标准输出为版本正文、退出码 0', () => {
    const run = spawnSync(process.execPath, [
      SCRIPT,
      '--changelog', FIXTURE_CHANGELOG,
      '--version', '0.4.9',
      '--tag', 'v0.4.9',
      '--dry-run',
    ], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /带 v 前缀标题的版本说明/u)
    assert.doesNotMatch(run.stdout, /^警告：/mu)
    assert.match(run.stderr, /来源=changelog/u)
  })

  it('CLI 缺失版本节：用提交清单回退输出非空 notes 与告警、退出码 0', () => {
    const run = spawnSync(process.execPath, [
      SCRIPT,
      '--changelog', FIXTURE_CHANGELOG,
      '--version', '1.2.3',
      '--tag', 'v1.2.3',
      '--commits-file', FIXTURE_COMMITS,
      '--dry-run',
    ], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /^## v1\.2\.3$/mu)
    assert.match(run.stdout, /- feat: 新增导出命令/u)
    assert.match(run.stdout, /- fix: 修复重复条目/u)
    assert.match(run.stderr, /警告：CHANGELOG\.md 中未找到版本 1\.2\.3/u)
    assert.match(run.stderr, /来源=fallback/u)
  })

  it('CLI 写文件模式：notes 写入且告警以 GitHub Actions 指令输出', () => {
    const scratch = mkdtempSync(path.join(tmpdir(), 'kt-release-notes-'))
    const out = path.join(scratch, 'notes.md')
    try {
      const run = spawnSync(process.execPath, [
        SCRIPT,
        '--changelog', FIXTURE_CHANGELOG,
        '--version', '1.2.3',
        '--tag', 'v1.2.3',
        '--commits-file', FIXTURE_COMMITS,
        '--out', out,
      ], { encoding: 'utf8' })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /::warning::CHANGELOG\.md 中未找到版本 1\.2\.3/u)
      assert.match(run.stdout, /已写入/u)
      const written = readFileSync(out, 'utf8')
      assert.match(written, /- feat: 新增导出命令/u)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
