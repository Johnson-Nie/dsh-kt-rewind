---
status: accepted
---

# 压缩内核统一、硬规则原话独立与回退安全后台预写

KT Rewind 原先的手动压缩与引擎接管压缩各走一套摘要逻辑，靠固定 6 万字符切分、工具输出头 1200 尾 400 裁剪和 3000 字机械附录保底规则；多次压缩后旧摘要被反复转述导致用户分工规则软化，回退后也可能有误用旧摘要的风险。我们决定让手动压缩与引擎接管压缩共用同一个进度摘要内核（`runProgressSummary`），把「进度摘要」与「用户硬规则原话」在结构上彻底分离。

1. **切点与分批按结构与 token，不按字符下刀**：保留尾部 `compactKeepTokens`（默认 20,000 token）原文，切点只落在 `assistant/message` 或真实用户消息开头（绝不切在 `toolResult` 前、工具调用对保持完整），且存在最近真实用户输入时不越过它；唯一一个超长轮必须切开时采用 pi 式 turn-split（前半段用专用 prompt 写前缀小摘要接在保留原文前）。给摘要模型分批按完整轮次组原子打包（单批 `compactSummaryBatchTokens` 默认 80,000 token 且不超过模型窗口 40%），组内只按完整工具对原子拆分，不截断消息正文；超长单条工具输出整条（不截取片段）交给模型压成一句简短结论放进摘要素材（带原文 `seq` 回读指针）；模型调用失败或原文超过模型可用窗口时回退「未纳入、未读取」说明，绝不头尾裁切或伪造已读。
   **【已被新决策取代（2026-12-31）】** 上述 pi 式 turn-split 已废弃：用户拍板摘要处理只保留一种方向——移除 `turn-prefix` 三节模板与 `planCompact` 的 `turnSplit` 分支，`validateSummarySkeleton` 不再按 mode 分流，`executeSummaryKernel` 不再对前缀单独调用或拼接 `## Turn Context (split turn)`；统一为「尾部 `compactKeepTokens` 原文保留 + 唯一 7 段摘要骨架」。理由：处理分支过多容易引入问题，只保留一条路径可降低复杂度与出错面。代价：超长单轮的用户请求开头会进入 7 段摘要而非逐字原文保留，代码通过 `warning` / `warn` 显式提示可用 `/kt-rewind recall` 取回原文；第 2 条中的「6 节」标题清单亦按同一决策统一为 7 段（以 `plugin/docs/compaction-guide.md` 为准），其余条目继续有效。
2. **硬规则原话不进摘要模型，每次从当前有效上下文回源拼接**：摘要模型只写/增量合并 7 段进度摘要（Task Overview / Progress / 技术约束与决策 / Errors & Fixes / Active Context / Next Steps / Commitments & Constraints）；用户硬规则由代码取「本次 focus + 首条真实用户消息 + 显式行首 `必须保留：/MUST KEEP:` 的真实用户消息 + 仍挂在 surface 上的有效压缩文档/新交接文档里结构承接的 `<user-hard-rules>` 原块与 meta `ruleSeqs` 回源原话」，逐条规范化去重后**全部整条完整带入、不做预算省略、不裁切**；生成文档（旧摘要/交接首条）不被误当真实用户消息。项目规范与 AGENTS.md 不写进摘要，由系统注入机制持续保鲜。代码同时机械统计 `<read-files>`/`<modified-files>` 与未完成团队任务清单并随压缩元数据跨轮累积。
3. **为什么不依赖 KV cache 前缀重放**：源码核实 DSH `GenerateOptions` 不支持 `toolChoice`，传完整 `tools` 虽可复用缓存却会诱发摘要模型调用工具导致半截输出或回退原生；因此共享内核统一不传 `tools`/`toolHistory`，传 `sessionId` 与 `purpose: 'compaction'`，并拒绝任何 `max-tokens` 截断、报错或空摘要，绝不拿半截摘要覆盖旧摘要。
4. **后台预写只服务自动接管压缩且严格服从回退作废**：`precompactBackground` 默认开启，仅当 `compactReplaceNative` 开启时在接近宿主自动压缩阈值前提前在内存写进度摘要草稿（手动 `/kt-rewind compact` 永远现场算）。`rewindTo`、`deleteMessage`、`deleteTurn`、`undo` 及任何非 `tool/result` 的 surface 替换都会递增会话 `epoch`、中止在跑的后台流并清空草稿；其中回退/删除/撤销还会进入冷静期，直到下一次现场压缩成功完成才恢复预写。草稿只在 `shadowedSeqs` 与待压缩区间逐元素完全一致时复用，真正提交前仍走宿主维护锁/区间稳定性校验。

5. **【补充决策（2026-12-31）】三层职责分层（A′ 轨迹 / B 摘要内核 / C′ 可观测性）**：① 唯一 A′ 结构化轨迹投影 `plugin/lib/trajectory.mjs` 取代 4 套独立序列化器，向压缩证据视图、交接对话视图、交接降级节选与父上下文摘录提供同一份带 `seq`/`pointer`/`confidence` 与 `stats.droppedShellTurns` 的中间产物；纯 `tool-call` 的 assistant 轮次折叠为独立 `tool-call` entry，从数据结构上消除「助手：（调用工具 …）」空壳行，防注入与脱敏统一在 A′ 出口完成。② B 层唯一 7 段骨架与唯一模型调用器 `callSummaryModelOnce`（统一 abort/超时/finish/tool-call/usage/骨架校验与错误分级 `classifySummaryFailure`）由压缩与交接共用；交接废止 6 节中文 prompt，保留 `focus`/`title`/`来源会话 ID` 等元数据包装与保守模型路由，失败仍交付 A′ 结构化降级节选并做一次总等待 ≤55s 的有界重试，失败类别以白名单落盘为可忽略插件记录；压缩保持失败关闭、不重试。③ C′ 层三路机械计量预警（步数 / 图片 `attachment.bytes` / token 占比）与 `stats` 同属可观测性，零额外模型调用、不影响摘要结构。理由：同源轨迹与单一内核消除分支漂移和空壳行；代价：历史归档兼容视图与三个旧导出 adapter 仍需保留签名与 `〔seq:N〕` 回读格式。

## Considered Options

- **固定 6 万字符切字符串分段**：实现最简单，但会在任意一句话或关键证据中间切开，已否决。
- **工具输出统一砍头 1200 尾 400 后一次摘要**：压缩请求小，但摘要模型看不到关键中间日志与报错，且参数截断会丢掉文件路径/命令，已否决。
- **3000 字机械保留附录封顶**：试图用固定字数框兜底规则，超过就截断或挤掉后面的规则，且二次转述仍会软化，已否决。
- **硬规则也交由模型按 UPDATE 模板合并**：比纯自由重写稳定，但本质上仍是二手转述，多次压缩仍有渐进漂移风险，故否决并改为代码回源重抽原话。
- **Cline basic 式全部用户 prompt 永久原文保留且冻结旧压缩块**：最抗漂移但上下文会随压缩次数线性膨胀，违背压缩收敛目标，故只借鉴其「最近一轮用户输入不被压掉」和「规则回源原话」思想。
