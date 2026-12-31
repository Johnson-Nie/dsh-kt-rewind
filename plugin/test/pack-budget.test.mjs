// test/pack-budget.test.mjs — npm 包体积/内容门禁的自检。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PACK_BUDGET, REQUIRED_FILES, evaluatePackReport } from '../scripts/check-pack-budget.mjs'

function passingReport() {
  return {
    entryCount: REQUIRED_FILES.length,
    size: 300_000,
    unpackedSize: 1_200_000,
    files: REQUIRED_FILES.map(file => ({ path: file, size: 1024 })),
  }
}

describe('scripts/check-pack-budget.mjs', () => {
  it('必需文件齐全且体积在预算内时通过', () => {
    const result = evaluatePackReport(passingReport())
    assert.equal(result.ok, true)
    assert.deepEqual(result.violations, [])
    assert.equal(result.summary.entries, REQUIRED_FILES.length)
    assert.equal(result.summary.unpackedBytes, 1_200_000)
  })

  it('解包或打包体积超过预算时失败', () => {
    const unpacked = evaluatePackReport({ ...passingReport(), unpackedSize: PACK_BUDGET.maxUnpackedBytes + 1 })
    assert.equal(unpacked.ok, false)
    assert.ok(unpacked.violations.some(line => line.includes('解包体积')))
    const packed = evaluatePackReport({ ...passingReport(), size: PACK_BUDGET.maxPackedBytes + 1 })
    assert.equal(packed.ok, false)
    assert.ok(packed.violations.some(line => line.includes('打包体积')))
  })

  it('测试、benchmark 截图、mobile extension 进包或缺少必需文件时失败', () => {
    const report = passingReport()
    report.files = report.files.filter(file => file.path !== 'client/index.js')
    report.files.push(
      { path: 'client/index.test.mjs', size: 1 },
      { path: 'test/compat.test.mjs', size: 1 },
      { path: 'assets/compaction-benchmark-subq.png', size: 1 },
      { path: 'extensions/mobile/index.html', size: 1 },
      { path: 'CHANGELOG.md', size: 1 },
    )
    report.entryCount = report.files.length
    const result = evaluatePackReport(report)
    assert.equal(result.ok, false)
    const text = result.violations.join('\n')
    assert.match(text, /缺少必需文件：client\/index\.js/u)
    assert.match(text, /禁止进包：client\/index\.test\.mjs/u)
    assert.match(text, /禁止进包：test\/compat\.test\.mjs/u)
    assert.match(text, /禁止进包：assets\/compaction-benchmark-subq\.png/u)
    assert.match(text, /禁止进包：extensions\/mobile\/index\.html/u)
    assert.match(text, /禁止进包：CHANGELOG\.md（内部详细变更记录/u)
  })
})
