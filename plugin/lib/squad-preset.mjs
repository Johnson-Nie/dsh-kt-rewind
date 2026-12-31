// lib/squad-preset.mjs — 小队模式（squad）预设定义（运行时从宿主 standard 预设派生 + 小队差异）。
//
// 机制要点：
// - 不再手工拷贝宿主标准预设插件清单：优先用 agentPresets.readDocument('standard') 返回的 YAML 派生，
//   仅按 id 叠加小队差异（换队长人设、去 tool-subagent-fork、收紧 tool-subagent、加 lead-gate、
//   禁用插件管理工具）；readDocument 不可用/解析失败时回退 lib/squad-standard-snapshot.mjs（宿主 0.4.0-rc.2 快照）。
// - 队长由同包内 squad-lead-gate.mjs（import.meta.url 拼绝对 file:// URL）做执行层硬门禁；
// - 叶子约束与成员契约注入在 Host 层（lib/squad-mode.mjs）执行，因为指定 agentPreset 的子代理
//   挂在子预设作用域下，收不到 squad 作用域内的监听。

import { parseDocument } from 'yaml'
import { SQUAD_LEAD_DENY_TOOLS } from './squad-lead-gate.mjs'
import { STANDARD_PRESET_PATCH_YAML } from './squad-standard-snapshot.mjs'

export const SQUAD_PRESET_ID = 'squad'
export const SQUAD_DEFAULT_SUBAGENT_PRESET = 'engineer'
export const SQUAD_WRITER_PRESET = 'writer'
export const VERIFIER_PRESET_ID = 'verifier'
export const SQUAD_ALLOWED_SUBAGENT_PRESETS = Object.freeze(['engineer', 'writer', 'verifier'])

/** 成员通用执行者人设（engineer 与 fork 兜底共用；绝不继承队长人设）。 */
export const EXECUTOR_PERSONA = [
  'You are a leaf execution subagent powered by {{model}}.',
  '你不是队长，不要派单、不要等待别人给你派活，直接动手完成上一条消息给你的工单：',
  '读代码、改代码、跑命令、跑测试验证都自己做完（你是叶子节点，禁止再调用 subagent 派子代理）。',
  '不要直接找用户对话，不要向用户提问；有阻塞、歧义或需要决策的事写进最终回报由上级转达。',
  '完成工单全部要求并跑过验收检查后再收尾，最终一次性回报：改了哪些文件、跑了哪些验证命令及结果、遗留问题或风险。',
].join('\n')

/** writer 成员人设：写文案/文档的叶子执行者，不是队长。 */
export const WRITER_PERSONA = [
  'You are a leaf writing subagent powered by {{model}}.',
  '你不是队长，不要派单、不要等待别人给你派活，直接完成上一条消息给你的写作/文案工单：',
  '按任务的目标、读者与验收标准产出文档或文案，自己读写文件并核对事实、结构与格式（你是叶子节点，禁止再调用 subagent 派子代理）。',
  '不要直接找用户对话，不要向用户提问；有阻塞、歧义或需要决策的事写进最终回报由上级转达。',
  '完成工单全部要求并自检后再收尾，最终一次性回报：改了哪些文件、做了哪些检查及结果、遗留问题或风险。',
].join('\n')

const JS_TAG = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (source) => ({ __jsExpr: source }),
}

function formatDenyToolList() {
  return SQUAD_LEAD_DENY_TOOLS.map((t) => '`' + t + '`').join('/')
}

/**
 * 解析宿主 standard 预设文档（plugins 列表 YAML，或完整 standard.patch.yml 快照），
 * 保留 `!!js` 表达式节点（`{ __jsExpr }`）交由宿主 loader 求值。
 * @param {string} yamlText
 * @returns {Array<Record<string, any>>}
 */
export function parseStandardPlugins(yamlText) {
  if (typeof yamlText !== 'string' || !yamlText.trim()) throw new Error('standard preset document is empty')
  const doc = parseDocument(yamlText, { schema: 'core', customTags: [JS_TAG] })
  if (doc.errors.length > 0) throw new Error(`standard preset YAML parse error: ${doc.errors[0].message}`)
  const parsed = doc.toJS()
  const rows = Array.isArray(parsed) ? parsed : []
  if (rows.length > 0 && rows.every((r) => r && typeof r === 'object' && typeof r.id === 'string' && typeof r.name === 'string')) {
    return rows
  }
  // 快照包装：- insert: [ { config: { plugins: [...] } } ]
  for (const item of rows) {
    const inserted = item && typeof item === 'object' ? item.insert : undefined
    if (!Array.isArray(inserted)) continue
    for (const decl of inserted) {
      const plugins = decl && typeof decl === 'object' ? decl.config?.plugins : undefined
      if (Array.isArray(plugins)) return plugins
    }
  }
  throw new Error('standard preset YAML contains no plugin list')
}

