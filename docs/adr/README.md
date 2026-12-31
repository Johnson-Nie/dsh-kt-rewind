# ADR 索引

架构决策记录位于本目录，文件名 `NNNN-slug.md`。编号规则见仓库根 [CONTRIBUTING.md](../../CONTRIBUTING.md)：四位零填充，只增不复用；新 ADR 取现有最大编号 + 1（当前最大 `0008`，下一个可用 `0009`）。新增或取代 ADR 时同步本索引。

| 编号 | 决策 | 文档 |
|---|---|---|
| 0001 | 纯插件路线：不改官方核心 | [0001-plugin-only-official-api.md](0001-plugin-only-official-api.md) |
| 0002 | 回退 = surface replace + 归档撤销 | [0002-rewind-surface-replace-and-archive.md](0002-rewind-surface-replace-and-archive.md) |
| 0003 | Go 只做离线日志引擎 | [0003-go-offline-log-engine.md](0003-go-offline-log-engine.md) |
| 0004 | 对话整理：官方归档 + 插件回收站 + Go 批处理 | [0004-tidy-official-archive-and-plugin-trash.md](0004-tidy-official-archive-and-plugin-trash.md) |
| 0005 | 对话交接：新建普通会话 + 首条消息 + 自动打开 | [0005-handoff-new-session.md](0005-handoff-new-session.md) |
| 0006 | — | 保留号，无对应文档（不复用、不补写） |
| 0007 | — | 保留号，无对应文档（不复用、不补写） |
| 0008 | 压缩内核统一、硬规则原话独立与回退安全后台预写 | [0008-compaction-kernel-and-hard-rules.md](0008-compaction-kernel-and-hard-rules.md) |
