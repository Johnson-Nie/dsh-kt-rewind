# KT Rewind · 上下文窗口管理（dsh-kt-rewind）

DeepSeek Harness（DSH）的上下文窗口管理插件：原地回退与删消息、接管压缩（硬规则保留、证据可取回）、对话交接、整理老会话。只管模型能看到的上下文，不碰工作区文件与 git。

## 安装与升级

本节是安装/升级命令的唯一维护处，其它文档只链接到这里。

```sh
dsh plugin --profile desktop add dsh-kt-rewind@latest
# Web 端用 --profile web；安装或升级后重启 DSH 生效
```

![长上下文主动压缩基准测试](https://raw.githubusercontent.com/Johnson-Nie/dsh-kt-rewind/main/plugin/assets/compaction-benchmark-subq.png)

长上下文基准：142M–184M 累计处理 token、多轮主动交接压缩下，单请求上下文峰值保持在 38 万 token 以内，系统提示词与核心工作规则完整保留。

## 快速上手

1. 输入 `/kt-rewind` 查看当前会话检查点（每条用户消息自动记录），再输入 `/kt-rewind <短号>` 回退到该消息之前；确认弹窗会展示影响范围。
2. 悬停消息行可点图标：撤回重发、重试本轮回答、删除整轮、删除单条、回退到此；侧栏右键会话可交接、保护、归档、移入回收站。
3. 误操作用 `/kt-rewind undo` 恢复。

回退与删除会遮蔽当前模型上下文和界面，原始事件仍留在追加日志里，刷新/重启后仍生效；清空归档后对应操作无法撤销。会话生成或工具执行中拒绝操作。

## 命令与入口

| 入口 | 作用 |
|---|---|
| `/kt-rewind` / `/kt-rewind <短号>` | 列出检查点 / 回退到该检查点之前 |
| `/kt-rewind undo` | 撤销最近一次回退、删除或撤回 |
| `/kt-rewind compact [重点]` | 生成交接压缩文档替换较早历史（保留最近 2 轮原文） |
| `/kt-rewind recall <seq\|关键词>` | 取回被隐藏或压缩的原始证据 |
| `/kt-rewind handoff [重点]`（`/kt-handoff`） | 交接为同工作区新会话 |
| `/kt-rewind tidy …` | 预览、归档、移入回收站、保护与清理老对话 |
| `/kt-rewind archive list` / `clear [--all]` | 查看 / 清空归档 |
| `/kt-rewind selfcheck` | 兼容自检 |
| 消息行图标 / 侧栏右键 | 撤回重发、重试本轮回答、删除整轮/单条、回退到此；交接、保护、归档、移入回收站 |
| 工具 `kt_handoff` / `kt_recall` / `kt_load_mcp_tools` | 交接、证据检索、按需加载 MCP 工具 |

## 配置

**设置 →「对话整理」**：智能压缩（KT 交接压缩引擎、触发百分比或绝对 token 阈值、用量回显与已卸载图片数、保留要求文档）、会话整理（归档/回收站策略）、回收站、上下文守护（MCP 按需挂载）。修改即生效，首次安装/升级后需重启 DSH。

智能压缩采用 7 段交接摘要骨架与按会话窗口换算的绝对阈值；当设定阈值超过安全余量上限时，设置页回显实际生效阈值。摘要中的工具输出与父会话摘录按不可信文本清洗，并在 `agent/pre-step` 给出步数、图片字节与 token 占比预警（不额外消耗模型调用）。

`subagentModelSync` 默认 `off`（设置 →「对话整理」→「智能压缩」→「子 agent 模型授权」）：设为 `mirror` 或 `prune-only` 会放宽子 agent 可用模型，并将白名单持久化到 profile patch；关闭同步或卸载插件不会自动恢复原手工白名单。详见[子 agent 模型同步](docs/subagent-model-sync.md)。

只操作对话消息与插件数据目录，不修改工作区文件、git 或宿主代码；`subagentModelSync` 是唯一例外。

## 基准测试：长上下文主动压缩

![长上下文主动压缩基准测试](https://raw.githubusercontent.com/Johnson-Nie/dsh-kt-rewind/main/docs/assets/compaction-benchmark-subq.png)

基于 SubQ Savant 1.4 Free（4M 上下文窗口）的多工具项目负载测试：在 142M–184M 累计处理 token 与多轮主动交接压缩下，单请求上下文峰值保持在 38 万 token 以内，初始系统提示词与核心工作规则完整保留。

## 兼容性与许可证

- 支持的 DSH 版本区间、已验证宿主列表、环境要求与升级后检查：见[兼容性说明](docs/compatibility.md)（唯一维护处，本文不复制清单）。
- 许可证：Apache-2.0（见 [LICENSE](LICENSE)、[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。

## 仓库与反馈

[GitHub 仓库](https://github.com/Johnson-Nie/dsh-kt-rewind) · [提 issue](https://github.com/Johnson-Nie/dsh-kt-rewind/issues/new)

## 反馈

Bug 与功能建议：[GitHub Issues](https://github.com/Johnson-Nie/dsh-kt-rewind/issues/new/choose)，请附 DSH 版本、插件版本与复现步骤。
