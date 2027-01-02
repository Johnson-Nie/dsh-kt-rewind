#!/usr/bin/env node
// scripts/check-pack-budget.mjs — npm 发布包体积预算与内容门禁（issue #3）。
//
// 用 `npm pack --dry-run --json --ignore-scripts` 读取真实打包清单：
// - 解包体积 / 打包体积不得超过预算；
// - 必需运行文件必须在包内；
// - 测试、benchmark 截图、mobile extension 不得进入 npm 包。
// 超限时列出违规项并以非零退出码失败；调高预算必须同步 docs/npm-package-hygiene.md。

import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = path.resolve(HERE, '..')

/** 当前发布预算（单位：字节）。解包体积受运行时源码下限约束，理由见 docs/npm-package-hygiene.md。 */
export const PACK_BUDGET = Object.freeze({
  // 上次集成交付实测（89 文件）：解包 1,623,853 B / 打包 432,452 B，上限 1,690,000 / 450,000。
  // 本次 #33–#48 与两轮审查修复合入后实测（99 文件）：解包 1,754,497 B / 打包 471,586 B；unit 889 /
  // integration 7 / client 99；16 个 issue 新增运行时模块（summary-language、summary-commitments、
  // compaction-breaker、squad-receipt、squad-status、squad-team-hint、squad-steer-ledger）与审查修复
  // 新增的 shrink-before-summary 使体积增长，上限按 #33–#48 初合实测 ×1.04 向上取整到 5,000 的倍数
  // 校准为 1,800,000 / 485,000（相对最终实测余量 2.6% / 2.8%，即解包 45,503 B、打包 13,414 B），并继续阻断膨胀。
  // 调高预算必须同步 docs/npm-package-hygiene.md 的记录与理由。
  maxUnpackedBytes: 1_800_000,
  maxPackedBytes: 485_000,
})

/** 必须随 npm 包发布的运行/说明文件。 */
export const REQUIRED_FILES = Object.freeze([
  'index.mjs',
  'typert.host.mjs',
  'client/index.js',
  'types.d.ts',
  'cordis.patch.yml',
  'icon.svg',
  'assets/icon-180.png',
  'locale/en.json',
  'locale/zh.json',
  'docs/compaction-guide.md',
  'docs/compatibility.md',
  'docs/subagent-model-sync.md',
  'README.md',
  'README-en.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
])

/** 不得进入 npm 包的内容。 */
export const FORBIDDEN_PATTERNS = Object.freeze([
  { pattern: /(^|\/)\.?[^/]*\.test\.[^/]+$/u, reason: '测试文件' },
  { pattern: /^test\//u, reason: '测试目录' },
  { pattern: /^extensions\//u, reason: 'mobile extension（仅仓库保留）' },
  { pattern: /^assets\/compaction-benchmark-/u, reason: 'benchmark 截图（仅仓库文档使用）' },
  { pattern: /^CHANGELOG\.md$/u, reason: '内部详细变更记录（仅仓库保留，用户向根 CHANGELOG 不随包发布）' },
])

/**
 * 校验一次 npm pack 报告。
 * @param {{ entryCount?: number, size?: number, unpackedSize?: number, files?: { path: string, size?: number }[] }} report - pack 元数据。
 * @param {{ maxUnpackedBytes: number, maxPackedBytes: number }} [budget] - 预算上限。
 * @returns {{ ok: boolean, violations: string[], summary: { entries: number, packedBytes: number, unpackedBytes: number } }} 校验结果。
 */
export function evaluatePackReport(report, budget = PACK_BUDGET) {
  const violations = []
  const files = Array.isArray(report?.files) ? report.files : []
  const entries = Number.isFinite(report?.entryCount) ? report.entryCount : files.length
  const packedBytes = Number(report?.size ?? 0)
  const unpackedBytes = Number(report?.unpackedSize ?? 0)

  if (files.length === 0) violations.push('打包清单为空')
  if (unpackedBytes > budget.maxUnpackedBytes) {
    violations.push(`解包体积 ${unpackedBytes} B 超过预算 ${budget.maxUnpackedBytes} B`)
  }
  if (packedBytes > budget.maxPackedBytes) {
    violations.push(`打包体积 ${packedBytes} B 超过预算 ${budget.maxPackedBytes} B`)
  }

  const paths = new Set(files.map(file => file.path))
  for (const required of REQUIRED_FILES) {
    if (!paths.has(required)) violations.push(`缺少必需文件：${required}`)
  }
  for (const file of files) {
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.pattern.test(file.path)) {
        violations.push(`禁止进包：${file.path}（${rule.reason}）`)
        break
      }
    }
  }

  return { ok: violations.length === 0, violations, summary: { entries, packedBytes, unpackedBytes } }
}

/**
 * 运行 npm pack --dry-run 并取回 JSON 报告。
 * @returns {{ entryCount?: number, size?: number, unpackedSize?: number, files?: { path: string, size?: number }[] }} npm pack 报告。
 */
export function readPackReport() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const stdout = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, npm_config_loglevel: 'error' },
  })
  const parsed = JSON.parse(stdout)
  const report = Array.isArray(parsed) ? parsed[0] : parsed
  if (report === undefined || report === null) throw new Error('npm pack --dry-run 未返回打包报告')
  return report
}

function main() {
  let report
  try {
    report = readPackReport()
  } catch (error) {
    console.error(`包体积门禁失败：无法读取 npm pack 报告：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }
  const { ok, violations, summary } = evaluatePackReport(report)
  console.log('npm 包体积预算检查')
  console.log(`  文件数: ${summary.entries}`)
  console.log(`  打包体积: ${summary.packedBytes} B（预算 ≤ ${PACK_BUDGET.maxPackedBytes} B）`)
  console.log(`  解包体积: ${summary.unpackedBytes} B（预算 ≤ ${PACK_BUDGET.maxUnpackedBytes} B）`)
  if (ok) {
    console.log('通过：体积在预算内，必需文件齐全，未包含测试 / benchmark 截图 / mobile extension。')
    return
  }
  console.error('失败：')
  for (const violation of violations) console.error(`  - ${violation}`)
  process.exitCode = 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