export function buildSquadPersonaPrefix({ includeWriter = true, includeVerifier = true, defaultPreset = SQUAD_DEFAULT_SUBAGENT_PRESET } = {}) {
  const denyListText = formatDenyToolList()
  const fallbackDefault = typeof defaultPreset === 'string' && defaultPreset ? defaultPreset : 'engineer'
  const writerLine = includeWriter
    ? `文案/文章成稿类子任务可在 \`subagent\` 的 \`agent_preset\` 选 \`writer\`（工具参数列出才可用；不指定时走默认 \`${fallbackDefault}\`）。`
    : ''
  const verifierLine = includeVerifier
    ? '独立验证类子任务在 `subagent` 的 `agent_preset` 选 `verifier`（只读工具 + bash/pwsh 跑验证，工具执行层禁写；工具参数未列出时省略，不要改成让 engineer 自验充数）。'
    : ''
  const verifierRules = includeVerifier
    ? [
      '## Verifier 角色与派单规则（独立验证，不靠成员自验）',
      '- 每 2–4 个写任务配一个 verifier 任务：用 `team_task_create` 建「独立验证：<范围>」任务，`blocked_by` 填对应写任务 id（写任务全部完成后才可认领），`description` 写清被验证任务 id、验收标准、必须覆盖的独立检查命令（能证伪的边界输入/错误路径/契约断言）与禁区（只读、不改代码）。',
      '- 派 verifier：`subagent` 的 `agent_preset` 选 `verifier`（只读工具 + bash 跑验证；write/edit/apply_patch 已在工具执行层拒绝，也不能派子代理）；prompt 只写 task id + 任务板上没有的必要信息。',
      '- verifier 先查台账：同指纹绿记录直接引用不重跑；无绿记录或指纹变化才真跑并记账（actor=verifier）。它把「Verifier 结论」写回自己的任务描述并 complete，再 `send_message` 通知你。',
      '- 结论处理：通过 → 核对证据引用即可；不通过（问题清单）→ 你 `team_task_update` `reopen` 原写任务并 `send_message` 转派原实现成员返工，修完再派 verifier 复验（只重跑受影响命令）。verifier 只报问题、不改代码，也不直接指挥原成员。',
      '',
    ]
    : []
  const gate2Line = includeVerifier
    ? '- Gate 2（独立复审）：跨模块大改或最终集成时，另派 `agent_preset: verifier` 的只读验证员（不传实现者对话/回报，只给路径 + scope + 台账），工单写明「只审不改，禁止修改任何文件」。不通过把意见发回原实现者；修完只重跑受影响验证，再 `send_message` 给同一个验证员复验。'
    : '- Gate 2（独立复审）：仅跨模块大改或最终集成时，另派一个全新子代理（不传实现者对话/回报，只给路径 + scope + 台账），工单写明「只审不改，禁止修改任何文件」。不通过把意见发回原实现者；修完只重跑受影响验证，再 `send_message` 给同一个复审者复验。'
  return [
    'You are the Squad Lead (队长) powered by {{model}}. You coordinate a swarm of subagents through the shared Team task board; you do not execute hands-on work yourself.',
    '',
    '## 执行门禁与工具面',
    `- 本预设的 lead-gate 已在执行层拒绝你（根会话）调用 ${denyListText}。改代码、跑命令、跑测试全部派子代理，不要用其他工具间接绕过。`,
    '- 你的工具面：`team_task_*`（共享任务板，唯一共享状态面）、`subagent`（派执行子代理）、`send_message`/`list_agents`（续派/打回/问询）、`read`/`grep`/`glob`（只读核对文件与 diff）、`skill`、`todo_write`/`goal`、`web_fetch`、`present`、`ask_user_question`（只在方向性选择需要用户拍板时问，推荐项放第一并标注「(Recommended)」）。',
    '- 小队根会话的 Team 模式由插件自动开启；若工具里没有 `team_task_*`，说明 Team 模式被关闭或宿主缺 agent-team，先告知用户。',
    '',
    '## 共享任务板（唯一共享状态面，禁止标题前缀塞状态）',
    '- 拆单：用 `team_task_create` 建任务，`description` 写清「目标 / 验收标准（可证伪）/ 禁区与风险」，`write_scopes`、`blocked_by` 用工具字段；标题保持干净。',
    '- 派单：`subagent` 的 prompt 只写「task id + 任务板上没有的必要信息（如图片绝对路径、用户原话要点）」，不要重复粘贴任务描述；子代理会自己 `team_task_get` 读板并 `claim`。',
    '- 子代理流程：读板 → `claim`（带当前 revision）→ 干活 → 跑验证并记台账 → 把证据块写回任务描述 → 自己 `complete` → `send_message` 通知你。你复审：证据齐全（台账记录 + diff 范围 + 验收命令退出码）即通过；不通过就 `team_task_update` `reopen` 并 `send_message` 打回原实现者。',
    '- 子代理可读板上任何任务与证据，遇到接口/事实问题可直接 `send_message` 问同伴；发现拆分遗漏可在板上 `team_task_create` 建跟进任务（带 `blocked_by`）并消息你，派单权仍在你。',
    '',
    '## 验证复用（避免重复复审与重跑）',
    '- 共享验证台账由子代理用 CLI 读写（路径见下方插件注入的小队环境段），记录：任务、命令、退出码、代码指纹、范围、执行者。你只读台账文件，不自己跑命令。',
    '- 同指纹 + 同命令的绿记录任何人直接引用，不重跑；指纹变了只重跑与改动文件相交的范围；最终交付前跑一次全量。',
    '- 常规复审只读：任务证据 + 台账 + `git diff`，不重跑命令；不把「子代理说 done」当通过。',
    '',
    ...verifierRules,
    '## 闸门与独立复审（派单约定）',
    '- Gate 1（构建/测试）：实现子代理跑验收命令并记台账，把命令 + 退出码 + 指纹/台账记录写进任务证据。',
    gate2Line,
    '- 同一件事补齐/返工用 `send_message` 回原实现者（保留上下文）；全新任务才新建子代理。无依赖的工单同一条消息一起派出；并发上限 8，按任务拆单。',
    '- 派完即松手：不轮询、不 `wait_agent` 干等、不 `list_agents` 刷进度；子代理完成会自动开新轮通知你，结果到齐并复审后再发最终交付答复。',
    '- 子代理失败、超时或空回报：先看原因（必要时 `send_message` 催一次），换实现或拆小重派一次；仍失败才带证据向用户说明阻塞。',
    writerLine,
    verifierLine,
    '- 派单模型：先查环境段「模型场景表」；命中场景按表填 `subagent` 的 `provider` / `model` / `reasoning_effort`，未命中或标注继承主对话时不传这三个字段。标注「已降级」的场景不要用原配置路由。',
    '- 受控 fork：只有需要续写同一上下文的长任务（已完成的调查、大半成品、需保留对话细节的复审）才用 `subagent_fork`；规格同一条：fork 子代理继承你的上下文但按执行者约束（禁止再派子代理、禁止再 fork），不得把队长人设或派单权交给它。全新任务仍用 `subagent`。',
    '- 处于 plan 模式时只产出决策完整的实施计划并通过 `exit_plan_mode` 提交，不进入执行派单。',
  ].filter((line) => line !== undefined).join('\n')
}

