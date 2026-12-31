# KT Rewind · 上下文窗口管理

> **English summary** — KT Rewind is a context-window management plugin for DeepSeek Harness (DSH): in-place conversation rewind/delete/withdraw, compaction takeover with verbatim hard-rule preservation and evidence recall (`kt_recall`), conversation handoff to a fresh session, old-session tidy, and a squad (multi-agent) mode with a lead gate and shared verification ledger. It only manages what the model sees — it never touches workspace files or git. Install: `dsh plugin --profile desktop add dsh-kt-rewind@latest`, then restart DSH. Feedback: [GitHub Issues](https://github.com/Johnson-Nie/dsh-kt-rewind/issues).

GitHub：[Johnson-Nie/dsh-kt-rewind](https://github.com/Johnson-Nie/dsh-kt-rewind) · npm：`dsh-kt-rewind`

生产安装与升级：见 [`plugin/README.md` · 安装与升级](plugin/README.md#安装与升级)（安装/升级命令只在该节维护，本文不复制）。

DeepSeek Harness（DSH）的上下文窗口管理插件：围绕「模型能看到什么」做四件事——原地回退/删除/撤回重发；接管原生压缩（自定义触发百分比、按指南与保留要求生成压缩交接文档、硬规则不丢失、原始证据可取回）；把对话交接为新会话；整理老对话。只针对对话上下文，不改工作区文件、git、宿主代码/配置，不做 fork（本插件自身开关经 DSH Settings 保存）。

- 插件源码与使用说明：[`plugin/README.md`](plugin/README.md)
- 用户向更新日志（新增 / 修复 / 行为变化，自 0.4.9 起每版必填）：[`CHANGELOG.md`](CHANGELOG.md)
- 规格与已定决策（Q1–Q52）：[`docs/SPEC.md`](docs/SPEC.md)
- 宿主/客户端契约：[`docs/CONTRACT-host-client.md`](docs/CONTRACT-host-client.md)
- 测试环境与真实验收记录：[`docs/TEST-PROFILE.md`](docs/TEST-PROFILE.md)
- 测试矩阵与 DSH 升级检查清单：[`docs/TEST-MATRIX.md`](docs/TEST-MATRIX.md)
- 架构决策：[`docs/adr/`](docs/adr/)，术语：[`GLOSSARY.md`](GLOSSARY.md)，接手说明：[`HANDOFF.md`](HANDOFF.md)
- 贡献指南与文档规则（单一来源、HANDOFF/状态口径、ADR 编号）：[`CONTRIBUTING.md`](CONTRIBUTING.md)
- Go 离线日志/整理批处理 CLI：[`vacuum/README.md`](vacuum/README.md)

## 快速上手（装完先做这三步）

1. 重启 DSH 后在任意会话输入 `/kt-rewind`，能看到检查点列表即安装成功；悬停消息行有回退/删除/撤回按钮。
2. 打开 **设置 →「对话整理」→ 智能压缩**，开启 KT 压缩引擎并设置触发百分比（默认关，不开则只有回退/交接/整理）。这是本插件最强的部分：硬规则原话保留、原始证据可 `kt_recall` 取回。
3. 长会话交接用 `/kt-handoff`；多 agent 协作在预设里选小队模式。

## 反馈

Bug 与功能建议请提 [GitHub Issue](https://github.com/Johnson-Nie/dsh-kt-rewind/issues/new/choose)，附 DSH 版本、插件版本与复现步骤。

## 界面

| 智能压缩 | 上下文守护 | 会话整理 |
|---|---|---|
| ![智能压缩](docs/assets/settings-compaction.jpg) | ![上下文守护](docs/assets/settings-context-guard.jpg) | ![会话整理](docs/assets/settings-tidy.jpg) |

## 长上下文基准测试

![长上下文主动压缩基准测试](docs/assets/compaction-benchmark-subq.png)

基于 SubQ Savant 1.4 Free（4M 上下文窗口）的多工具项目负载测试：在 142M–184M 累计处理 token 与多轮主动交接压缩下，单请求上下文峰值保持在 38 万 token 以内，初始系统提示词与核心工作规则完整保留（详见 [`plugin/README.md`](plugin/README.md#基准测试长上下文主动压缩)）。

## 目录

| 路径 | 内容 |
|---|---|
| `plugin/` | 插件本体（宿主 `index.mjs` + `lib/`，客户端 `client/index.js`，测试 `test/`、`client/*.test.mjs`） |
| `vacuum/` | Go CLI `kt-rewind-vacuum`（`inspect` / `vacuum` / `tidy-scan` / `tidy-purge-trash`） |
| `scripts/` | 隔离测试 profile（`create-test-profile.sh` / `install-plugin.sh` / `launch-test-profile.sh`）与 Go 构建安装（`build-vacuum.sh`） |
| `docs/` | 规格、契约、ADR、测试记录/矩阵 |

## 快速开始（隔离测试 profile，不碰桌面 profile）

```sh
scripts/create-test-profile.sh --apply
scripts/install-plugin.sh --apply
scripts/build-vacuum.sh --install --data-dir ~/.dsh-kt-test/kt-rewind   # 可选：启用 Go 加速
scripts/launch-test-profile.sh --apply                                   # 前台运行，打印带 token 的 URL
```

真实 profile 安装与配置见 [`plugin/README.md`](plugin/README.md)。

## 测试

```sh
cd plugin && npm test && npm run test:integration && node --test client/*.test.mjs
cd ../vacuum && go test ./...
```

已验证宿主、支持区间与环境要求以 [`plugin/docs/compatibility.md`](plugin/docs/compatibility.md) 为准（唯一维护处）。许可证 Apache-2.0，保留底座归属（见 `plugin/LICENSE`、`plugin/THIRD_PARTY_NOTICES.md`）。
