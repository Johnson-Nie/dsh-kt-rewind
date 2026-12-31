# 插件市场收录材料

对外定位：KT Rewind 是上下文窗口管理插件（主动压缩接管、硬规则保留、原始证据召回、对话交接、小队协作），插件自身只管理模型可见上下文，不碰工作区文件与 git；唯一受控例外是小队模式：git 工作区的写任务用隔离 worktree 与临时 `squad/<taskId>` 分支隔离并由队长合并/中止/清理，仅队长可受控 `subagent_fork`（成员与普通模式不会），普通模式与只读任务不建 worktree、不改 git；不是 SiriLee/dsh-rewind 式的工作区文件恢复工具（worktree 只隔离写任务并合回改动，不提供文件快照/恢复）。市场文案统一用这句或同义句。

- `data/plugins/Johnson-Nie__dsh-kt-rewind--plugin.yml`：提交给 `awesome-dsh-plugin/awesome-dsh-plugin` 的条目文件（复制到对方仓库同名路径，开 PR）。
- 仓库要求：公开 GitHub 仓库创建满 1 天、`dsh.bundle` manifest（本仓库 `plugin/package.json` 已声明）、加 `dsh-plugin` topic、npm 已发布版本。
- 本仓库 `Johnson-Nie/dsh-kt-rewind` 创建时间：2026-12-22 03:41 UTC，已满足满 1 天要求。
- npm：`dsh-kt-rewind@latest`（当前版本以 `plugin/package.json` 为准，发布历史见 `plugin/CHANGELOG.md`，本文不写死版本号）；上游合并并发布目录后，索引 `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json` 会收录。
