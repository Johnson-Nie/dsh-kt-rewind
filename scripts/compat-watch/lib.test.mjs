// scripts/compat-watch/lib.test.mjs — 自动适配监视器的纯函数单测。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendVerifiedVersionToCompatTest,
  bumpPatch,
  buildChangelogEntry,
  buildUserChangelogEntry,
  classifyAgentFailure,
  compareVersions,
  parseFeedVersion,
  preparePackageJson,
  resolveCordisVersion,
  satisfiesRange,
  selectCandidateVersion,
  syncLockVersion,
  updateCompatModule,
  updateCompatibilityDoc,
  updateCompatTestPin,
  upsertUserChangelog,
  upsertChangelog,
  widenRangeForCandidate,
} from './lib.mjs'

const RANGE = '>=0.3.0-0 <0.5.0-0'
const BASE = '0.4.1-alpha.1'

describe('版本选择与区间', () => {
  it('从 npm 版本列表中选高于基线的最高版本，忽略无效与旧版本', () => {
    const versions = ['0.0.0-stage.1', '0.3.0-rc.4', '0.4.1-alpha.1', '0.4.1', '0.4.2-alpha.1', '0.4.2-alpha.2', 'not-a-version', '0.4.2-alpha.2+build.5']
    assert.equal(selectCandidateVersion(BASE, versions), '0.4.2-alpha.2')
    assert.equal(selectCandidateVersion(BASE, versions.filter((v) => v !== '0.4.2-alpha.2' && v !== '0.4.2-alpha.2+build.5')), '0.4.2-alpha.1')
    assert.equal(selectCandidateVersion(BASE, ['0.4.1-alpha.1', '0.4.0-rc.2']), null)
    assert.throws(() => selectCandidateVersion('bad', []), /基线版本无效/u)
  })

  it('semver 比较与区间判断', () => {
    assert.ok(compareVersions('0.4.1-alpha.2', '0.4.1-alpha.1') > 0)
    assert.ok(compareVersions('0.4.1', '0.4.1-alpha.9') > 0)
    assert.ok(compareVersions('0.4.10', '0.4.9') > 0)
    assert.equal(satisfiesRange('0.4.1-alpha.1', RANGE), true)
    assert.equal(satisfiesRange('0.5.0-alpha.1', RANGE), false)
  })

  it('parseFeedVersion 从桌面更新清单取版本号，忽略无效值', () => {
    assert.equal(parseFeedVersion("version: 0.4.1-alpha.1\nfiles:\n  - url: x\n"), '0.4.1-alpha.1')
    assert.equal(parseFeedVersion("version: '0.4.2'\npath: y\n"), '0.4.2')
    assert.equal(parseFeedVersion('version: not-semver\n'), null)
    assert.equal(parseFeedVersion('<html></html>'), null)
  })

  it('候选在区间外时把上界扩到下一个 minor', () => {
    assert.equal(widenRangeForCandidate(RANGE, BASE), RANGE)
    assert.equal(widenRangeForCandidate(RANGE, '0.5.0-alpha.1'), '>=0.3.0-0 <0.6.0-0')
    assert.equal(widenRangeForCandidate(RANGE, '1.0.0'), '>=0.3.0-0 <1.1.0-0')
  })
})

