# KT Rewind · Context Window Management (dsh-kt-rewind)

Context window management for DeepSeek Harness (DSH): in-place rewind and deletion, compaction takeover, conversation handoff, and old-session tidy. Not file recovery: unlike SiriLee/dsh-rewind-style workspace file restore, it manages only model-visible context — proactive compaction takeover, hard-rule preservation, evidence recall, squad collaboration. The plugin itself never touches workspace files, git, or host code; the only host-config exception is explicitly enabling `subagentModelSync`. The sole controlled workspace/git exception is squad mode — write tasks in a git workspace use an isolated worktree on a temporary branch that the lead merges or cleans up, and only the squad lead may use controlled `subagent_fork` (members and normal mode cannot). See the boundary note under Configuration.

## Install & upgrade

See [Install & upgrade](README.md#安装与升级) — the single place where install/upgrade commands are maintained.

## Quick start

1. Run `/kt-rewind` to list checkpoints (one per user message), then `/kt-rewind <short>` to rewind before that message. A confirmation dialog shows the affected range.
2. Hover a message row for icon actions: withdraw & resend, retry this turn, delete turn, delete message, rewind to here. Right-click a conversation in the sidebar to hand off, protect, archive, or move to trash.
3. Run `/kt-rewind undo` to restore the last rewind, deletion, or withdrawal.

Rewinds and deletions hide content from the model context and UI; original events stay in the append-only log and remain hidden across reloads/restarts. Clearing archives makes those operations non-undoable. Actions are rejected while the session is generating or running tools.

## Commands & entry points

| Entry | Action |
|---|---|
| `/kt-rewind` / `/kt-rewind <short>` | List checkpoints / rewind before a checkpoint |
| `/kt-rewind undo` | Undo the last rewind, deletion, or withdrawal |
| `/kt-rewind compact [focus]` | Generate a handoff compaction document replacing earlier history (keeps the latest 2 turns verbatim) |
| `/kt-rewind recall <seq\|keyword>` | Retrieve original evidence hidden by rewind or compaction |
| `/kt-rewind handoff [focus]` (`/kt-handoff`) | Hand off to a new session in the same workspace |
| `/kt-rewind tidy …` | Preview, archive, trash, protect, and clean up old conversations |
| `/kt-rewind archive list` / `clear [--all]` | List / clear archives |
| `/kt-rewind selfcheck` | Compatibility selfcheck |
| Message row icons / sidebar right-click | Withdraw & resend, retry this turn, delete turn/message, rewind to here; hand off, protect, archive, move to trash |
| Tools `kt_handoff` / `kt_recall` / `kt_load_mcp_tools` | Hand off, evidence retrieval, on-demand MCP loading |

## Configuration

**Settings → "对话整理" (Conversation Tidy)**: 智能压缩 (KT handoff compaction engine, trigger percentage or absolute token threshold, usage readback with offloaded-image count, preservation document), 会话整理 (archive/trash policies), 回收站 (trash), 上下文守护 (on-demand MCP loading). Changes apply immediately; restart DSH after first install or upgrade.

Compaction uses a 7-section handoff summary skeleton and an absolute threshold resolved against the active session's context window; when the configured threshold exceeds the safe headroom cap, the settings page echoes the effective value. Tool outputs in summaries and parent-session excerpts are sanitized as untrusted text, and `agent/pre-step` emits step-count, image-byte, and token-ratio warnings with no extra model calls.

`subagentModelSync` defaults to `off` (Settings → "对话整理" → "智能压缩" → "子 agent 模型授权"). Setting `mirror` or `prune-only` widens the models available to subagents and persists the allowlist to the profile patch; disabling sync or uninstalling does not restore the previous manual list. See [subagent model sync](docs/subagent-model-sync.md).

Boundary: the plugin itself touches only conversation messages, UI state, and its own data directory — no workspace files, git, or host code. `subagentModelSync` is the only host-config exception: when you explicitly set it to `mirror` or `prune-only`, it persists the subagent `allowedModels` allowlist to the profile patch (never workspace files or git). The only controlled workspace/git exception is squad mode (a root session on the `squad` preset): dispatching a write task (non-empty `write_scopes` in a git workspace) creates an isolated worktree on a temporary `squad/<taskId>` branch after `team_task_create`; changes are committed inside the worktree, and the lead may merge back with `git merge --no-ff`, abort a conflicted merge with `git merge --abort` (member changes stay on the worktree and branch), or discard the task and clean up the worktree/branch (`worktree remove` / `branch -D`). Read-only tasks (empty `write_scopes`) create no worktree or branch; non-git workspaces degrade to soft `write_scopes` constraints with no git operations. In the same controlled mode only the squad lead may call `subagent_fork` (depth 1; members stay forbidden). Normal mode creates no worktree or branch, makes no git changes, and exposes no controlled fork.

## Benchmark: proactive long-context compaction

![Proactive long-context compaction benchmark](https://raw.githubusercontent.com/Johnson-Nie/dsh-kt-rewind/main/docs/assets/compaction-benchmark-subq.png)

A multi-tool project workload on SubQ Savant 1.4 Free (4M context window): across 142M–184M cumulative processed tokens and multiple proactive handoff compactions, the per-request context peak stayed under 380K tokens while the initial system prompt and core working rules were preserved in full.

## Compatibility & license

- Supported DSH range, verified hosts, environment requirements, and post-upgrade checks: see [compatibility](docs/compatibility.md) (single source; not duplicated here).
- License: Apache-2.0 (see [LICENSE](LICENSE), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Repository & feedback

[GitHub repository](https://github.com/Johnson-Nie/dsh-kt-rewind) · [Changelog](https://github.com/Johnson-Nie/dsh-kt-rewind/blob/main/CHANGELOG.md) · [Report an issue](https://github.com/Johnson-Nie/dsh-kt-rewind/issues/new)
