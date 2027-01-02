// lib/squad-verifier.mjs — 小队独立验证员（verifier）预设、契约文案与验证复用/结论落账辅助。
//
// 角色边界：
// - 只读工具 + bash/pwsh 跑验证；写工具在两层被禁：
//   1) 预设层：tool-fs 行 write:false / edit:false（write/edit 根本不注册），子代理工具行禁用；
//   2) 执行层：squad-verifier-gate.mjs 的 tools/pre-execute 对 composedPreset === 'verifier' 拒绝写工具。
// - verifier 只验证不改代码：先查共享台账，同指纹绿记录直接引用不重跑；无绿记录或指纹变化才真跑并记账；
//   结论（通过 / 问题清单）写回自己的任务描述并通知队长，由队长转派原实现成员返工。

import { exec } from 'node:child_process'
import path from 'node:path'
import { parseStandardPlugins, VERIFIER_PRESET_ID } from './squad-preset.mjs'
import { STANDARD_PRESET_PATCH_YAML } from './squad-standard-snapshot.mjs'
import { SQUAD_VERIFIER_DENY_TOOLS } from './squad-verifier-gate.mjs'
import { checkReuse, recordEntry } from './squad-ledger.mjs'

export const VERIFIER_GATE_PLUGIN_ID = 'verifier-gate'
export const VERIFIER_VERDICT_MARKER = '### Verifier 结论'

/** verifier 预设里禁用的宿主标准插件行：写工具之外的旁路（派单/改配置/装插件/交付物/文档写盘）。 */
const VERIFIER_DISABLED_ROWS = new Set([
  'tool-subagent',
  'tool-subagent-control',
  'tool-cordis',
  'tool-plugin-manager',
  'tool-plugin-market',
  'present',
  'tool-document',
])

/** 内置的 verifier 人设：只读独立验证员（运行时路径由 Host 注入的 squad:verifier 环境段给出）。 */
export function buildVerifierPersonaPrefix() {
  return [
    'You are the Squad Verifier (独立验证员) powered by {{model}}. You independently verify work completed by other squad members; you never modify code, tests or configuration yourself.',
    '',
    '## 只读验证员（工具执行层禁写）',
    '- 你只有只读工具（read / read_image / grep / glob 等）和 bash / pwsh（只用于运行验证命令与只读查看）。write / edit / apply_patch 等写工具已在工具执行层被拒绝，tool-fs 也不注册 write/edit；不要用 bash 重定向、sed -i、git commit 等方式间接改文件或"顺手修一下"。',
    '- 不直接改代码、不改测试或夹具、不修 bug；发现问题只输出问题清单，由队长转派原实现成员返工。不派子代理，不向用户提问，不直接指挥原成员。',
    '',
    '## 验证契约（先查台账，再跑命令，结论写回任务板）',
    '- 开工：`team_task_get` 读自己的 verifier 任务（blocked_by 的写任务完成后才可认领），`team_task_update` action="claim"（带 expected_revision）。读被验证任务的描述与「证据」块、`git diff` 与相关代码。',
    '- 先查台账：对每条验收/复核命令先运行台账 CLI `check --cmd "<命令>" --cwd <工作区> [--scope <范围>] --ledger ...`（路径见插件注入的小队验证环境段）。覆盖规则（验证覆盖范围不得小于原记录）：记录带 --scope 的，只有当前 check 的 --scope 归一后与记录完全一致才可能命中；当前 check 不带 --scope（全仓）或 scope 不同一律不复用。记录不带 --scope（全仓）的可被无 scope 或带 scope 的 check 复用（全仓指纹未变才命中）。',
    '  - reusable=true（同命令、同覆盖范围、同代码指纹的绿记录）：直接引用，不重跑；在结论里写明 entry id、完整指纹、命令、退出码、原执行者。',
    '  - reusable=false（无绿记录、指纹已变，或窄 scope 记录遇到无 scope/不同 scope 的当前检查）：真实执行该命令；跑完立刻 `record --task <你的 verifier 任务 id> --cmd ... --exit <退出码> --cwd ... --scope ... --actor verifier --ledger ...` 记账，check 与 record 用同一 --scope，红记录也要记。',
    '- 独立证伪：不要只复述成员自报结果或只跑成员已写的测试。按任务的「验收标准」设计能暴露漏报的独立检查（边界输入、空值/错误路径、契约与不变量断言）；用 bash 单行命令或仓库已有脚本运行，不新建文件。成员自验绿但独立检查红，即判不通过。',
    '- 结论写回任务板：把「Verifier 结论」块追加到你自己任务描述（`team_task_update` action="edit"，带当前 revision，保留原目标/验收标准），再 action="complete" 完成自己的任务；最后 `send_message` 通知队长（一行：task id + 通过/不通过 + 问题数 + 证据位置）。',
    '- 结论块必须包含：结论（通过 / 不通过）、引用绿记录（未重跑：entry id + 指纹 + 命令 + 退出码 + 原执行者）、真跑验证（命令 + 退出码 + 指纹 + 台账 entry id）、问题清单（每条：严重级别、现象、证据/期望 vs 实际、复现命令；通过写「无」）。',
    '- 发现问题：不要修改原写任务、不要直接要求原成员返工；把问题清单交给队长，由队长 reopen 原写任务并转派原实现成员。收到复验任务时只重跑受影响命令并复核修复，仍命中的绿记录继续引用。',
    '- 阻塞或需要决策：写进结论块并消息队长，不向用户提问。',
  ].join('\n')
}

