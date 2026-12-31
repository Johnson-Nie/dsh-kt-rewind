# 缺陷台账（dsh-context-rewind）

> 缺陷台账是缺陷与关闭证据的**唯一来源**；复审流程见 [REVIEW-PROCESS.md](./REVIEW-PROCESS.md)。
> 基线：`d1beeda`（2026-12-31）。本文件只追加/更新，不删除历史证据；状态与证据的修改必须与事实同步。

## 严重级与状态口径

| 严重级 | 定义 | 验收要求 |
|---|---|---|
| S1 | 核心能力失效、规则/数据丢失、主路径永不触发等阻断性缺陷 | 必须清零：`closed` 且带「先失败后通过」证据 |
| S2 | 功能错位、跨模块不一致、可复现的次主路径缺陷、发布工具必失败 | 必须清零：`closed` 且带「先失败后通过」证据 |
| S3 | 遗留/收尾项（近似行为、版本发布、文档与 CHANGELOG 收口） | 必须登记 owner 与具体期限；不得出现「忽略」「不修」类结论；逾期未关默认阻塞封版 |

状态流转：`open`（待修）→ `in_progress`（修复中）→ `verifying`（owner 已交证据，待独立复验）→ `closed`（复验通过）。
复发时 `reopen` 同一 ID 并追加证据，不新建重复条目。

## 台账

