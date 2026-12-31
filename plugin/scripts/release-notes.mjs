#!/usr/bin/env node
// scripts/release-notes.mjs — 从用户向根 CHANGELOG.md 提取 GitHub Release notes（issue #18）。
//
// 规则：
// - 优先读取 CHANGELOG.md 中与版本号对应的 `## <version> ...` 版本节（到下一个 `## ` 标题为止）；
// - 版本节缺失或为空时，回退为该 tag 的提交列表（git log，优先取上一 tag..当前 tag），
//   同时返回告警信息供 CI 输出 `::warning::`；回退说明始终非空，不阻断发布；
// - 本脚本不负责创建 Release，仅生成 notes 文件/标准输出，便于本地 dry-run 与单测。

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 规范化版本号（去空白与前导 v）。
 * @param {string} version
 * @returns {string}
 */
export function normalizeVersion(version) {
  return String(version ?? '').trim().replace(/^v/u, '')
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * 从 CHANGELOG 文本中提取指定版本号对应的版本节正文（不含标题行）。
 * 支持 `## 0.4.9 — 2026-12-30`、`## [0.4.9] - 2026-12-30`、`## v0.4.9 — 2026-12-30`、
 * `## [0.4.9](url) - 2026-12-30` 等标题写法；版本号必须整段匹配（0.4.1 不会命中 0.4.10）。
 * 版本节缺失或正文为空时返回 null。
 * @param {string} changelogText
 * @param {string} version
 * @returns {string | null}
 */
export function extractVersionSection(changelogText, version) {
  if (typeof changelogText !== 'string' || changelogText.length === 0) return null
  const normalized = normalizeVersion(version)
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(normalized)) return null
  const headingPattern = new RegExp(
    `^##[ \\t]+\\[?v?${escapeRegExp(normalized)}(?:\\]\\([^)\\n]*\\)|\\])?(?=[ \\t]|$)[^\\n]*\\n?`,
    'mu',
  )
  const match = headingPattern.exec(changelogText)
  if (match === null) return null
  const rest = changelogText.slice(match.index + match[0].length)
  const nextHeading = /^##[ \t]+/mu.exec(rest)
  const rawBody = nextHeading === null ? rest : rest.slice(0, nextHeading.index)
  const body = rawBody.replace(/\n[ \t]*---[ \t]*$/u, '').trim()
  return body.length > 0 ? body : null
}

/**
 * 把提交列表统一成 Markdown 列表行。
 * @param {string[]} commits
 * @returns {string[]}
 */
export function normalizeCommitLines(commits) {
  if (!Array.isArray(commits)) return []
  return commits
    .map(entry => String(entry ?? '').trim())
    .filter(line => line.length > 0)
    .map(line => (line.startsWith('- ') ? line : `- ${line}`))
}

/**
 * 构造缺失版本节时的回退说明；无论提交列表是否为空，返回值均非空。
 * @param {{ tag: string, version: string, commits?: string[], commitsError?: string | null }} input
 * @returns {string}
 */
export function buildFallbackNotes({ tag, version, commits = [], commitsError = null }) {
  const label = String(tag || `v${normalizeVersion(version)}`).trim() || `v${normalizeVersion(version)}`
  const commitLines = normalizeCommitLines(commits)
  if (commitLines.length > 0) {
    return [
      `## ${label}`,
      '',
      '> CHANGELOG.md 中没有本版本的版本节，以下为该 tag 的提交列表（自动生成）。',
      '',
      ...commitLines,
    ].join('\n')
  }
  const reason = commitsError
    ? '且未能读取该 tag 的提交列表，请直接查看该 tag 的提交历史。'
    : '且未获取到该 tag 的提交记录。'
  return [`## ${label}`, '', `> CHANGELOG.md 中没有本版本的版本节，${reason}`, '', `- ${label} 发布`].join('\n')
}

/**
 * 解析本次发布的 Release notes：优先 CHANGELOG 版本节，缺失时回退 tag 提交列表并给出告警。
 * @param {{ changelogText: string, version: string, tag?: string, commits?: string[], commitsError?: string | null }} input
 * @returns {{ notes: string, source: 'changelog' | 'fallback', warning: string | null }}
 */
export function resolveReleaseNotes({ changelogText, version, tag, commits = [], commitsError = null }) {
  const normalized = normalizeVersion(version)
  const label = tag || `v${normalized}`
  const section = extractVersionSection(changelogText, normalized)
  if (section !== null) {
    return { notes: section, source: 'changelog', warning: null }
  }
  const commitLines = normalizeCommitLines(commits)
  const notes = buildFallbackNotes({ tag: label, version: normalized, commits: commitLines, commitsError })
  const detail = commitsError
    ? '（读取提交列表失败）'
    : commitLines.length === 0
      ? '（提交列表为空）'
      : ''
  const warning = `CHANGELOG.md 中未找到版本 ${normalized} 的版本节，GitHub Release notes 已回退为 ${label} 的提交列表${detail}；请补充 CHANGELOG.md 对应版本节（不阻断发布）。`
  return { notes, source: 'fallback', warning }
}