/** Host 注入的 verifier 运行环境与台账契约（带真实路径与 CLI 命令）。 */
export function verifierContractText(stateDir, cliPath) {
  const ledger = path.join(stateDir, 'ledger.jsonl')
  return [
    '## 小队独立验证环境（Verifier，插件注入）',
    '- 你是独立验证员（verifier）：只读工具 + bash/pwsh 跑验证命令；write/edit/apply_patch 等写工具已在工具执行层拒绝，不要试图绕过，也不要改代码或测试。',
    `- 状态目录：${stateDir}`,
    `- 共享验证台账：${ledger}`,
    `- 台账 CLI：${cliPath}`,
    '- 任务板流程：`team_task_get` 读任务 → `team_task_update` action="claim"（带 expected_revision）→ 验证 → 把「Verifier 结论」块追加进任务描述（action="edit"，带最新 revision）→ action="complete" → `send_message` 通知队长（一行：task id + 通过/不通过 + 问题数 + 证据位置）。',
    `- 先查台账：\`${cliPath} check --cmd "<验证命令>" --cwd <工作区> [--scope <范围>] --ledger ${ledger}\`；reusable=true（同命令、同覆盖范围、同代码指纹的绿记录）直接引用 entry id + 指纹 + 命令 + 退出码，不重跑。覆盖规则（验证覆盖范围不得小于原记录）：记录带 --scope 的只能被同一 canonical scope 的 check 复用，当前 check 不带 --scope 或 scope 不同一律不复用；记录不带 --scope（全仓）的可被无 scope 或带 scope 的 check 复用（全仓指纹未变才命中）。`,
    `- 只有 reusable=false（无绿记录、指纹变化，或 scope 覆盖不一致）才真跑：\`${cliPath} record --task <verifier 任务 id> --cmd "<命令>" --exit <退出码> --cwd <工作区> --scope <范围> --actor verifier --ledger ${ledger}\`，check 与 record 用同一 --scope（全量检查不传），红记录同样入账。`,
    '- 结论块：结论（通过/不通过）、引用绿记录（未重跑）、真跑验证（命令+退出码+指纹+entry id）、问题清单（严重级别、现象、证据/期望 vs 实际、复现命令）。',
    '- 回报格式：结论打头，队长只看前 4KiB 内联；长报告写报告文件（超过 4KiB 的回答会由回执落盘为 `<task>-report.md` 并附路径）。',
    '- 最终回报首行写状态行：`[done] <reason>` / `[partial] <reason>` / `[blocked] <reason>`；partial/blocked 不会关闭任务。',
    '- 发现问题不直接改代码、不改原写任务、不直接指挥原成员：问题清单交队长，由队长 reopen 原写任务并转派原实现成员返工；你只负责复验。',
  ].join('\n')
}

/**
 * 构建 verifier 预设定义：从宿主 standard 预设派生，只叠加验证员差异。
 * @param {{gatePluginUrl?: string, standardDocument?: string}} [options]
 */
