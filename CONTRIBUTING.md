# Contributing

本项目是 DeepSeek Harness（DSH）的上下文窗口管理纯插件，源码在仓库 `plugin/`，Go 离线 CLI 在 `vacuum/`。

## 开发环境

- Node 24（`plugin/package.json` 的 `engines.node`）
- Go 1.25（仅 `vacuum/` 与 `scripts/build-vacuum.sh` 需要）
- DSH 已验证宿主、兼容区间与环境要求见 `plugin/docs/compatibility.md`（不在此复制）

## 提交前检查

```sh
cd plugin
npm ci --no-audit --no-fund
npm run verify          # 单测 + 集成 + 客户端 + lint
cd ../vacuum && go test ./... && go vet ./...
```

- 改动行为先补测试（`plugin/test/`、`plugin/client/*.test.mjs`、`vacuum/*_test.go`）。
- Remote 契约：`plugin/lib/wire.mjs` 与 `plugin/client/index.js` 的 `REWIND_INVOCATIONS` 必须同步（由测试校验）。
- 宿主版本白名单只在验证通过后改 `plugin/lib/compat.mjs`、`plugin/package.json` 与 `plugin/docs/compatibility.md`；其它文档（含 `docs/TEST-MATRIX.md`）只链接，不再复制清单。
- 面向用户的说明改动同步 `plugin/README.md`、`plugin/README-en.md` 与 `plugin/CHANGELOG.md`；遵守下面的单一来源，不复制版本号、安装命令或宿主清单。
- 不要提交 `node_modules`、构建出的 `vacuum/bin/`、凭据、真实用户会话数据。
- CI 配置：`.github/workflows/ci.yml`。

## 文档规则

### 单一来源

- 插件当前版本号：只维护在 `plugin/package.json` 的 `version`。其它文档不把版本号当维护项；需要提及时写「以 `plugin/package.json` 为准」，根 `HANDOFF.md` 的当前状态摘要可带快照版本但须同时标注该真源；历史发布版本只记录在 `plugin/CHANGELOG.md`，带日期的验收记录与缺陷证据保留当时版本。
- 安装/升级命令：只维护在 `plugin/README.md` 的「安装与升级」一节（`#安装与升级`）。根 `README.md`、`plugin/README-en.md` 等只链接过去，不复制命令。
- 兼容宿主：面向用户的已验证宿主列表、兼容区间与升级后检查只维护在 `plugin/docs/compatibility.md`；运行时白名单真源是 `plugin/lib/compat.mjs`。其它文档（根 `README.md`、`plugin/README-en.md`、`docs/SPEC.md`、`docs/TEST-MATRIX.md` 等）只链接，不列版本清单。
- DSH 升级时只改上述真源（`plugin/lib/compat.mjs` → `plugin/package.json` manifest → `plugin/docs/compatibility.md`），不在其它文档补清单。

### HANDOFF 与状态口径

- 根 `HANDOFF.md` 只保留 3–5 行当前状态摘要：阶段、已完成里程碑、当前 `main` 基线与插件版本、待办、归档链接；不写流水账。
- 历史全文归档到 `docs/archive/HANDOFF-<日期>.md`，文首注明「已归档，非当前状态」，原文保留且不再更新。
- 明细归各自唯一账本：已交付/发布明细 → `plugin/CHANGELOG.md`；缺陷状态与关闭证据 → `docs/defects/LEDGER.md`；测试与验收 → `docs/TEST-MATRIX.md` / `docs/TEST-PROFILE.md`。HANDOFF 只链接，不复述明细。

### ADR 编号

- 文件命名 `docs/adr/NNNN-slug.md`，四位零填充；索引在 `docs/adr/README.md`，新增 ADR 时同步索引。
- 编号只增不复用：新 ADR 取 `docs/adr/` 现有最大编号 + 1（当前最大 `0008`，下一个 `0009`）。
- 缺号 `0006`、`0007` 为保留号，无对应文档；永不复用、不补写、不重排。
- ADR 被取代时保留原文并标注 superseded，由新 ADR 引用，不删除旧号。

## 许可

贡献内容按本项目 `LICENSE`（Apache-2.0）授权；衍生自 `dsh-checkpoint-rewind` 的归属见 `plugin/THIRD_PARTY_NOTICES.md`。
