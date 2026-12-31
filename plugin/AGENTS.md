# AGENTS.md · dsh-kt-rewind

开发上下文与约定（当前状态摘要见仓库根 `../HANDOFF.md`，规格见 `../docs/SPEC.md`，文档口径与单一来源规则见 `../CONTRIBUTING.md`）。

- 语言：代码/标识符/命令用英文，文档与界面文案用简体中文；压缩指南 `docs/compaction-guide.md`、压缩输出要求与模型上下文中的 `COMPACT_PREAMBLE` 为英文提示词资产（例外）。
- 边界：插件自身只操作对话消息、界面显示与插件自有数据目录，不改工作区文件/git、不做 fork、不改 DSH app.asar。两类受控例外：(1) 用户主动把 `subagentModelSync` 设为 `mirror` 或 `prune-only`（默认 `off`）后，Host 侧同步器经宿主 `settings.mutate` 写 `subagent-model-selection-settings.allowedModels`（持久化到 profile patch；关闭/卸载不自动恢复原手工白名单，详见 `docs/subagent-model-sync.md`），不碰工作区/git；(2) 仅小队模式（根会话使用 `squad` 预设）：写任务（`write_scopes` 非空且为 git 工作区）在 `team_task_create` 后由 `lib/squad-worktree.mjs` 创建临时分支 `squad/<taskId>` 与隔离 worktree，成员改动在 worktree 提交，队长可 `git merge --no-ff` 合回、冲突时 `git merge --abort`（保留 worktree/分支上的改动），或丢弃并清理 worktree/分支；只读任务不建，非 git 工作区降级为 `write_scopes` 软约束且不做 git 操作。仅队长受控开放 `subagent_fork`（maxDepth=1，成员仍禁用）；普通模式不创建 worktree/分支、不改 git，也不开放受控 fork。
- 日志只追加：回退/删除/撤回通过 `session.append('user/message', …, {surfaceOp:{op:'replace',startSeq,endSeq}, sourceEventSeqs})` 遮蔽，永不覆盖 surface 节点 0；撤销用 `lib/replay.mjs` 在新 turn 内结构化重放归档事件。
- Remote 契约：`lib/wire.mjs` 与 `client/index.js` 的 `REWIND_INVOCATIONS` 必须逐项一致（测试 `test/remote.test.mjs` 校验）。
- 可选服务（storageDomain/sessionProjections/tools/sessionController/workspaceRegistry/sessionPersistence/sessionQuery/agentDefaultModel/llm）通过 `ctx.get(...)` 或 `ctx.inject` 使用，缺失要优雅降级或返回结构化错误。
- 宿主版本口径：运行时白名单只写在 `lib/compat.mjs` 的 `SUPPORTED_DSH_VERSIONS` / `SUPPORTED_DSH_RANGE`；面向用户的已验证宿主列表只维护在 `docs/compatibility.md`（由 `scripts/compat-watch` 收尾时同步）。升级并验证后再加，其它文档只链接，不复制清单。
- 测试：`npm test`、`npm run test:integration`、`node --test client/*.test.mjs`；Go：`cd ../vacuum && go test ./...`。新增行为先加测试。
- 不自动 commit。提交前缀 `feat:` / `fix:` / `refactor:` / `ui:` / `config:`。
