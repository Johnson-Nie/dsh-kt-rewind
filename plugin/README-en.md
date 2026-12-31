# KT Rewind (dsh-kt-rewind)

A pure DSH plugin for conversation context: in-place rewind, message deletion, compaction, handoff, and old-session tidy.

## Install & upgrade

```sh
dsh plugin --profile desktop add dsh-kt-rewind@latest
# Use --profile web for Web; restart DSH to load the changes
```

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

Only conversation messages and the plugin's own data directory are touched — no workspace files, git, or host code. `subagentModelSync` is the sole exception.

## Compatibility & license

- Verified hosts: DSH `0.3.0-rc.4`, `0.4.0-rc.1`, `0.4.0-rc.2`, `0.4.1-alpha.1` (Node 24, macOS); run `/kt-rewind selfcheck` after upgrading DSH. See [compatibility](docs/compatibility.md).
- License: Apache-2.0 (see [LICENSE](LICENSE), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

## Repository & feedback

[GitHub repository](https://github.com/Johnson-Nie/dsh-kt-rewind) · [Report an issue](https://github.com/Johnson-Nie/dsh-kt-rewind/issues/new)