describe('package.json 与兼容声明更新', () => {
  it('只升与基线一致的 @deepseek-ai/dsh-* devDependencies，并配套 Cordis', () => {
    const pkg = {
      version: '0.4.9',
      engines: { dsh: RANGE },
      peerDependencies: {
        '@deepseek-ai/dsh-session': `>=0.2.0-0 <0.5.0-0 || >=0.4.1-alpha.1 <0.5.0-0`,
        '@deepseek-ai/cordis': '>=4.0.0 <5.0.0-0',
      },
      devDependencies: {
        '@deepseek-ai/dsh-session': BASE,
        '@deepseek-ai/dsh-session-persistence-jsonl': `^${BASE}`,
        '@deepseek-ai/dsh-invariants': '0.2.0-rc.2',
        '@deepseek-ai/cordis': '4.3.1-alpha.1',
        'other-pkg': BASE,
      },
    }
    const { pkg: next, changed } = preparePackageJson(pkg, {
      baseline: BASE,
      candidate: '0.4.2-alpha.1',
      cordisVersion: '4.4.0-alpha.1',
      supportedRange: RANGE,
    })
    assert.equal(changed, true)
    assert.equal(next.devDependencies['@deepseek-ai/dsh-session'], '0.4.2-alpha.1')
    assert.equal(next.devDependencies['@deepseek-ai/dsh-session-persistence-jsonl'], '^0.4.2-alpha.1')
    assert.equal(next.devDependencies['@deepseek-ai/dsh-invariants'], '0.2.0-rc.2')
    assert.equal(next.devDependencies['@deepseek-ai/cordis'], '4.4.0-alpha.1')
    assert.equal(next.devDependencies['other-pkg'], BASE)
    assert.equal(next.engines.dsh, RANGE)
    const updatedPeer = next.peerDependencies['@deepseek-ai/dsh-session']
    assert.equal(satisfiesRange('0.4.2-alpha.1', updatedPeer.split('||').at(-1).trim()), true)
    // 原对象不被修改
    assert.equal(pkg.devDependencies['@deepseek-ai/dsh-session'], BASE)
  })

  it('跨 minor 候选同时扩 engines 与 DSH peer 区间', () => {
    const pkg = {
      version: '0.4.9',
      engines: { dsh: RANGE },
      peerDependencies: { '@deepseek-ai/dsh-session': '>=0.3.0-0 <0.5.0-0' },
      devDependencies: { '@deepseek-ai/dsh-session': BASE },
    }
    const { pkg: next } = preparePackageJson(pkg, { baseline: BASE, candidate: '0.5.0-alpha.1', supportedRange: RANGE })
    assert.equal(next.engines.dsh, '>=0.3.0-0 <0.6.0-0')
    assert.match(next.peerDependencies['@deepseek-ai/dsh-session'], /\|\| >=0\.5\.0-alpha\.1 <0\.6\.0-0$/u)
  })

  it('从候选宿主的 peerDependencies 解析配套 Cordis 版本', () => {
    assert.equal(resolveCordisVersion({ peerDependencies: { '@deepseek-ai/cordis': '~4.3.1-alpha.1' } }, ['4.3.1-alpha.1', '4.3.0']), '4.3.1-alpha.1')
    assert.equal(resolveCordisVersion({ peerDependencies: { '@deepseek-ai/cordis': '~5.0.0' } }, ['4.3.1-alpha.1']), undefined)
    assert.equal(resolveCordisVersion({}, []), undefined)
  })

  it('updateCompatModule 追加版本并同步区间，重复调用不再变化', () => {
    const source = [
      "export const SUPPORTED_DSH_VERSIONS = Object.freeze(['0.3.0-rc.4', '0.4.1-alpha.1'])",
      "export const SUPPORTED_DSH_RANGE = '>=0.3.0-0 <0.5.0-0'",
      'export const HOST_VERSION_PACKAGE = "@deepseek-ai/dsh-session"',
    ].join('\n')
    const once = updateCompatModule(source, { candidate: '0.5.0-alpha.1', supportedRange: '>=0.3.0-0 <0.6.0-0' })
    assert.match(once, /Object\.freeze\(\['0\.3\.0-rc\.4', '0\.4\.1-alpha\.1', '0\.5\.0-alpha\.1'\]\)/u)
    assert.match(once, /SUPPORTED_DSH_RANGE = '>=0\.3\.0-0 <0\.6\.0-0'/u)
    assert.equal(updateCompatModule(once, { candidate: '0.5.0-alpha.1', supportedRange: '>=0.3.0-0 <0.6.0-0' }), once)
    assert.throws(() => updateCompatModule('', { candidate: '1.0.0', supportedRange: RANGE }), /SUPPORTED_DSH_VERSIONS/u)
  })

  it('updateCompatibilityDoc 更新表格与运行时两处清单', () => {
    const doc = [
      '| 已验证 DSH 宿主 | `0.3.0-rc.4`、`0.4.1-alpha.1`（`@deepseek-ai/dsh-session` 版本口径） |',
      '- 兼容区间 `>=0.3.0-0 <0.5.0-0`（已验证 `0.3.0-rc.4`、`0.4.1-alpha.1`）时停用。',
    ].join('\n')
    const next = updateCompatibilityDoc(doc, ['0.3.0-rc.4', '0.4.1-alpha.1', '0.4.2-alpha.1'])
    assert.match(next, /\| 已验证 DSH 宿主 \| `0\.3\.0-rc\.4`、`0\.4\.1-alpha\.1`、`0\.4\.2-alpha\.1`（/u)
    assert.match(next, /（已验证 `0\.3\.0-rc\.4`、`0\.4\.1-alpha\.1`、`0\.4\.2-alpha\.1`）时停用/u)
  })

  it('compat 测试只钉死 readHostDshVersion 断言与期望版本数组', () => {
    const test = [
      "assert.deepEqual([...SUPPORTED_DSH_VERSIONS], ['0.3.0-rc.4', '0.4.1-alpha.1'])",
      "assert.equal(version, '0.4.1-alpha.1')",
    ].join('\n')
    const prepared = updateCompatTestPin(test, { baseline: BASE, candidate: '0.4.2-alpha.1' })
    assert.match(prepared, /assert\.equal\(version, '0\.4\.2-alpha\.1'\)/u)
    const finalized = appendVerifiedVersionToCompatTest(prepared, { baseline: BASE, candidate: '0.4.2-alpha.1' })
    assert.match(finalized, /\['0\.3\.0-rc\.4', '0\.4\.1-alpha\.1', '0\.4\.2-alpha\.1'\]/u)
    assert.equal(appendVerifiedVersionToCompatTest(finalized, { baseline: BASE, candidate: '0.4.2-alpha.1' }), finalized)
    assert.equal(updateCompatTestPin(test, { baseline: BASE, candidate: BASE }), test)
  })
})

