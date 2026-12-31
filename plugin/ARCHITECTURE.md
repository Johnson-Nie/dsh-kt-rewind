# 架构 · KT Rewind（dsh-kt-rewind）

纯插件：宿主半跑在 DSH 宿主 Node 进程（Cordis），客户端半跑在 Web 壳；不改 app.asar。

## 宿主半（index.mjs + lib/）

- `lib/constants.mjs` / `lib/settings-schema.mjs` / `lib/errors.mjs` / `lib/compat.mjs`：常量、Config schema、结构化错误、宿主版本声明与运行时版本门。
- `lib/domain.mjs`：存储域 `kt_rewind` 的 `checkpoints` 表与短号水位。
- `lib/checkpoints.mjs` / `lib/truncation-plan.mjs` / `lib/replay.mjs`：检查点文本与短号规划；surface replace 区间规划（回退、删除单条 `planDelete`、删除整轮 `planDeleteTurn`、最后一条用户消息判定 `isLastRealUserMessage`）；undo 的结构化重放计划。
- `lib/gate.mjs`：空闲检查（未闭合 turn/step 拒绝）与确认门（userQuestions / approval）。
- `lib/archive.mjs`：回退/压缩归档 zstd blob + 索引 + 保留上限。
- `lib/projection.mjs`：session projection `kt-rewind` → `{version:1, hidden:[…], handoff?:{to,title,seq,time,open}}`。
- `lib/wire.mjs` / `lib/remote.mjs`：Typert Remote 服务 `ktRewind`（13 个方法，strict codec）与客户端描述符一一对应；用量回显走既有 `tidyCall` 的 `contextUsageGet` op，不改线协议。
- `lib/compaction.mjs`：压缩规划与摘要提示词纯函数（按 `compactKeepTokens` token 预算与安全边界选择 `planCompact` 切点、按完整轮次组/工具对原子单位分批 `groupEventsIntoSummaryBatches`、工具输出 `<untrusted_tool_result>` 不可信包裹与隐形字符清洗后的原文序列化 `serializeEventsForSummary`、唯一 7 段模板提示词 `buildCompactionPrompt`、`<compacted-summary>` 包装与证据检索 `searchEvidence`）。
- `lib/compaction-host.mjs`：共享进度摘要内核 `runProgressSummary`（手动 `/kt-rewind compact` 与引擎接管共用；不传 `tools`/`toolHistory`，按 token 预算分批增量合并、空增量短路，统一 7 段骨架校验；拒绝 `max-tokens` 截断与半截摘要）；唯一公共模型调用器 `callSummaryModelOnce` 与统一错误分级 `classifySummaryFailure`（压缩与交接各自解析 selection 后共用，统一 abort/超时/finish/tool-call/usage/骨架校验）；读取包内压缩指南。
- `lib/trajectory.mjs`（A′）：唯一结构化轨迹投影 `projectTrajectory` 与四个受众渲染视图——压缩证据视图 `renderEvidenceView`（强制 `〔seq:N〕` + `kt_recall` + `<untrusted_tool_result>`）、交接对话视图 `renderDialogueView`、交接降级节选 `renderFallbackExcerpt`（有效正文密度优先 + 尾部保留，不产生空壳助手行）、父上下文摘录 `renderParentView`（`[parent seq:N]`）；A′ 出口统一 `sanitizeUntrustedText` + 密钥全局脱敏 + 不可信工具结果 PII 脱敏，并导出交接与压缩共用的唯一 7 段骨架 `SUMMARY_SECTION_HEADINGS` / `SUMMARY_SPEC_TEXT`。
- `lib/preserve-blocks.mjs`：纯函数构造独立于摘要模型的「用户硬规则原话区」（focus + 首条真实用户消息 + 显式行首 `必须保留：/MUST KEEP:` 的真实用户消息 + 有效压缩/交接文档 `<user-hard-rules>` 原块与 meta `ruleSeqs` 回源；全部整条完整带入，不做预算省略/裁切）与机械实时清单（`<read-files>`/`<modified-files>`、未完成团队任务 `<active-tasks>`），以及压缩文档元数据注释 `kt-rewind-meta` 的编解码；生成文档识别与显式标记判定复用 `lib/generated-docs.mjs`。
- `lib/precompact.mjs`：自动压缩后台预写草稿管理器（纯内存 `Map`，不写会话事件/归档；会话 `epoch` 版本号、在跑流中断、精确 `shadowedSeqs` 匹配复用、回退/删除/撤销后的冷静期直至下一次现场压缩成功）与 C′ 可观测性层三路机械计量预警（步数 / 图片 `attachment.bytes` / token 占比，零额外模型调用，同一 surface 推进点复用 token 计量）。
- `lib/compaction-engine.mjs`：通过 Cordis `reflect.store` / registry / `ctx.get` 枚举各作用域的原生 `BasicCompactionEngine` 并周期补挂，包装 `summarize()`（开关 `compactReplaceNative` 控制，关闭时原样还原；开启时把 `input.messages` 映射回连续 surface 区间后调共享内核或预写草稿，再经 `buildDocument` 拼接硬规则与机械块后返回给宿主）与 `config` 动态 getter（`compactThresholdTokens` 绝对阈值优先，其次 `compactThresholdPercent` 1–99 调整 `thresholdRatio`，静默 `16384` headroom 截断回显；0/卸载恢复）。`agent/pre-step` 独立按 `autoPruneToolResults` 执行工具裁剪（按历史 shadow 事件错开区间）并触发后台预写检查。
- `lib/preservation.mjs`：压缩摘要标记识别与保留提示相关兼容纯函数。
- `lib/tool-prune.mjs`：日常工具输出清理——由 `autoPruneToolResults` 独立控制（与 `compactReplaceNative` 解耦）。不依赖真实用户轮次（根会话、只有 `agent-message` 的子代理会话、超长单回合都清理）：在最近一个压缩摘要边界之后，最新一步（最近一个 `assistant/message` 之后）的工具结果无条件保留；更早的旧工具输出保护 `min(toolPruneKeepTokens, 模型窗口×10%)` token，超出部分攒够 `toolPruneMinPruneTokens` 才批量清理；协作/派单与 `skill` 工具豁免且不占保护额度；整条将旧结果正文替换为带 `kt_recall` 指引的占位符并保留工具参数，`toolPruneKeepRecent` 作为最大条数上限。写入走 `compaction/prune` 影子价格 + `tool/result` replace，原日志不改。
- `lib/handoff.mjs`：交接纯函数与兼容 adapter（经 A′ 投影派生对话记录与结构化降级节选、脱敏、唯一 7 段摘要提示词、首条消息拼装与字节上限、标题）。
- `lib/handoff-host.mjs`：经 `callSummaryModelOnce` 调用交接默认模型（`agentDefaultModel.currentSelection()` 保守路由不变），骨架不合规/瞬时故障一次有界重试（总等待 ≤55s，取消/鉴权配置错误不重试），失败仍交付 A′ 结构化降级节选并把统一分级类别写入仅日志插件记录 `plugin:kt-rewind/handoff-summary-failure`；新建同 workspace 会话（create/rename/prompt，支持原生图片块与磁盘图片路径兜底）、`kt_handoff` 工具执行体、向来源会话追加仅日志插件记录 `plugin:kt-rewind/handoff`。
- `lib/handoff-draft.mjs`：交接摘要结果缓存与可选后台预写（纯内存；按当前可见 surface seq 指纹匹配，提交时生成一次并复用已生成结果；`handoffPrebuild` 与 `handoffDialogPrebuild` 均默认 false，分别独立控制回合结束预写与弹窗打开预写；surface 变化或回退删除时作废）。
- `lib/tidy.mjs` / `lib/tidy-store.mjs` / `lib/go-cli.mjs` / `lib/tidy-host.mjs` / `lib/trash-titles.mjs`：整理策略与计划、状态/审计/回收站落盘、Go CLI 调用与 JS 兜底、官方归档/软删护栏/自动检查；`tidyGet` 只读标题缓存，回收站标题走持久缓存（`tidy/trash-titles-cache.json`，按 mtime/size 校验）与独立的 `titles` op，不阻塞快照。
- `lib/context-guard.mjs`：Context Guard——收编全局 MCP（`dsh-mcp-client`）为按对话按需挂载，`auto/keep/ask` 三态、`minTools` 门槛、触发词词边界匹配、`kt_load_mcp_tools` 加载、闲置卸载与 Figma 回写兼容；`<dataDir>/context-guard.json` 保存配置。
- `lib/squad-mode.mjs`：Squad Mode 预设注入与 Host 层约束控制器——通过 `ctx.inject(['agentPresets'])` 调用官方 `agentPresets.register`：先依据 `readDocument('standard')`（不可用/解析失败时回退 `squad-standard-snapshot.mjs`）派生并注册宿主缺失的 `engineer` / `writer` / `verifier` 辅助子预设（宿主已有同名非 broken 预设沿用不覆盖；某个辅助预设注册失败则告警且不列入白名单/默认；全部不可用时不注册 `squad` 并说明原因），再把实际可用的辅助预设名单传给 `squad` 并最后注册（`squadModeEnabled` 开关支持 `settings/document-updated` 热改，关闭 kt-rewind 时全部注册同步注销）；注册后异步 `resolve` 诊断所有已注册定义的 `broken` 并告警。`agent/created` 监听器为 `async` 并返回 Promise：同步注册状态目录/环境段后 `await teams.setEnabled(agent, true)`（宿主 `serial('agent/created')` 会等待），确保首轮系统提示与工具面就绪；缺 `agentTeams`/开启失败时 `logWarn` 具体原因并在根会话系统提示注入 `squad:team-warning` 可见警告段。Host 层 `tools/pre-execute` 全局监听执行小队后代叶子约束（沿 `parentSession` 链识别 `agentPreset === 'squad'` 祖先，禁止其再调 `subagent`），并对队长根会话的 `subagent`/`subagent_fork` 做 Team 就绪门禁：缺 `agentTeams`、`isEnabled(agent) !== true` 或 `team_task_*` 工具不可见时一律拒绝并提示在当前 profile 启用 agent-team；就绪时保留受控 fork。全部小队后代（无论 preset）注入 `squad:member` 共享协作契约段（任务板 claim/证据/complete、台账 CLI 用法、peer 消息、跟进任务），意外继承 `squad` persona 的非根子代理仍覆写执行者人设；`verifier` 根会话同样等待 Team 开启。
- `lib/squad-preset.mjs`：Squad Mode 预设构建器——从宿主 `standard` 预设 YAML 派生（`parseStandardPlugins` 保留 `!!js` 表达式节点），叠加小队差异：替换队长 persona（共享任务板为唯一状态面、验证台账复用、Gate 1/Gate 2 闸门与独立复审规则）、去掉 `tool-subagent-fork`、`tool-subagent` 收紧为 `maxDepth: 1` 且默认/`allowedAgentPresets` 只指向实际可用的子预设（engineer 优先，缺失回退首个可用项）、`tool-plugin-manager` 禁用、插入 `lead-gate` 行；同时导出叶子成员预设构造器 `buildEngineerPresetDefinition` / `buildWriterPresetDefinition`（成员人设 `EXECUTOR_PERSONA` / `WRITER_PERSONA`，不含 fork 行，保留宿主 `!!js` 行）供 fresh profile 派生注册。引用 `squad-lead-gate.mjs` 导出的 `SQUAD_LEAD_DENY_TOOLS` 单一常量，门禁插件 `name` 以 `import.meta.url` 拼绝对 `file://` URL。
- `lib/squad-state.mjs` / `lib/squad-ledger.mjs` / `lib/squad-ledger-cli.mjs`：小队状态目录与共享验证台账——状态目录在工作区外（`<dataDir>/squad/<rootSessionId>/ledger.jsonl`），保留最近 30 个且不超过 14 天（插件初始化/根会话创建时清理）；台账 CLI 安装为 `<dataDir>/bin/kt-squad`（`fingerprint`/`record`/`check`/`list`），代码指纹 git 仓库取 HEAD + `git diff HEAD --binary` 哈希 + 未跟踪文件哈希，非 git 回退按 scope 前缀文件内容哈希；同指纹同命令的绿记录任何人直接引用不重跑。
- `lib/director-recovery.mjs`：导演模式（director-v2）现场恢复卡——按工具参数/工作目录绑定活跃项目，从 `.short-drama/director/compiled.lock.json`、`registry.json`、`jobs/*.json` 与 `.short-drama/production/{jobs,runs,confirmations,executions}` 只读生成恢复卡；注册 `systemPrompt` 动态段 `director:live-state-card`（每次模型调用前重建）并在 `compaction/end` 后延时追加去重持久消息；状态在 `<dataDir>/director-recovery/`。`directorRecoveryEnabled` 默认 true，无活跃导演项目时不注入。
- `lib/squad-lead-gate.mjs`：Squad Mode 队长执行门禁插件（作为预设插件行被 DSH Loader 加载，单一职责）——导出 `SQUAD_LEAD_DENY_TOOLS` 常量与 `isRootLead`，在 `tools/pre-execute` 实时拦截 `composedPreset === 'squad'` 根队长调用 `bash`/`pwsh`/`write`/`edit`/`apply_patch`/`cua_run_code`（切走预设自动失效，不传染子代理）。
- `index.mjs`：Cordis 入口——自动检查点、`/kt-rewind` 命令、`/kt-handoff`（与 `/kt-rewind handoff` 共用）、`kt_handoff` / `kt_recall` / `kt_load_mcp_tools` 工具注册（`ctx.inject(['tools'])`）、原生压缩接管钩子、Remote 挂载、`tidyCall` 的 `contextGuardGet` / `contextGuardAction` 分派、自动整理定时器（unref）、Squad Mode 挂载（`createSquadMode` + `ctx.effect` 注销，独立 try/catch 失败隔离）。