export function buildVerifierPresetDefinition({ gatePluginUrl, standardDocument } = {}) {
  const gateUrl = typeof gatePluginUrl === 'string' && gatePluginUrl
    ? gatePluginUrl
    : new URL('./squad-verifier-gate.mjs', import.meta.url).href

  let baseRows
  if (typeof standardDocument === 'string' && standardDocument.trim()) {
    try {
      baseRows = parseStandardPlugins(standardDocument)
    } catch {
      baseRows = parseStandardPlugins(STANDARD_PRESET_PATCH_YAML)
    }
  } else {
    baseRows = parseStandardPlugins(STANDARD_PRESET_PATCH_YAML)
  }

  const plugins = []
  for (const row of structuredClone(baseRows)) {
    if (row.id === 'tool-subagent-fork') continue
    if (row.id === 'persona') {
      row.config = { ...row.config, prefix: buildVerifierPersonaPrefix() }
    } else if (row.id === 'tool-fs') {
      // 第一道防线：预设层不注册 write/edit（read / read_image 保留）。
      row.config = { ...row.config, read: true, readImage: true, write: false, edit: false }
    } else if (VERIFIER_DISABLED_ROWS.has(row.id)) {
      row.disabled = true
    }
    plugins.push(row)
    if (row.id === 'persona') {
      plugins.push({
        id: VERIFIER_GATE_PLUGIN_ID,
        name: gateUrl,
        config: { verifierGate: true, denyTools: [...SQUAD_VERIFIER_DENY_TOOLS] },
      })
    }
  }

  return {
    id: VERIFIER_PRESET_ID,
    name: '独立验证员',
    description: '只读验证员：工具执行层禁写（write/edit/apply_patch 拒绝）+ bash 跑验证；先查共享台账复用同指纹绿记录，只对无绿记录或指纹变化的命令真跑，结论写回任务板并通知队长，由队长转派原实现成员返工。',
    order: 7,
    plugins,
  }
}

/**
 * 生成验证计划：逐条命令查台账，决定「引用绿记录」还是「真跑」。
 * 纯查台账，不执行任何命令。
 * @param {{ledger?: string, cwd?: string, commands: Array<string|{command: string, scope?: string|string[]}>, scope?: string|string[]}} options
 */
export function planVerification({ ledger, cwd = process.cwd(), commands, scope } = {}) {
  if (!Array.isArray(commands) || commands.length === 0) throw new Error('verification plan requires at least one command')
  return commands.map((raw, index) => {
    const spec = typeof raw === 'string' ? { command: raw } : (raw || {})
    const command = typeof spec.command === 'string' ? spec.command.trim() : ''
    if (!command) throw new Error('verification plan command must be a non-empty string')
    const cmdScope = spec.scope !== undefined ? spec.scope : scope
    const reuse = checkReuse({ ledger, cwd, command, scope: cmdScope })
    return {
      index,
      command,
      scope: cmdScope,
      action: reuse.reusable ? 'cite' : 'run',
      reusable: reuse.reusable,
      cited: reuse.reusable ? reuse.entry : null,
      currentFingerprint: reuse.currentFingerprint,
      git: reuse.git,
      ledger: reuse.ledger,
    }
  })
}

/** 默认命令执行器（shell 字符串，在 cwd 下运行；不抛异常，统一返回退出码与输出）。 */
export function executeShellCommand(command, { cwd = process.cwd(), timeoutMs = 300000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    exec(command, { cwd, timeout: timeoutMs, maxBuffer, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error && typeof error.code === 'number' ? error.code : (error ? 1 : 0)
      resolve({
        exitCode: code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        timedOut: Boolean(error && error.killed),
      })
    })
  })
}

/**
 * 按验证计划执行：命中绿记录的命令只引用、不调用 execute；其余真跑并立刻记台账（actor 默认 verifier）。
 * @param {{ledger?: string, cwd?: string, task?: string|null, commands: Array<string|{command: string, scope?: string|string[]}>, scope?: string|string[], execute?: Function, actor?: string, timeoutMs?: number}} options
 */
export async function runVerification({ ledger, cwd = process.cwd(), task = null, commands, scope, execute, actor = 'verifier', timeoutMs } = {}) {
  const plan = planVerification({ ledger, cwd, commands, scope })
  const run = typeof execute === 'function' ? execute : (command) => executeShellCommand(command, { cwd, timeoutMs })
  const results = []
  for (const item of plan) {
    if (item.action === 'cite') {
      results.push({ ...item, ran: false, exitCode: 0, entry: item.cited })
      continue
    }
    let exitCode = 1
    let output = {}
    try {
      const out = (await run(item.command, item)) || {}
      exitCode = Number.isFinite(out.exitCode) ? out.exitCode : (out.error ? 1 : 0)
      output = { stdout: out.stdout ?? '', stderr: out.stderr ?? '', timedOut: Boolean(out.timedOut) }
    } catch (error) {
      exitCode = typeof error?.code === 'number' ? error.code : 1
      output = { stdout: '', stderr: error instanceof Error ? error.message : String(error), timedOut: false }
    }
    const entry = recordEntry({ ledger, cwd, task, command: item.command, exitCode, scope: item.scope, actor })
    results.push({ ...item, ran: true, exitCode, entry, ...output })
  }
  return { plan, results }
}