describe('发布元数据', () => {
  it('bumpPatch 只加 patch', () => {
    assert.equal(bumpPatch('0.4.9'), '0.4.10')
    assert.equal(bumpPatch('1.2.3-rc.1'), '1.2.4')
  })

  it('CHANGELOG 条目按改动情况描述并幂等插入', () => {
    const entry = buildChangelogEntry({
      newVersion: '0.4.10',
      date: '2026-12-30',
      candidate: '0.4.2-alpha.1',
      baseline: BASE,
      changedFiles: ['plugin/lib/context-guard.mjs'],
      agentRounds: 1,
    })
    assert.match(entry, /自动适配 DSH 0\.4\.2-alpha\.1/u)
    assert.match(entry, /plugin\/lib\/context-guard\.mjs/u)
    const text = upsertChangelog('# Changelog\n\n## 0.4.9 — 2026-12-30\n\n- old\n', '0.4.10', entry)
    assert.match(text, /^# Changelog\n\n## 0\.4\.10 — 2026-12-30\n\n- \*\*自动适配/u)
    assert.equal(upsertChangelog(text, '0.4.10', entry), text)
    const noSource = buildChangelogEntry({ newVersion: '0.4.10', date: '2026-12-30', candidate: '0.4.2-alpha.1', baseline: BASE, changedFiles: [], agentRounds: 0 })
    assert.match(noSource, /无需改源码/u)
  })

  it('syncLockVersion 同步根版本与 packages[""] 版本', () => {
    const lock = syncLockVersion(JSON.stringify({ name: 'x', version: '0.4.9', packages: { '': { name: 'x', version: '0.4.9' }, 'node_modules/a': { version: '1.0.0' } } }), '0.4.10')
    const parsed = JSON.parse(lock)
    assert.equal(parsed.version, '0.4.10')
    assert.equal(parsed.packages[''].version, '0.4.10')
    assert.equal(parsed.packages['node_modules/a'].version, '1.0.0')
  })
})

describe('自动适配代理可用性', () => {
  it('模型配置错误或进程无输出退出判为代理不可用，代理给出结论的普通失败不误判', () => {
    const unknownModel = classifyAgentFailure({ code: 1, output: 'dsh: UNKNOWN_MODEL: pi-ai provider "magpie" has no configured model "x/y"\n' })
    assert.equal(unknownModel.unavailable, true)
    assert.match(unknownModel.detail, /UNKNOWN_MODEL.*magpie.*no configured model/u)
    assert.equal(classifyAgentFailure({ code: 1, output: '' }).unavailable, true)
    assert.equal(classifyAgentFailure({ code: 0, output: 'adapted feature to dual-path host API' }).unavailable, false)
    assert.equal(classifyAgentFailure({ code: 1, output: '无法自动适配：既有契约测试把旧宿主行为写死' }).unavailable, false)
  })
})

describe('根 CHANGELOG（用户向）', () => {
  it('buildUserChangelogEntry 只写用户能感知的变化，不提内部流程', () => {
    const noSource = buildUserChangelogEntry({ newVersion: '0.5.2', date: '2027-01-02', candidate: '0.4.1-alpha.2', changedFiles: [] })
    assert.match(noSource, /^## 0\.5\.2 — 2027-01-02\n\n### 兼容性\n\n- \*\*适配 DSH `0\.4\.1-alpha\.2`\*\*/u)
    assert.doesNotMatch(noSource, /worktree|verify|devDependencies|代理|测试/u)
    const withSource = buildUserChangelogEntry({ newVersion: '0.5.3', date: '2027-01-03', candidate: '0.4.2', changedFiles: ['plugin/lib/feature.mjs'] })
    assert.match(withSource, /^## 0\.5\.3 — 2027-01-03\n\n### 修复\n\n- \*\*适配 DSH `0\.4\.2`\*\*/u)
    assert.doesNotMatch(withSource, /plugin\/lib|worktree|verify/u)
  })

  it('upsertUserChangelog 插在首个版本标题之前、保留顶部说明且幂等', () => {
    const text = '# Changelog\n\n说明文字。\n\n## 0.5.1 — 2027-01-02\n\n- 旧内容。\n'
    const entry = buildUserChangelogEntry({ newVersion: '0.5.2', date: '2027-01-02', candidate: '0.4.1-alpha.2', changedFiles: [] })
    const next = upsertUserChangelog(text, '0.5.2', entry)
    assert.match(next, /^# Changelog\n\n说明文字。\n\n## 0\.5\.2 — 2027-01-02\n\n### 兼容性\n\n[\s\S]*\n\n## 0\.5\.1 — 2027-01-02\n\n- 旧内容。\n$/u)
    assert.equal(upsertUserChangelog(next, '0.5.2', entry), next)
    assert.equal(
      upsertUserChangelog('# Changelog\n', '0.5.2', entry),
      '# Changelog\n\n## 0.5.2 — 2027-01-02\n\n### 兼容性\n\n- **适配 DSH `0.4.1-alpha.2`**：已验证可直接在该版本运行，行为无变化，无需任何操作。\n',
    )
  })
})
