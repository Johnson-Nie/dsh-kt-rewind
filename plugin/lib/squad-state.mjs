// lib/squad-state.mjs — 小队运行状态目录（工作区外）、台账 CLI 安装与保留策略。
//
// 目录布局：<dataDir>/squad/<rootSessionId>/
//   ledger.jsonl —— 共享验证台账（子代理经 CLI 追加/查询，队长只读）
// <dataDir>/bin/kt-squad —— 台账 CLI 包装脚本（指向本插件 lib/squad-ledger-cli.mjs）

import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_KEEP = 30
const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

function safeId(id) {
  return String(id || 'default').replace(/[^A-Za-z0-9._-]/g, '_')
}

export function squadRootDir(dataDir) {
  return path.join(path.resolve(dataDir), 'squad')
}

export function squadStateDir(dataDir, rootSessionId) {
  return path.join(squadRootDir(dataDir), safeId(rootSessionId))
}

export function squadLedgerPath(dataDir, rootSessionId) {
  return path.join(squadStateDir(dataDir, rootSessionId), 'ledger.jsonl')
}

export function squadLedgerCliPath(dataDir) {
  return path.join(path.resolve(dataDir), 'bin', 'kt-squad')
}

/** 安装/更新台账 CLI 包装脚本（幂等），返回脚本绝对路径。 */
export function installSquadLedgerCli(dataDir) {
  const target = squadLedgerCliPath(dataDir)
  const cliUrl = new URL('./squad-ledger.mjs', import.meta.url).href
  const content = [
    '#!/usr/bin/env node',
    `import(${JSON.stringify(cliUrl)}).then((m) => m.main(process.argv.slice(2))).then((code) => { process.exitCode = code }).catch((err) => { process.stderr.write(String((err && err.message) || err) + '\\n'); process.exitCode = 1 })`,
    '',
  ].join('\n')
  let current = null
  try { current = fs.readFileSync(target, 'utf8') } catch { /* 首次安装 */ }
  if (current !== content) {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content, 'utf8')
  }
  try { fs.chmodSync(target, 0o755) } catch { /* Windows 忽略 */ }
  return target
}

/** 确保某个小队根会话的状态目录存在并装好 CLI。 */
export function ensureSquadStateDir(dataDir, rootSessionId) {
  const dir = squadStateDir(dataDir, rootSessionId)
  fs.mkdirSync(dir, { recursive: true })
  try { installSquadLedgerCli(dataDir) } catch { /* CLI 安装失败不挡状态目录 */ }
  return dir
}

/**
 * 清理旧的小队状态目录：保留最近 keep 个且不超过 maxAgeMs。返回删除的目录名列表。
 * onRemove 可选：删除根目录前先清理其中登记的 worktree/分支（由 squad-worktree 提供）。
 */
export function pruneSquadStateDirs(dataDir, { keep = DEFAULT_KEEP, maxAgeMs = DEFAULT_MAX_AGE_MS, now = Date.now(), exclude = [], onRemove } = {}) {
  const root = squadRootDir(dataDir)
  let rows = []
  try { rows = fs.readdirSync(root, { withFileTypes: true }) } catch { return [] }
  const excluded = new Set(exclude)
  const dirs = rows.filter((r) => r.isDirectory()).map((r) => {
    const full = path.join(root, r.name)
    let mtimeMs = 0
    // 状态目录里可能有 ledger.jsonl 与 steer-ledger.json（#48），mtime 取较新者。
    for (const name of ['ledger.jsonl', 'steer-ledger.json']) {
      try { mtimeMs = Math.max(mtimeMs, fs.statSync(path.join(full, name)).mtimeMs) } catch { /* 文件不存在 */ }
    }
    if (mtimeMs === 0) {
      try { mtimeMs = fs.statSync(full).mtimeMs } catch { mtimeMs = 0 }
    }
    return { name: r.name, full, mtimeMs }
  }).sort((a, b) => b.mtimeMs - a.mtimeMs)
  const removed = []
  dirs.forEach((d, idx) => {
    if (excluded.has(d.name) || excluded.has(d.full)) return
    if (idx >= keep || now - d.mtimeMs > maxAgeMs) {
      try {
        if (typeof onRemove === 'function') {
          try { onRemove({ name: d.name, full: d.full }) } catch { /* 清理钩子失败不挡状态目录删除 */ }
        }
        fs.rmSync(d.full, { recursive: true, force: true })
        removed.push(d.name)
      } catch { /* 单个目录删除失败不影响其余 */ }
    }
  })
  return removed
}