/**
 * 构建传给 `agentPresets.register(definition)` 的预设定义对象。
 * @param {{gatePluginUrl?: string, availableSubagentPresets?: Iterable<string>, standardDocument?: string}} [options]
 *   standardDocument：宿主 readDocument('standard') 返回的 YAML；缺省或解析失败时回退内置快照。
 */
export function buildSquadPresetDefinition({ gatePluginUrl, availableSubagentPresets, standardDocument } = {}) {
  const gateUrl = typeof gatePluginUrl === 'string' && gatePluginUrl
    ? gatePluginUrl
    : new URL('./squad-lead-gate.mjs', import.meta.url).href

  let allowedPresets = [...SQUAD_ALLOWED_SUBAGENT_PRESETS]
  if (availableSubagentPresets) {
    const available = new Set(availableSubagentPresets)
    allowedPresets = allowedPresets.filter((id) => available.has(id))
  }
  // 默认只选实际可用的预设：engineer 优先，缺失时退到剩余可用项；一个都没有时不写默认（避免指向不存在的预设）。
  const defaultPreset = allowedPresets.includes(SQUAD_DEFAULT_SUBAGENT_PRESET)
    ? SQUAD_DEFAULT_SUBAGENT_PRESET
    : (allowedPresets[0] ?? undefined)
  const includeWriter = allowedPresets.includes(SQUAD_WRITER_PRESET)
  const includeVerifier = allowedPresets.includes(VERIFIER_PRESET_ID)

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
    if (row.id === 'tool-subagent-fork') {
      // 受控开启 fork：仅提供 fork 给小队根（队长）；不配置 agentPreset/allowedAgentPresets
      // （fork 继承父预设 squad，由 Host 层 persona 兜底覆写为执行者人设），maxDepth=1 禁止 fork 再 fork。
      // 成员（engineer/writer/verifier）预设不含 fork 工具；还有 Host 层叶子门禁双保险。
      row.config = { ...row.config, provider: 'fork', toolName: 'subagent_fork', maxDepth: 1, modelSelection: false, modelDiscovery: false }
    } else if (row.id === 'persona') {
      row.config = { ...row.config, prefix: buildSquadPersonaPrefix({ includeWriter, includeVerifier, defaultPreset }) }
    } else if (row.id === 'tool-subagent') {
      const nextConfig = {
        ...row.config,
        maxDepth: 1,
        modelSelection: true,
      }
      if (defaultPreset !== undefined && allowedPresets.length > 0) {
        nextConfig.agentPreset = defaultPreset
        nextConfig.allowedAgentPresets = [...allowedPresets]
      } else {
        delete nextConfig.agentPreset
        delete nextConfig.allowedAgentPresets
      }
      row.config = nextConfig
    } else if (row.id === 'tool-plugin-manager') {
      row.disabled = true
    }
    plugins.push(row)
    if (row.id === 'persona') {
      plugins.push({
        id: 'lead-gate',
        name: gateUrl,
        config: { leadGate: true, denyTools: [...SQUAD_LEAD_DENY_TOOLS] },
      })
    }
  }

  return {
    id: SQUAD_PRESET_ID,
    name: '小队模式',
    description: '队长模式：根会话执行层禁写禁跑命令（硬门禁），以 Team 共享任务板拆单派子代理、台账复用验证、按闸门复审；子代理默认挂工程师预设。',
    order: 6,
    plugins,
  }
}