| ID | 严重级(S1-S3) | 根因族 | 现象与复现 | 修复负责人 | 复现测试 | 状态 | 关闭证据 |
|---|---|---|---|---|---|---|---|
| DEF-01 | S1 | 阈值策略多份副本（无单一来源） | 预写触发线高于宿主真实触发线：默认 `W=128000` 时宿主真实触发线 `floor(min(W×ratio, W−O−headroom)) = 58464`，预写侧自算拿到 `102400`，最早 `76800` 才启动（`trigger−lead`），后台预写永不触发（matt 复审必须修项）。复现：跨模块不变量测试在修复前失败。 | lead | `plugin/test/precompact-trigger-policy.test.mjs`（native/percent/tokens × 窗口矩阵，断言预写启动线 < 宿主真实触发线） | closed | 修复 commit：b461d45（基于 d1beeda）｜复现测试 plugin/test/precompact-trigger-policy.test.mjs｜修复前：node --test 该文件 → FAIL（SyntaxError：缺少导出 prewriteLeadTokens；matt 探针 native W=128000 宿主真实触发线 58464，预写 102400、最早 76800 才启动）｜修复后：同命令 → PASS 10/10（含 native/percent/tokens × 窗口矩阵不变量）｜验收：cd plugin && npm run verify → PASS（单测 581 / 集成 7 / 客户端 62，lint 0）｜执行人 lead 2026-12-31 23:15 |
| DEF-02 | S1 | 保留块字符串拼接 + 行级去重（缺结构化规则模型） | 硬规则/MUST-KEEP/pinned 靠字符串拼接与行级去重承接：链式压缩/交接 5 轮反复重复、膨胀（逐层多出「- 」列表符、漏出半个标签、多行规则与 focus 重复、旧摘要回源顺序重复）、丢块（交接成功路径丢 `<user-hard-rules>`）；旧摘要 `ruleSeqs` 缺失时按行拆散多行规则。复现：多行规则 + 带「- 」列表符规则 + 重复 focus + focus/首条真实用户消息/显式「必须保留：/MUST KEEP:」标记/旧 `ruleSeqs` 回源，连续 2~5 次压缩或交接链。 | hardrules | `plugin/test/hardrules-idempotence.test.mjs`（每条规则文本恰好出现一次、不丢、不多列表符/半截标签、块可再次识别，`compact(compact(x))` 等价） | closed | 修复 commit：b461d45（基于 d1beeda）｜复现测试 plugin/test/hardrules-idempotence.test.mjs｜修复前：node --test 该文件 → FAIL 0/11（多行规则被拆条、列表符叠加、focus 嵌套标记、ruleSeqs 链不稳定、pinned 污染）｜修复后：同命令 → PASS 11/11｜独立复验：matt 增量复审 PASS（基线 d1beeda 回灌重跑，2026-12-31 23:14）｜验收：cd plugin && npm run verify → PASS（单测 581 / 集成 7 / 客户端 62，lint 0）｜执行人 hardrules 2026-12-31 23:10 |
| DEF-03 | S2 | 预写草稿缓存 key 缺模型/配置维度 | 预写草稿缓存 key 维度不全（`surfaceKey` 只看节点数:lastSeq，`modelKey` 仅部分判断，未纳入 provider/model/配置）：切换模型后复用旧模型草稿，且残留旧模型 override 隐患。复现：同一 surface 先以模型 A 生成预写草稿，再切模型 B 触发预写，断言不复用 A 草稿。 | lead | `plugin/test/precompact-trigger-policy.test.mjs`（切模型后旧草稿不被复用用例）+ `plugin/test/precompact.test.mjs` 回归 | closed | 修复 commit：b461d45（基于 d1beeda）｜复现测试 plugin/test/precompact-trigger-policy.test.mjs（缓存键 2 项：换模型/换批次/换窗口后旧草稿不命中）｜修复前：新测试随文件导入失败（缺导出）；旧实现仅比 modelKey，换批次/窗口会误用旧草稿｜修复后：同命令 → PASS 10/10；precompact.test.mjs 回归全过｜验收：cd plugin && npm run verify → PASS（单测 581 / 集成 7 / 客户端 62，lint 0）｜执行人 lead 2026-12-31 23:15 |
| DEF-04 | S2 | 设置页阈值展示状态多处派生（缺单一 view-model） | 设置页绝对 token 阈值/百分比/原生三模式下的主读数、滑块、快捷档位、占位符、提示文案、保存中状态与截断回显各算各的：绝对阈值下大字仍显示 80%、原生默认档位点击无效、极小窗口显示 undefined token、阈值 0 或留空提示与实际行为不一致；5 轮补丁未闭环。复现：`{native, percent, tokens} × {W=8000 极小, 16384, 32000, 128000, 1M} × {截断/未截断} × {busy}` 矩阵。 | settings-ui | `plugin/client/threshold-view.test.mjs`（矩阵内不得出现 undefined/NaN；绝对阈值下大字显示绝对数值；档位点击行为符合语义；百分比被 headroom 截断时显示真实生效阈值） | closed | 修复 commit：b461d45（基于 d1beeda）｜复现测试 plugin/client/threshold-view.test.mjs｜修复前：按旧逻辑数据运行 → FAIL 0/10（绝对阈值大字仍 80%、原生默认档位无效、极小窗口 undefined token、0/留空提示不一致等）｜修复后：node --test plugin/client/threshold-view.test.mjs → PASS 10/10；独立复验：matt 增量复审 PASS（2026-12-31 23:14）；npm run test:client → PASS 62/62｜验收：cd plugin && npm run verify → PASS（单测 581 / 集成 7 / 客户端 62，lint 0）｜执行人 settings-ui 2026-12-31 23:05 |
| DEF-05 | S2 | compat-watch 发布流水线缺离线端到端验证 | 发布工具（`watch.mjs` / `lib.mjs`）只经静态审查：旧宿主版本断言必失败、候选跨区间上界与「禁止改测试」规则冲突、自动适配漏提交新文件（含 untracked）、`dshVersions` 白名单未随新宿主同步。复现：离线夹具真实调用升级/校验路径（假插件仓 + 固定旧/新宿主包），覆盖旧宿主回归、跨区间上界、自动适配提交（含新增文件）、白名单同步四类用例。 | compat-watch | `scripts/compat-watch/e2e.test.mjs`（离线、可重复、<60s，并接入 CI） | closed | 修复 commit：b461d45（基于 d1beeda）｜复现测试 scripts/compat-watch/e2e.test.mjs（离线 bare 远端 + 假插件仓 + 固定旧/新宿主夹具）｜修复前：e2e → FAIL（跨区间候选首次 verify 前未扩区间必失败；删除/改弱既有断言可假装成功发布；失败报告缺可操作结论）｜修复后：node --test scripts/compat-watch/lib.test.mjs scripts/compat-watch/e2e.test.mjs → PASS 17/17（e2e 4/4，约 7s）｜CI：.github/workflows/ci.yml 已加 Compat watch tests 步骤｜验收：cd plugin && npm run verify → PASS（单测 581 / 集成 7 / 客户端 62，lint 0）｜执行人 compat-watch 2026-12-31 23:12 |
| DEF-06 | S3 | 会话标识近似：用量取最近创建会话而非当前会话 | 设置页「用量」由 `readContextUsage()`（`plugin/index.mjs`）取 `liveSessions.at(-1)`（最近创建的会话）；多会话并存时回显的可能不是当前会话的用量/窗口/阈值。复现：同时打开两个会话，在较早会话打开设置页，回显来自后创建的会话。本轮若未彻底按当前会话 id 收口，即保留为本条遗留。 | lead（期限：2027-01-02，本轮封版前） | 待补：多会话用量单测（两会话并存，断言按当前 `sessionId` 返回） | closed | 修复 commit：b461d45（基于 d1beeda）｜修复：readContextUsage 优先显式 sessionId，其次最近产生 session/event 的会话，最后才回退列表末尾；compactSettingsGet 与 contextUsageGet 共用｜复现测试 plugin/test/context-usage-active-session.test.mjs（在复现前实测 FAIL 2/3：旧会话刚发消息仍返回后创建会话 7000/32000，期望 50000/128000）｜修复后 PASS 3/3｜验收：cd plugin && npm run verify → PASS（单测 584 / 集成 7 / 客户端 62，lint 0）｜执行人 lead 2026-12-31 23:22 |
| DEF-07 | S3 | 版本与发布未收口 | `plugin/package.json` 版本仍为 `0.4.9`，本轮修复未 bump 版本号、未发 npm。复现：`node -p "require('./plugin/package.json').version"` → `0.4.9`；`npm view dsh-kt-rewind version` 仍为旧版本。 | lead（期限：2027-01-02，本轮封版前） | 核对命令：`cd plugin && npm run verify`；`node -p "require('./plugin/package.json').version"`；发布后 `npm view dsh-kt-rewind version` | open | 待补：bump 后版本号、verify 通过记录、`npm publish` 输出与 `npm view` 核对结果（含执行人、时间） |
| DEF-08 | S3 | 文档/CHANGELOG 未收口 | `plugin/CHANGELOG.md` 仅有 Unreleased 段，未形成对应新版本的发布段落；`README.md`/`HANDOFF.md` 的版本号、验收命令与完成事项尚未按本轮修复收口。复现：审阅 `plugin/CHANGELOG.md` 头部与 `README.md`/`HANDOFF.md`，DEF-01~05 的修复没有对应版本记录。 | lead（期限：2027-01-02，本轮封版前） | 文档核对（无代码单测）：`plugin/CHANGELOG.md` 新版本段落 + `README.md`/`HANDOFF.md` 与本轮事实一致 | open | 待补：CHANGELOG 新版本段落与 commit、README/HANDOFF 收口核对输出（含执行人、时间） |
| DEF-09 | S2 | 宿主合成节点 anchorSeq 小数偏移未归到归属事件（隐藏判定漏合成节点） | 测试会话 `session-2c6b2bdb`：删除单条助手回复（seq77）后，`turn-process` 节点 anchorSeq=76.9（controlAnchorSeq−0.1）落在隐藏区间外，界面残留空的「已完成，用时2秒」卡片；「回退到此」保留用户消息 seq88 时，被移除回复 seq90 的 `turn-process`（89.9）因 89.9<startSeq=90 被「保留同轮更早节点」规则误留，同样残留空卡片；中断补全 assistant(−0.9)/tool-result(−0.8) 同类隐患 | lead | `plugin/test/client-hidden.test.mjs`（新增 3 例） | closed | 修复 commit：da9cbe0（基于 3bdedbc）｜修复：`owningAnchorSeq()` 把负偏移合成节点映射到 ceil(anchor)、正偏移 turn-tail/turn-max-tokens 映射到 floor(anchor) 后再判隐藏与「同轮保留」比较｜修复前：`node --test plugin/test/client-hidden.test.mjs` → FAIL 3/11（回退到此/删除单条助手/负偏移合成子节点）｜修复后：同命令 → PASS 11/11；`npm run test:client` 62/62｜验收：`cd plugin && npm run verify` → PASS（单测 587 / 集成 7 / 客户端 62，lint 0）｜执行人 lead 2027-01-01 00:05 |
| DEF-10 | S2 | turn-tail 尾巴节点（操作栏/用量）不随被删助手回复隐藏 | 测试会话 `session-2c6b2bdb`：删除单条助手回复（seq125）后正文与「已完成」卡已隐藏，但同轮 `turn-tail`（anchorSeq=127.1，回合尾操作栏：复制/点赞/分享+用量 43.6K tok 00:09）仍在界面残留成孤立空工具条 | lead | `plugin/test/client-hidden.test.mjs`（新增 1 例 4 断言） | closed | 修复 commit：dc6d5ed（基于 82938fd）｜修复：`computeHiddenNodeKeys` 末尾按轮判定，同轮无任何可见助手侧节点（assistant-step/工具过程/报错卡等）时把 turn-tail 一并加入隐藏；仅删用户消息且回复仍可见时不误隐藏｜修复前：`node --test plugin/test/client-hidden.test.mjs` → FAIL 1/12（回复已删除后操作栏残留）｜修复后：同命令 → PASS 12/12；`npm run test:client` 62/62｜验收：`cd plugin && npm run verify` → PASS（单测 588 / 集成 7 / 客户端 62，lint 0）｜执行人 lead 2027-01-01 00:15 |