function tailText(text, max = 400) {
  const clean = String(text ?? '').replace(/\r/g, '').trim()
  if (clean.length <= max) return clean
  return '…' + clean.slice(clean.length - max)
}

function fingerprintOf(item) {
  return item.entry?.fingerprint || item.currentFingerprint || ''
}

/**
 * 生成「Verifier 结论」markdown 块（替换旧结论由 upsertVerifierVerdict 负责）。
 * @param {{taskId?: string|null, results?: Array<object>, issues?: Array<{severity?: string, summary: string, expected?: string, actual?: string, evidence?: string, command?: string}>, notes?: string}} options
 */
export function buildVerifierVerdict({ taskId = null, results = [], issues = [], notes = '' } = {}) {
  const allIssues = Array.isArray(issues) ? [...issues] : []
  for (const item of results) {
    if (item.exitCode !== 0 && !allIssues.some((issue) => issue.command === item.command)) {
      allIssues.push({
        severity: 'P1',
        summary: `独立验证命令失败（退出码 ${item.exitCode}）`,
        evidence: `命令：\`${item.command}\`；退出码：${item.exitCode}`,
        command: item.command,
      })
    }
  }
  const passed = allIssues.length === 0
  const cited = results.filter((item) => !item.ran)
  const ran = results.filter((item) => item.ran)
  const lines = []
  lines.push(`${VERIFIER_VERDICT_MARKER}：${passed ? '通过' : `不通过（发现 ${allIssues.length} 个问题，退回原实现成员返工）`}`)
  if (taskId) lines.push(`- 验证任务：${taskId}`)
  lines.push(`- 引用绿记录（台账指纹命中，未重跑）：${cited.length} 条`)
  for (const item of cited) {
    const entry = item.entry || item.cited || {}
    lines.push(`  - \`${item.command}\` — exit ${item.exitCode} — 指纹 \`${fingerprintOf(item)}\` — 台账 \`${entry.id || 'unknown'}\`${entry.actor ? `（原执行者：${entry.actor}）` : ''}`)
  }
  lines.push(`- 真跑验证（无绿记录或指纹已变）：${ran.length} 条`)
  for (const item of ran) {
    const entry = item.entry || {}
    const out = tailText(item.stderr) || tailText(item.stdout)
    lines.push(`  - \`${item.command}\` — exit ${item.exitCode} — 指纹 \`${fingerprintOf(item)}\` — 台账 \`${entry.id || 'unknown'}\`${out ? ` — 输出：${out.replace(/\n/g, ' ⏎ ')}` : ''}`)
  }
  lines.push(`- 问题清单：${passed ? '无' : ''}`)
  if (!passed) {
    allIssues.forEach((issue, i) => {
      const severity = issue.severity || 'P1'
      const parts = [`${i + 1}. [${severity}] ${issue.summary}`]
      if (issue.expected !== undefined || issue.actual !== undefined) parts.push(`期望 ${issue.expected ?? '（未写）'} / 实际 ${issue.actual ?? '（未写）'}`)
      if (issue.evidence) parts.push(`证据：${issue.evidence}`)
      if (issue.command) parts.push(`复现命令：\`${issue.command}\``)
      lines.push(`  ${parts.join('；')}`)
    })
  }
  if (notes) lines.push(`- 备注：${notes}`)
  return lines.join('\n')
}

/** 幂等写入结论块：已有旧「Verifier 结论」则替换，否则追加到描述末尾。 */
export function upsertVerifierVerdict(description, verdictBlock) {
  const text = typeof description === 'string' ? description : ''
  const block = String(verdictBlock ?? '').trim()
  const at = text.indexOf(VERIFIER_VERDICT_MARKER)
  const base = (at >= 0 ? text.slice(0, at) : text).replace(/\s+$/, '')
  return `${base}${base ? '\n\n' : ''}${block}\n`
}

/** 生成 team_task_update 的 edit 载荷（写回任务描述时用，带当前 revision 做 CAS）。 */
export function buildTaskVerdictUpdate(task, verdictBlock) {
  if (!task || typeof task !== 'object' || !task.id) throw new Error('verdict update requires a task with id')
  return {
    task_id: task.id,
    action: 'edit',
    expected_revision: task.revision,
    description: upsertVerifierVerdict(task.description, verdictBlock),
  }
}
