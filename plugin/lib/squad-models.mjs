// lib/squad-models.mjs — 小队模型场景表（settings 配置 → 派单模型参数 → 白名单校验与降级明示）。
//
// settings `squadModelScenarios` 是 JSON 字符串：任务类型 → { provider, model, reasoning_effort?, description? }。
// 队长派单时按场景给 `subagent` 填 provider/model/reasoning_effort；未命中或已降级的场景不传模型参数（继承主对话）。
// 白名单来自 Host 的 `subagentModelSelection.allowedRoutes()`（由 subagentModelSync 实时同步 allowedModels）。
// 工具参数不可在 pre-execute 中改写，因此白名单外路由由门禁拒绝并附「自动降级为继承主对话」的明确指示，由队长按提示重发。

/** 内置场景名与默认说明；settings 可覆盖说明或追加新场景。 */
export const BUILTIN_SQUAD_MODEL_SCENARIOS = Object.freeze([
  Object.freeze({ name: 'verify', hint: '验证 / 独立复审 / 回归检查（建议强模型）' }),
  Object.freeze({ name: 'batch', hint: '批量机械改动 / 整理（建议便宜模型）' }),
])

/** 合法 reasoning_effort 值（与 Host ReasoningEffortId 的常用档位一致；其它值由 Host 预检拒绝）。 */
export const REASONING_EFFORT_VALUES = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 解析 settings 里的场景表（JSON 字符串或已解析对象）。
 * 无效条目进入 issues 并跳过；解析失败时 entries 为空。
 * @param {unknown} raw
 * @returns {{ entries: Record<string, {provider: string, model: string, reasoning_effort?: string, description?: string}>, issues: string[] }}
 */