## 关闭证据规范

S1/S2 条目只有同时满足以下三条才能置为 `closed`：

1. **先失败**：复现测试在修复前的代码上运行并失败，贴出命令、失败用例名与断言输出摘要；
2. **后通过**：同一测试在修复后运行通过，贴出命令与通过计数；
3. **验收全过**：`cd plugin && npm run verify` 全过（单测、集成、客户端、lint 0 警告）；涉及 compat-watch 或 Go 引擎的增量另附对应测试输出。

证据不得写「应已通过」「本地试过」「已核对」；必须能由复审员用同一 commit 重跑复现。最小格式：

```text
条目：DEF-xx
修复 commit：<hash>
复现测试：<path>
修复前：<命令> → FAIL（失败用例/断言摘要）
修复后：<命令> → PASS（通过数）
验收：cd plugin && npm run verify → PASS（单测 x / 集成 y / 客户端 z，lint 0）
执行人：<owner>    时间：<YYYY-MM-DD HH:mm>
```

## 新发现入账规则

- 复审、自审、用户反馈、CI 产生的任何发现，先在本表新增条目（DEF-09 起递增编号），八列字段必填，再建修复任务；未入账的发现不作为验收依据，也不得「顺带修」。
- 同一根因合并为一条；一条根因的多个现象写在同一「现象与复现」单元格内。
- S3 也必须写 owner 与具体期限（`YYYY-MM-DD`），不允许出现「忽略」「不修」「后续再说」这类无 owner/无期限的记录。

