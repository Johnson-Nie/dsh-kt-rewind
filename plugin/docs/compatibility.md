# 兼容性

本文件是面向用户的已验证宿主列表、兼容区间与环境要求的唯一维护处；运行时白名单在 `plugin/lib/compat.mjs`（`scripts/compat-watch` 收尾时同步 manifest）。其它文档只链接到这里，不复制清单。

## 声明

| 项 | 值 |
|---|---|
| 已验证 DSH 宿主 | `0.3.0-rc.4`、`0.4.0-rc.1`、`0.4.0-rc.2`、`0.4.1-alpha.1`、`0.4.1-alpha.2`（`@deepseek-ai/dsh-session` 版本口径） |
| Node | 24（开发机 24.11.1；`engines.node` 要求 >=24.9 <25） |
| Go（仅 `vacuum/` CLI） | 1.25（`go.mod` 为准） |
| 平台 | macOS 先验收；JS 侧代码不写死平台，Go 侧含 unix/other 锁实现 |
| npm peerDependencies | `@deepseek-ai/dsh-*` 统一声明 `>=0.3.0-0 <0.5.0-0` 或 `>=0.4.1-alpha.1 <0.5.0-0` 两段（与 `engines.dsh` 同口径的大版本段，只作安装期粗略提示） |

## 运行时行为

- 插件加载时读取 `@deepseek-ai/dsh-session/package.json`：版本可读且不在 `lib/compat.mjs` 的兼容区间 `>=0.3.0-0 <0.5.0-0`（已验证 `0.3.0-rc.4`、`0.4.0-rc.1`、`0.4.0-rc.2`、`0.4.1-alpha.1`、`0.4.1-alpha.2`）时记录警告并**停用**（不注册命令/工具/Remote，不改任何会话）。告警文案同时写出当前宿主版本、支持区间、已验证版本列表与处理办法。
- 精确兼容判断只在 `lib/compat.mjs`：`package.json#engines.dsh` 与 `peerDependencies` 声明同一大版本段，`package.json` 不再维护已验证版本白名单副本（`dshWorkshop.compatibility.dshVersions` 已移除）。npm 的 peer 解析对预发布版本另有 tuple 规则，旧预发布宿主（如 `0.4.0-rc.1`）是否能装由运行时判定。
- 版本读不到时按能力探测继续：必需服务 `sessions`、`commands` 缺失则加载失败；可选服务缺失时相关能力明确报错或降级（storageDomain 缺失 → 命令返回结构化错误；sessionProjections 缺失 → 无 projection 推送）。
- `/kt-rewind selfcheck` 检查：DSH 包存在、宿主版本、session API、storageDomain、sessionProjections、命令注册、Remote 服务、归档目录可写。

## DSH 升级后怎么验

见仓库根 `docs/TEST-MATRIX.md`。简要：更新 `lib/compat.mjs` 的已验证版本列表与支持区间（`package.json` 的 `engines.dsh` / `peerDependencies` 采用同一大版本段，不再复制版本白名单）→ 跑全部自动化测试 → 在隔离测试 profile 跑 `docs/TEST-PROFILE.md` 的验收清单 → 用 `/kt-rewind selfcheck` 确认。