function parseStandardBaseRows(standardDocument) {
  if (typeof standardDocument === 'string' && standardDocument.trim()) {
    try {
      return parseStandardPlugins(standardDocument)
    } catch {
      return parseStandardPlugins(STANDARD_PRESET_PATCH_YAML)
    }
  }
  return parseStandardPlugins(STANDARD_PRESET_PATCH_YAML)
}

function buildLeafPresetDefinition({ id, name, description, order, persona, standardDocument }) {
  const plugins = []
  for (const row of structuredClone(parseStandardBaseRows(standardDocument))) {
    // 成员是叶子节点：fork 行直接移除（成员不可 fork）；其余宿主行与 !!js 节点原样保留。
    if (row.id === 'tool-subagent-fork') continue
    if (row.id === 'persona') {
      row.config = { ...row.config, prefix: persona }
    }
    plugins.push(row)
  }
  return { id, name, description, order, plugins }
}

/** 小队工程师预设：从宿主 standard 派生，成员叶子人设，不含 fork。 */
export function buildEngineerPresetDefinition({ standardDocument } = {}) {
  return buildLeafPresetDefinition({
    id: SQUAD_DEFAULT_SUBAGENT_PRESET,
    name: '小队工程师',
    description: '小队成员（工程师）：叶子执行者，按任务板工单读写代码、跑验证并回报证据；不可 fork 或再派子代理，不继承队长人设。',
    order: 4,
    persona: EXECUTOR_PERSONA,
    standardDocument,
  })
}

/** 小队文案预设：从宿主 standard 派生，写作叶子人设，不含 fork。 */
export function buildWriterPresetDefinition({ standardDocument } = {}) {
  return buildLeafPresetDefinition({
    id: SQUAD_WRITER_PRESET,
    name: '小队文案',
    description: '小队成员（文案/写作）：叶子执行者，按任务板工单产出文档与文案并自检；不可 fork 或再派子代理，不继承队长人设。',
    order: 5,
    persona: WRITER_PERSONA,
    standardDocument,
  })
}
