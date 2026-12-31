// lib/squad-verifier-gate.mjs — 小队独立验证员（verifier）执行门禁插件（作为 preset 插件行由 DSH Loader 独立加载）。
//
// 职责单一：在工具执行层拒绝 verifier 调用写工具（write / edit / apply_patch 等）。
// 第二道防线：verifier preset 的 tool-fs 行已设 write:false, edit:false（写工具根本不注册）；
// 这里再按 composedPreset === 'verifier' 拦截 tools/pre-execute，即使宿主其他插件仍注册了
// apply_patch 之类写工具、或模型试图调用未暴露的工具名，也会在运行前被拒绝。
// 只读工具与 bash/pwsh（跑验证命令）放行。

export const name = 'squad-verifier-gate'

/** verifier 禁用的写工具（单一事实源：门禁 config、preset 文案、测试共用）。 */
export const SQUAD_VERIFIER_DENY_TOOLS = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'cua_run_code',
  'subagent',
  'subagent_fork',
])

function currentPresetId(ctx, agent) {
  try {
    const presets = ctx.get('agentPresets')
    return presets && typeof presets.composedPreset === 'function'
      ? presets.composedPreset(agent.ctx)
      : undefined
  } catch {
    return undefined
  }
}

export function verifierDenyReason(toolName) {
  return [
    `Verifier 只读门禁：独立验证员禁止调用 ${toolName}（已在工具执行层拦截，重试或换其他写工具也会继续报错）。`,
    '你只负责独立验证：用只读工具读代码与任务板，用 bash/pwsh 运行验证命令并记台账；',
    '发现问题把「问题清单 + 证据 + 复现命令」写回自己的任务描述，通知队长，由队长转派原实现成员返工。不要直接改代码、测试或配置，也不要派子代理。',
  ].join(' ')
}

export function apply(ctx, config = {}) {
  const gateEnabled = config.verifierGate !== false
  const denyTools = new Set(
    Array.isArray(config.denyTools) && config.denyTools.length > 0
      ? config.denyTools
      : SQUAD_VERIFIER_DENY_TOOLS,
  )
  if (!gateEnabled) return

  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      const agent = exec?.agent
      if (!agent) return next()
      if (currentPresetId(ctx, agent) === 'verifier' && denyTools.has(exec.name)) {
        return { kind: 'deny', reason: verifierDenyReason(exec.name) }
      }
    } catch (error) {
      ctx.logger?.warn?.(`squad-verifier-gate: pre-execute check failed: ${String(error)}`)
    }
    return next()
  })
}

export default { name, apply }