## 基线记录

| 基线 | commit | 日期 | 复审范围 | 结论 |
|---|---|---|---|---|
| B0 | d1beeda | 2026-12-31 | 首次建档：全量初审（唯一一次全量基线） | FAIL：S1×2（DEF-01、DEF-02）、S2×3（DEF-03、DEF-04、DEF-05）；S3×3（DEF-06~08）已登记 owner/期限 |
| B1 | b461d45（基于 d1beeda） | 2026-12-31 | 增量复审（matt，范围 d1beeda..工作区） | PASS：DEF-01~05 关闭证据成立，无新增 S1/S2；DEF-06 随后修复并 verify 584/7/62 全过，随 b461d45 提交，六条均已 closed；DEF-07/08 仍 open |
| B2 | da9cbe0（基于 3bdedbc） | 2027-01-01 | 单条缺陷复验：DEF-09（客户端隐藏判定） | PASS：修复前新增 3 例 FAIL，修复后 client-hidden 11/11、verify 587/7/62、lint 0；DEF-01~06/09 closed，DEF-07/08 open |
| B3 | dc6d5ed（基于 82938fd） | 2027-01-01 | 单条缺陷复验：DEF-10（删除单条后 turn-tail 操作栏残留） | PASS：修复前新增用例 FAIL 1/12，修复后 client-hidden 12/12、verify 588/7/62、lint 0；DEF-01~06/09/10 closed，DEF-07/08 open |