/**
 * 取 tag 对应的提交列表：优先上一 tag..当前 tag 的非合并提交，找不到上一 tag 时取当前 tag 最近 30 条。
 * @param {string} tag
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function collectTagCommits(tag, cwd = process.cwd()) {
  const git = args => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  let rangeArgs
  try {
    const previous = git(['describe', '--tags', '--abbrev=0', `${tag}^`])
    rangeArgs = [`${previous}..${tag}`]
  } catch {
    rangeArgs = ['-n', '30', tag]
  }
  const output = git(['log', '--no-merges', '--format=- %s (%h)', ...rangeArgs])
  return output.split('\n').map(line => line.trim()).filter(line => line.length > 0)
}

const USAGE = `用法：node scripts/release-notes.mjs --version <x.y.z> [--tag vX.Y.Z] [选项]

选项：
  --changelog <path>     用户向 CHANGELOG 路径（默认 CHANGELOG.md）
  --version <x.y.z>      版本号（缺省时从 --tag 去掉前导 v 推导）
  --tag <vX.Y.Z>         tag 名（缺省时为 v<version>）；也用于回退时的标题与 git log
  --commits-file <path>  从文件读取提交列表（每行一条），跳过 git log（离线/测试用）
  --out <path>           把 notes 写入文件；缺省或 --dry-run 时打印到标准输出
  --dry-run              只输出 notes 与来源信息，不写文件
  -h, --help             显示帮助
`

function parseArgs(argv) {
  const options = {
    changelog: 'CHANGELOG.md',
    version: undefined,
    tag: undefined,
    commitsFile: undefined,
    out: undefined,
    dryRun: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--dry-run') {
      options.dryRun = true
      continue
    }
    const valueOptions = {
      '--changelog': 'changelog',
      '--version': 'version',
      '--tag': 'tag',
      '--commits-file': 'commitsFile',
      '--out': 'out',
    }
    const key = valueOptions[arg]
    if (key === undefined) throw new Error(`未知参数：${arg}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 ${arg} 缺少值`)
    options[key] = value
    i += 1
  }
  return options
}

function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`release-notes：${error instanceof Error ? error.message : String(error)}`)
    console.error(USAGE)
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  const tag = options.tag ?? (options.version ? `v${normalizeVersion(options.version)}` : undefined)
  const version = normalizeVersion(options.version ?? tag ?? '')
  if (!version || !tag) {
    console.error('release-notes：必须提供 --version 或 --tag')
    console.error(USAGE)
    process.exitCode = 2
    return
  }

  const diagnostics = []
  let changelogText = ''
  try {
    changelogText = readFileSync(options.changelog, 'utf8')
  } catch (error) {
    diagnostics.push(`无法读取 CHANGELOG 文件 ${options.changelog}（${error instanceof Error ? error.message : String(error)}），将回退为 tag 提交列表。`)
  }

  let commits = []
  let commitsError = null
  const section = extractVersionSection(changelogText, version)
  if (section === null) {
    if (options.commitsFile) {
      try {
        commits = readFileSync(options.commitsFile, 'utf8').split('\n')
      } catch (error) {
        commitsError = error instanceof Error ? error.message : String(error)
        diagnostics.push(`无法读取提交清单 ${options.commitsFile}：${commitsError}`)
      }
    } else {
      try {
        commits = collectTagCommits(tag, process.cwd())
      } catch (error) {
        commitsError = error instanceof Error ? error.message : String(error)
        diagnostics.push(`无法从 git 读取 ${tag} 的提交列表：${commitsError}`)
      }
    }
  }

  const result = resolveReleaseNotes({ changelogText, version, tag, commits, commitsError })
  if (!result.notes || result.notes.trim().length === 0) {
    console.error('release-notes：生成的 notes 为空，中止。')
    process.exitCode = 1
    return
  }
  const warnings = [...diagnostics, ...(result.warning ? [result.warning] : [])]

  if (options.out && !options.dryRun) {
    const target = path.resolve(options.out)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, `${result.notes}\n`, 'utf8')
    for (const warning of warnings) console.log(`::warning::${warning}`)
    console.log(`release-notes：已写入 ${options.out}（来源：${result.source}）`)
    return
  }
  for (const warning of warnings) console.error(`警告：${warning}`)
  console.error(`release-notes：来源=${result.source}，版本=${version}，tag=${tag}`)
  console.log(result.notes)
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