export function parseSquadModelScenarios(raw) {
  /** @type {Record<string, any>} */
  const entries = {}
  const issues = []
  if (raw === undefined || raw === null || raw === '') return { entries, issues }
  let value = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch (error) {
      issues.push(`squadModelScenarios 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
      return { entries, issues }
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    issues.push('squadModelScenarios 必须是「场景名 → {provider, model, reasoning_effort?}」的 JSON 对象')
    return { entries, issues }
  }
  const seen = new Map()
  for (const [rawKey, rawEntry] of Object.entries(value)) {
    const key = rawKey.trim()
    if (!key) {
      issues.push('squadModelScenarios 含空场景名，已忽略')
      continue
    }
    if (seen.has(key.toLowerCase())) {
      issues.push(`squadModelScenarios 场景名「${key}」重复（大小写不敏感），已忽略后一项`)
      continue
    }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      issues.push(`squadModelScenarios 场景「${key}」必须是对象 {provider, model, reasoning_effort?}，已忽略`)
      continue
    }
    const provider = typeof rawEntry.provider === 'string' ? rawEntry.provider.trim() : ''
    const model = typeof rawEntry.model === 'string' ? rawEntry.model.trim() : ''
    if (!provider || !model) {
      issues.push(`squadModelScenarios 场景「${key}」缺少 provider 或 model，已忽略`)
      continue
    }
    const rawEffort = rawEntry.reasoning_effort ?? rawEntry.reasoningEffort ?? rawEntry.effort
    let effort
    if (rawEffort !== undefined && rawEffort !== null && rawEffort !== '') {
      if (typeof rawEffort !== 'string' || !REASONING_EFFORT_VALUES.includes(rawEffort.trim())) {
        issues.push(`squadModelScenarios 场景「${key}」的 reasoning_effort=${JSON.stringify(rawEffort)} 不在 ${REASONING_EFFORT_VALUES.join('|')}，已忽略该场景`)
        continue
      }
      effort = rawEffort.trim()
    }
    seen.set(key.toLowerCase(), key)
    entries[key] = {
      provider,
      model,
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(nonEmptyString(rawEntry.description) ? { description: rawEntry.description.trim() } : {}),
    }
  }
  return { entries, issues }
}

/** 读取 Host 侧当前模型白名单；服务缺失或未启用返回 undefined。 */
export function readAllowedModelRoutes(ctx) {
  try {
    const selection = ctx?.get?.('subagentModelSelection')
    if (!selection || typeof selection.allowedRoutes !== 'function') return undefined
    const routes = selection.allowedRoutes()
    return Array.isArray(routes) ? routes.map((r) => ({ provider: r.provider, model: r.model })) : undefined
  } catch {
    return undefined
  }
}

/** 读取 Host 默认子代理路由；服务缺失返回 undefined。 */
export function readDefaultModelRoute(ctx) {
  try {
    const selection = ctx?.get?.('subagentModelSelection')
    if (!selection || typeof selection.defaultRoute !== 'function') return undefined
    const route = selection.defaultRoute()
    return route ? { provider: route.provider, model: route.model } : undefined
  } catch {
    return undefined
  }
}

function sameRoute(a, b) {
  return Boolean(a && b && a.provider === b.provider && a.model === b.model)
}

function routeAllowed(route, { allowedRoutes, parentSelection } = {}) {
  if (Array.isArray(allowedRoutes)) return allowedRoutes.some((r) => sameRoute(r, route))
  // 白名单未启用：Host 只允许与父对话同路由的显式选择；父路由未知时保守视为不允许。
  return sameRoute(route, parentSelection)
}

function formatAllowedList(allowedRoutes) {
  return Array.isArray(allowedRoutes) && allowedRoutes.length > 0
    ? allowedRoutes.map((r) => `${r.provider}/${r.model}`).join('、')
    : ''
}

/**
 * 解析某个场景的派单模型参数，白名单外自动降级为「不传模型参数（继承主对话）并明示」。
 * @param {string} scenarioName
 * @param {unknown} rawConfig - settings 原始值（JSON 字符串或对象）。
 * @param {{allowedRoutes?: Array<{provider: string, model: string}>, parentSelection?: {provider: string, model: string}}} [options]
 */
export function resolveScenarioDelegation(scenarioName, rawConfig, options = {}) {
  const { entries, issues } = parseSquadModelScenarios(rawConfig)
  const name = String(scenarioName ?? '').trim()
  const key = Object.keys(entries).find((k) => k.toLowerCase() === name.toLowerCase())
  if (!key) return { matched: false, scenario: name, args: null, downgraded: false, notice: '', issues }
  const entry = entries[key]
  const route = { provider: entry.provider, model: entry.model }
  if (routeAllowed(route, options)) {
    const args = {
      provider: entry.provider,
      model: entry.model,
      ...(entry.reasoning_effort ? { reasoning_effort: entry.reasoning_effort } : {}),
    }
    return { matched: true, scenario: key, args, downgraded: false, notice: '', issues }
  }
  const allowList = formatAllowedList(options.allowedRoutes)
  const notice = `场景「${key}」配置的 ${entry.provider}/${entry.model} 不在允许的模型白名单内，已自动降级为继承主对话（不传模型参数）。`
    + (allowList ? `白名单可用路由：${allowList}。` : '当前未启用子代理模型白名单（或与父路由不一致），显式选择不被允许。')
  return {
    matched: true,
    scenario: key,
    configuredArgs: { provider: entry.provider, model: entry.model, ...(entry.reasoning_effort ? { reasoning_effort: entry.reasoning_effort } : {}) },
    args: {},
    downgraded: true,
    notice,
    issues,
  }
}

/**
 * 构建注入队长系统提示的「模型场景表」段落。未配置场景时也列出内置场景与配置方法。
 * @param {unknown} rawConfig
 * @param {{allowedRoutes?: Array<{provider: string, model: string}>, parentSelection?: {provider: string, model: string}}} [options]
 * @returns {string}
 */
export function buildSquadModelScenariosText(rawConfig, options = {}) {
  const { entries, issues } = parseSquadModelScenarios(rawConfig)
  const lines = [
    '## 模型场景表（派单模型参数）',
    '- 派单前按任务类型查表：命中且未标注「已降级 / 继承主对话」时，在 `subagent` 参数里填 `provider`、`model`，有标注时再填 `reasoning_effort`；未命中或标注继承主对话时，三个字段都不传（继承主对话）。',
    '- 场景名来自设置 `squadModelScenarios`（JSON：场景名 → {provider, model, reasoning_effort?, description?}）。白名单外路由由 Host 自动降级为继承主对话，下表已标明的路由不要使用。',
  ]
  const seen = new Set()
  const ordered = [
    ...BUILTIN_SQUAD_MODEL_SCENARIOS.map((b) => ({ ...b })),
    ...Object.keys(entries).map((name) => ({ name, hint: entries[name].description || '自定义场景' })),
  ]
  for (const scenario of ordered) {
    if (seen.has(scenario.name.toLowerCase())) continue
    seen.add(scenario.name.toLowerCase())
    const key = Object.keys(entries).find((k) => k.toLowerCase() === scenario.name.toLowerCase())
    if (!key) {
      lines.push(`- ${scenario.name}（${scenario.hint}）：未配置 → 继承主对话（不传模型参数）。`)
      continue
    }
    const resolved = resolveScenarioDelegation(key, rawConfig, options)
    const entry = entries[key]
    const hint = entry.description || scenario.hint
    if (resolved.downgraded) {
      lines.push(`- ${key}（${hint}）：配置 ${entry.provider}/${entry.model}${entry.reasoning_effort ? `，reasoning_effort=${entry.reasoning_effort}` : ''} → 已降级为继承主对话（不传模型参数）。${resolved.notice}`)
    } else {
      lines.push(`- ${key}（${hint}）：→ provider=${entry.provider}，model=${entry.model}${entry.reasoning_effort ? `，reasoning_effort=${entry.reasoning_effort}` : ''}。`)
    }
  }
  for (const issue of [...issues, ...ordered.flatMap((s) => resolveScenarioDelegation(s.name, rawConfig, options).issues || [])]) {
    if (!lines.includes(`- ⚠ ${issue}`)) lines.push(`- ⚠ ${issue}`)
  }
  return lines.join('\n')
}

/**
 * 校验队长对 `subagent` 的模型参数：白名单外给出明确降级指令（pre-execute 不能改写参数，只能拒绝并指示重发）。
 * @param {Record<string, any>} args - 工具调用参数。
 * @param {{allowedRoutes?: Array<{provider: string, model: string}>, parentSelection?: {provider: string, model: string}}} [options]
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkSquadSubagentModelArgs(args, options = {}) {
  const a = args && typeof args === 'object' ? args : {}
  const provider = typeof a.provider === 'string' ? a.provider.trim() : ''
  const model = typeof a.model === 'string' ? a.model.trim() : ''
  const hasEffort = a.reasoning_effort !== undefined && a.reasoning_effort !== null && a.reasoning_effort !== ''
  if (!provider && !model && !hasEffort) return { ok: true }
  if ((!provider || !model) && !hasEffort) {
    return { ok: false, reason: '派单模型参数无效：`provider` 与 `model` 必须同时提供；请按模型场景表补齐两者，或三个字段都省略以继承主对话。' }
  }
  if (!provider || !model) {
    return { ok: false, reason: '派单模型参数无效：`provider`、`model`、`reasoning_effort` 必须同时提供或被省略；已自动降级为继承主对话，请省略这三个字段重新调用 `subagent`。' }
  }
  const route = { provider, model }
  if (routeAllowed(route, options)) return { ok: true }
  const allowList = formatAllowedList(options.allowedRoutes)
  return {
    ok: false,
    reason: `模型路由 ${provider}/${model} 不在当前子代理模型白名单内，已自动降级为继承主对话（不传模型参数）。`
      + (allowList ? `白名单可用路由：${allowList}。请改用白名单内路由。` : '当前未启用子代理模型白名单，显式选择仅允许与父对话相同路由。')
      + '请省略 `provider`/`model`/`reasoning_effort` 重新调用 `subagent`，或按「模型场景表」填允许的路由。',
  }
}

/** 场景名（大小写不敏感）是否在配置表中。 */
export function hasModelScenario(rawConfig, scenarioName) {
  const { entries } = parseSquadModelScenarios(rawConfig)
  return Object.keys(entries).some((k) => k.toLowerCase() === String(scenarioName ?? '').trim().toLowerCase())
}