## 客户端半（client/index.js）

无构建步骤，`window.__ModuleLoader__.load`；React 由壳层提供。注册：底部工具现状胶囊（`conversation.composer.dock`）、消息行动作（`conversation.chat.user-actions` / `assistant-actions`）、自定义会话节点（`kt-rewind-marker` 分隔线）、composer overlay（DOM/CSS 隐藏旧行 + 降级自检 + 交接自动打开 + Context Guard 非阻塞确认横幅）、侧栏会话右键菜单（交接/保护/归档/移入回收站）、设置页 `settings.section`「对话整理」标签（智能压缩 / 会话整理 / 回收站 / 上下文守护）。`REWIND_INVOCATIONS` 必须与 `lib/wire.mjs` 一致。

## 数据

- DSH 存储域 `kt_rewind`：检查点。
- `<dataDir>`（默认 `~/.dsh/kt-rewind`；`DSH_HOME` 优先级见 `lib/archive.mjs`）：`archive/`、`tidy/`、`trash/`、`bin/`、`context-guard.json`、`director-recovery/`（`session-roots.json`、`appended-compactions.json`）。

## Go（../vacuum/）

`kt-rewind-vacuum`：离线日志引擎 `inspect` / `vacuum`（物理截断日志尾部，先备份、锁检查、原子重写）+ 整理批处理 `tidy-scan` / `tidy-purge-trash`。插件绝不调用 `vacuum` 主命令；只对整理扫描/回收站清理做可选加速。
