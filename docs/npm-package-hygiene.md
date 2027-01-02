# npm 发布与包卫生记录（issues #3 / #4 / #5 / #18）

本文件记录 `dsh-kt-rewind` 的 npm 包内容边界、体积预算、peerDependencies 口径、CI 与发布流程的决策与验证结果，PR 描述可直接引用。issue #18 的 CHANGELOG 边界与 Release 自动化见第 1 节末尾「#18 更新」与第 5 节。

## 1. npm 包体积与文件白名单（#3）

### 结果（`npm pack --dry-run --json --ignore-scripts`）

#3 分支当时的实测（59 文件版本，随包仍包含 `CHANGELOG.md`）：

| 指标 | #3 改动前 | #3 改动后 |
|---|---:|---:|
| 解包文件数 | 69 | 59 |
| 解包体积 | 1,988,838 B | 1,318,750 B |
| 打包体积（tgz） | 838,372 B | 361,974 B |

#3 解包体积下降 670,088 B（-33.7%）。打包体积 361,974 B，已低于 1 MB；**解包体积未达到 `<1 MB` 目标**，原因见下。

### #18 更新：从 npm 包移除 `CHANGELOG.md`（分支实测）

根 `CHANGELOG.md` 是用户向更新日志，仅在仓库保留、不进 npm 包；`plugin/CHANGELOG.md` 作为内部详细记录也只在仓库保留。`plugin/package.json#files` 移除 `CHANGELOG.md`，`check-pack-budget.mjs` 的 `REQUIRED_FILES` 同步删除它并新增禁止进包规则，`plugin/README.md` / `plugin/README-en.md` 改为 GitHub 绝对地址外链根 CHANGELOG。

release-notes 分支（基线 434f17b，含 0.4.9 之后的新功能；`npm pack --dry-run --json --ignore-scripts`）：

| 指标 | #18 移除前 | #18 移除后 | 变化 |
|---|---:|---:|---:|
| 解包文件数 | 90 | 89 | -1 |
| 解包体积 | 1,635,844 B | 1,592,558 B | -43,286 B |
| 打包体积（tgz） | 442,996 B | 423,220 B | -19,776 B |

移除的 `CHANGELOG.md` 本身为 43,437 B；解包净下降 43,286 B 的差额来自 `package.json` 与两份 README 的同步变化（README 外链增加少量字节）。**移除前基线已因 0.4.9 后功能增长超过当前预算（解包 1,360,000 B / 打包 400,000 B），移除后仍超出（解包 +232,558 B、打包 +23,220 B）。** 合入集成分支后复测（PR #16/#19 文档改动已包含）：89 文件 / 打包 423,540 B / 解包 1,592,977 B，`CHANGELOG.md` 不在包内，内容规则无违规、仅两项体积超旧阈值。**最终集成交付（含 squad 直连 UI 等 #7–#15 全部改动）实测与预算调整见下节「集成交付实测与最终预算」。**


### 集成交付实测与最终预算

最终集成分支（当前 PR 的 tip）在全部功能（#7–#15）与文档改动合入后运行 `npm pack --dry-run --json --ignore-scripts`：

| 指标 | 最终实测 |
|---|---:|
| 进包文件数 | 89 |
| 解包体积 | 1,623,853 B |
| 打包体积（tgz） | 432,452 B |
| `client/index.js`（生成物，`client/src` 42 个分片拼接） | 537,482 B |
| `index.mjs`（薄入口） | 11,728 B |
| `lib/*.mjs`（72 个运行模块） | 1,015,872 B |
| 其余随包文档 / 元数据 / 资源（README、LICENSE、package.json、运行时文档、locale、类型、图标） | 58,771 B |

- 相对 #3 基线（1,318,750 / 361,974）增长来自 0.4.9 之后新功能的运行时模块与客户端 UI（压缩账目/live-state/Context 面板/取消交互、小队 board/monitor/worktree/verifier、直连与徽标），以及 #1 拆分后的薄入口与 barrel 开销；无测试、截图、mobile extension 或 CHANGELOG 混入。
- 最终预算在 `plugin/scripts/check-pack-budget.mjs` 的 `PACK_BUDGET` 调整为 **解包 ≤ 1,690,000 B、打包 ≤ 450,000 B**（相对实测留约 4% 余量）。这是一次有记录的门禁校准而非取消门禁：重新引入测试/截图/mobile/CHANGELOG 或再新增约 65 KB 以上运行时都会失败；需要继续扩容时按本节要求同步理由与数字。
- 最终验证：unit 718 / integration 7 / client 93 全部 pass，typecheck 通过，oxlint 0 warnings / 0 errors，`check:pack` 通过（89 文件、解包 1,623,853 B、打包 432,452 B）；`npm run verify` 整链退出 0。`<1 MB` 解包目标仍未达成，原因与逐项保留理由见下。

### #33–#48 与两轮审查修复合入后的实测与预算校准（2027-01-02）

#33–#48 共 16 个 issue 分 4 条链（guide / kernel / body / squad）合入 main，再合入 `fix/squad-review`、`fix/compact-review` 两轮审查修复后，在最终 HEAD `e0f7b2d` 上重新运行 `npm pack --dry-run --json --ignore-scripts` 与 `npm run check:pack`：

| 指标 | 上次集成交付（89 文件） | 最终合入实测（99 文件，含两轮审查修复） | 变化 |
|---|---:|---:|---:|
| 进包文件数 | 89 | 99 | +10 |
| 解包体积 | 1,623,853 B | 1,754,497 B | +130,644 B（+8.05%） |
| 打包体积（tgz） | 432,452 B | 471,586 B | +39,134 B（+9.05%） |
| `client/index.js`（生成物，`client/src` 分片拼接） | 537,482 B | 542,906 B | +5,424 B |
| `index.mjs`（薄入口） | 11,728 B | 11,760 B | +32 B |
| `lib/*.mjs`（72 → 82 个运行模块） | 1,015,872 B | 1,139,491 B | +123,619 B |
| 其余随包文档 / 元数据 / 资源 | 58,771 B | 60,340 B | +1,569 B |

- 中间记录：#33–#48 初合时在 `f66db36`（98 文件）实测解包 1,728,099 B / 打包 463,672 B，当时 `lib/*.mjs` 为 81 个、1,113,093 B；两轮审查修复合入后 `lib/*.mjs` 增至 82 个、1,139,491 B（+26,398 B），即全部增量来自 `lib/*.mjs`，`client/index.js`、`index.mjs` 与其余随包文件字节不变。
- 增长原因：#33–#48 新增运行时模块（`summary-language`、`summary-commitments`、`compaction-breaker`、`squad-receipt`、`squad-status`、`squad-team-hint`、`squad-steer-ledger`），两轮审查修复又新增 `shrink-before-summary`（自动压缩前旧工具结果收缩统一入口），并对既有压缩 / 小队 / 宿主接线模块做了扩充；连同此前 #26/#27/#28 新增的 `session-preset`、`conversation-model`，`lib/*.mjs` 由 72 个增至 82 个；`client/index.js` 随界面改动重建。包内仍无测试、截图、mobile extension 或 CHANGELOG 混入。
- 预算上限沿用按 #33–#48 初合实测 × 1.04 后向上取整到 5,000 的倍数的校准值：**解包 ≤ 1,800,000 B、打包 ≤ 485,000 B**，两轮审查修复后仍在上限内（相对最终实测余量 2.6% / 2.8%，即解包 45,503 B、打包 13,414 B）。这同样是一次有记录的门禁校准而非取消门禁：再次引入测试 / 截图 / mobile extension / CHANGELOG（44,418 B，gzip 约 20 KB）或再新增超过余量的运行时都会失败。需要继续扩容时按本节要求同步理由与数字。
- 本次验证：`npm run verify` 整链退出 0；unit 889 / integration 7 / client 99 全部 pass，typecheck 通过，oxlint 0 warnings / 0 errors，`check:pack` 通过（99 文件、解包 1,754,497 B、打包 471,586 B，预算 1,800,000 / 485,000）。

### #49–#54 修复合入后的实测与预算（2027-01-03）

维护者活体验收后新开 #49–#54 的修复分三条链合入 main：v2-compact merge `201931e`（#49 #50 #51）、v2-squad merge `3ff9edb`（#52 #53）、v2-board merge `8d3ec49`（#54），最终 HEAD 为 `8d3ec49`。在最终 HEAD 上于 `plugin/` 重新运行 `npm pack --dry-run --json --ignore-scripts`、`npm run check:pack` 与 `npm run verify`：

| 指标 | 上次 #33–#48 最终实测（99 文件） | #49–#54 最终实测（100 文件） | 变化 |
|---|---:|---:|---:|
| 进包文件数 | 99 | 100 | +1 |
| 解包体积 | 1,754,497 B | 1,782,041 B | +27,544 B（+1.57%） |
| 打包体积（tgz） | 471,586 B | 479,906 B | +8,320 B（+1.76%） |
| `client/index.js`（生成物，`client/src` 分片拼接） | 542,906 B | 552,286 B | +9,380 B |
| `index.mjs`（薄入口） | 11,760 B | 11,760 B | 0 |
| `lib/*.mjs`（82 → 83 个运行模块） | 1,139,491 B | 1,157,655 B | +18,164 B |
| 其余随包文档 / 元数据 / 资源 | 60,340 B | 60,340 B | 0 |

- 增长原因：`lib/*.mjs` 新增一个运行模块 `squad-completion.mjs`（3,994 B，#53 异步 completion 回执改写），其余 +14,170 B 来自既有压缩 / 小队模块的修复扩充（`compaction-host`、`compaction`、`summary-commitments`、`squad-receipt`、`squad-board-host`、`squad-worktree`、`squad-steer-ledger`、`squad-direct`、`squad-team-hint` 等，覆盖 #49–#52 与 #54 宿主侧）；`client/index.js` 随 #54 小队 board 选区切换与只读态 UI 改动重建；`index.mjs` 与其余随包文件字节不变。包内仍无测试、截图、mobile extension 或 CHANGELOG 混入。
- 预算未调整：上限保持 **解包 ≤ 1,800,000 B、打包 ≤ 485,000 B**（#33–#48 校准值）。本次实测仍在上限内：解包余量 17,959 B（约 1.0%）、打包余量 5,094 B（约 1.1%），预算已用约 99.0% / 98.9%。这是回归门禁而非放宽许可：再次引入测试 / 截图 / mobile extension / CHANGELOG 或运行时再增长超过余量都会失败；需要继续扩容时仍按本节要求同步理由与数字并校准 `PACK_BUDGET`。
- 本次验证：`npm run verify` 整链退出 0；unit 915 / integration 7 / client 104 全部 pass，typecheck 通过，oxlint 1 warning / 0 errors（`test/compaction-turn-state.test.mjs:134` 未使用参数 `surfaceOp`，#49 新增测试的告警，不阻断退出），`check:pack` 通过（100 文件、解包 1,782,041 B、打包 479,906 B，预算 1,800,000 / 485,000）。

### 未达到 `<1 MB` 解包预算的原因与保留项

`plugin/package.json` 的 `files` 已收紧为精确白名单：只包含运行时必需文件和随包说明文件，不包含任何测试、benchmark 截图或 mobile extension。#3 当时解包内容 = 运行时必需 1,238,580 B + 随包元数据/说明 80,170 B（其中 `CHANGELOG.md` 43,437 B、`LICENSE` 11,339 B、`package.json` 8,813 B、`docs/compatibility.md` 2,233 B 等）。**#18 已把 `CHANGELOG.md` 移出 npm 包**；0.4.9 之后的功能新增也使运行时代码体积增长，分支实测见上文「#18 更新」表（含集成分支复测数字）。

运行时必需项本身已超过 1 MB，逐项如下（#3 当时合计 1,238,580 B）：

| 运行时项 | 字节数 | 保留理由 |
|---|---:|---|
| `client/index.js` | 435,980 | 已构建的 Web 客户端运行入口，`exports["./client"]` 与 `dsh.client` 注入所需 |
| `index.mjs` | 104,014 | 服务端插件入口（`main` / `exports["."]`） |
| `lib/*.mjs`（41 个） | 683,524 | 插件按功能动态加载的运行模块（归档、压缩、交接、整理、上下文守护、squad、模型同步等），无测试文件混入 |
| `docs/compaction-guide.md` | 7,389 | 运行时读取的压缩规则文档（`lib/generated-docs.mjs`） |
| `types.d.ts` | 3,447 | `types` / `exports["."].types` 类型声明 |
| `assets/icon-180.png` | 2,411 | 打包图标资源（客户端/宿主展示） |
| `locale/*.json`（2 个） | 495 | 运行时本地化文案 |
| `typert.host.mjs` | 643 | `exports["./typert"]` 宿主协议入口 |
| `icon.svg` | 482 | `package.json#icon` |
| `cordis.patch.yml` | 195 | `dsh.bundle.patch` profile bundle 补丁 |

因此 `<1 MB` 解包目标无法在不删减运行功能、不压缩/混淆源码、不拆分为多个 npm 包的前提下达成；本次选择保留全部运行功能并如实记录预算。若后续要把解包体积压到 1 MB 以下，需要单独立项（例如 `client` 按需拆包或发布前构建压缩产物），不属于本次发布卫生改动。

随包说明文件（#18 后）：`README.md`、`README-en.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md`、`docs/compatibility.md`、`docs/subagent-model-sync.md`、`package.json`；`CHANGELOG.md` 已移出（仅在仓库保留，见上）。`ARCHITECTURE.md`、`SECURITY.md`、`PRIVACY.md` 仅在仓库保留，不再随 npm 包发布。

### 移出 npm 包的内容（仓库均保留）

- **benchmark 截图**：`plugin/assets/compaction-benchmark-subq.png`（440,963 B）移至 `docs/assets/compaction-benchmark-subq.png`，仓库保留原图。根 README 用相对路径显示（GitHub 正常）；`plugin/README.md` / `plugin/README-en.md` 新增「基准测试：长上下文主动压缩」小节，npm 页面读取 `plugin/README.md`，用 GitHub raw 绝对地址显示同一张图。根 README 原先指向的 `plugin/README.md#基准测试长上下文主动压缩` 锚点现已存在。
- **client 测试**：`client/*.test.mjs`（约 76,881 B）不再进包，`client/index.js` 仍保留。
- **mobile extension**：`plugin/extensions/mobile/`（134,935 B）仅在仓库保留，用于 AI-HUB 本地开发（`node scripts/mobile-ext-sync.mjs --once` 同步到 `~/.dsh/extension-dev/dsh-kt-rewind.mobile/`）。运行时 `index.mjs` / `lib/*.mjs` 不引用该目录，npm 包不带它；`package.json` 移除了 `dshMobileExtensions: "extensions"` 目录指针，保留 `dshMobileDataServices` 声明。定位说明见 `plugin/extensions/mobile/README.md`。

### CI 包体积门禁

- 脚本：`plugin/scripts/check-pack-budget.mjs`（`npm run check:pack`，已纳入 `npm run verify` 与 CI）。
- 检查真实 `npm pack --dry-run --json --ignore-scripts` 报告：解包体积 ≤ 1,800,000 B、打包体积 ≤ 485,000 B（#33–#48 与两轮审查修复合入后的校准值，本次 #49–#54 修复合入后实测 1,782,041 / 479,906 仍在上限内，预算未再调整；见上节「#49–#54 修复合入后的实测与预算（2027-01-03）」）；必需运行/说明文件齐全；禁止 `*.test.*`、`test/`、`extensions/`、`assets/compaction-benchmark-*` 与 `CHANGELOG.md` 进包。
- 预算上限是回归门禁：#3 当时实测解包 1,318,750 B、打包 361,974 B，上限 1,360,000 / 400,000；#18 移除 CHANGELOG 后为 1,592,558 / 423,220；最终集成交付实测 1,623,853 / 432,452，预算随功能合入校准为 1,690,000 / 450,000（理由与余量见「集成交付实测与最终预算」）；#33–#48 初合实测 1,728,099 / 463,672，预算校准为 1,800,000 / 485,000，两轮审查修复合入后最终实测 1,754,497 / 471,586 仍在上限内（理由与余量见「#33–#48 与两轮审查修复合入后的实测与预算校准（2027-01-02）」）；#49–#54 修复合入后最终实测 1,782,041 / 479,906 仍在上限内，预算保持 1,800,000 / 485,000 不变（余量 17,959 / 5,094 B，见「#49–#54 修复合入后的实测与预算（2027-01-03）」）。调高预算必须同步更新本节与 `PACK_BUDGET`。脚本把预算与内容规则写死在同处并导出纯函数，`plugin/test/pack-budget.test.mjs` 覆盖超限、禁止文件（含 `CHANGELOG.md`）与缺必需文件三类失败。

## 2. peerDependencies（#4）

- 全部 `@deepseek-ai/dsh-*` peer 统一为与 `engines.dsh` 相同的两段大版本区间：`>=0.3.0-0 <0.5.0-0 || >=0.4.1-alpha.1 <0.5.0-0`。
  - 第一段覆盖 `0.3.0-0` 起的 0.3/0.4 稳定版本；npm semver 的 prerelease 规则要求同 `major.minor.patch` 的 comparator 才匹配预发布版本，第二段专门放行当前验证基线 `0.4.1-alpha.1` 及其后续 prerelease。
  - `0.4.0-rc.1` / `0.4.0-rc.2` 等旧预发布宿主由运行时 `lib/compat.mjs` 的精确区间判定放行；npm peer 只是粗粒度安装提示，不用来判定实际兼容性。
- `@deepseek-ai/cordis`：`>=4.0.5-alpha.1 <5.0.0-0 || >=4.3.1-alpha.1 <5.0.0-0`（两段，保留 4.x 稳定版本范围与当前验证基线 `4.3.1-alpha.1`）。
- `@deepseek-ai/schemastery`：`>=3.18.5-alpha.1 <4.0.0-0 || >=3.20.0-alpha.4 <4.0.0-0`（两段，保留 3.x 稳定版本范围与历史验证的 `3.20.0-alpha.4`）。
- 精确兼容判断（区间 + 已验证版本列表）只在 `lib/compat.mjs`；`package.json` 的 `dshWorkshop.compatibility.dshVersions` 白名单副本已删除。不兼容时运行时告警文案同时给出当前宿主版本、支持区间、已验证版本列表与停用处理。
- **`legacy-peer-deps` 评估结论：保留 `plugin/.npmrc`**。在独立 `node_modules` 下实测：
  - 现有 lock + `.npmrc`：`npm ci --no-audit --no-fund` 成功（91 packages），`npm run verify` 通过。
  - 去掉 `legacy-peer-deps` 后 `npm ci` 直接 `ERESOLVE` 失败：根 `devDependencies` 的 `@deepseek-ai/cordis-plugin-loader@1.3.0` / `include@1.3.0` 与 `cordis@4.3.1-alpha.1` 的 peerOptional `~1.3.1-alpha.1` 冲突；继续把这两个 devDependency 试升到 `1.3.1-alpha.1` 后，又因 `@deepseek-ai/schemastery@3.21.0` 与 `dsh-settings@0.4.1-alpha.1` 的 peer `~3.21.1-alpha.1` 冲突；再试升 `schemastery` 后，又因固定的 `@deepseek-ai/dsh-invariants@0.2.0-rc.2` 只接受 `cordis ~4.0.4` 而冲突。这些是开发期传递依赖的既有冲突，与发布包的 peer 区间无关；为去掉 `.npmrc` 去强改测试宿主依赖超出本次范围，故保留并在 `.npmrc` 注释写明原因。发布包仍不携带 `.npmrc`（不在 `files` 白名单内）。

## 3. 发布小尾巴（#5）

- **funding**：删除 `package.json#funding`（原指向 `https://github.com/sponsors/PerryLink`）。理由是 `https://github.com/sponsors/Johnson-Nie` 当前 302 到个人主页、没有可验证的赞助入口，不应继续把赞助指向非发布者账号；待发布者开通赞助页后再补回。
- **LICENSE**：根目录新增 `LICENSE`，与 `plugin/LICENSE` 逐字节一致（Apache-2.0 原文，11,339 B），GitHub 根目录可识别。
- **CI macOS**：`.github/workflows/ci.yml` 的 Ubuntu `test` job 与新增 `test-macos` job（`macos-latest`，Node 24）都执行 `npm ci --no-audit --no-fund && npm run verify`；`verify` 覆盖 unit、integration、client、typecheck、lint、包体积门禁。
- **typecheck**：新增 `plugin/tsconfig.json`（`strict`、`noEmit`、`skipLibCheck: false`，仅 `include: ["types.d.ts"]`），新增 `npm run typecheck` 并纳入 `verify`。只检查 `types.d.ts` 的原因：`--allowJs --checkJs` 探测 `index.mjs` + `lib/*.mjs` + `client/index.js` 会产生 2,272 条诊断（大量 JS 隐式 any），不适合作为门禁；声明文件单独检查可实际抓住声明错误（曾故意写入非法类型使 `tsc` 失败后还原）。
- **publish.yml**：去掉 `npm ci` 失败后 `npm install --legacy-peer-deps` 的静默回退；`npm ci --no-audit --no-fund` 失败即非零退出，并输出可操作提示（本地 `cd plugin && npm install --no-audit --no-fund` 后检查并提交 `package-lock.json`，再重新触发发布）。其余版本校验、token 检查、verify、`npm publish --provenance` 步骤保持不变。

## 4. 验证记录（#3 / #4 / #5 分支实跑）

- 独立 `node_modules`（先移除 worktree 初始的软链）下 `npm ci --no-audit --no-fund`：成功，`added 91 packages`；lock 仅根包元数据随 `peerDependencies` 与 `funding` 变更同步，无依赖树漂移。
- `npm run verify`：unit `592 pass / 0 fail`（基线 588 + 新增 4：compat 文案 1、pack 预算自检 3）、integration `7 pass / 0 fail`、client `62 pass / 0 fail`、`tsc -p tsconfig.json` 通过、oxlint `Found 0 warnings and 0 errors`、包体积门禁通过（59 文件 / 打包 361,974 B / 解包 1,318,750 B）。
- typecheck 门禁有效性：把 `types.d.ts` 的 `preview: string` 故意改为 `preview: NotAType` 后 `npm run typecheck` 退出码 2 并报 `types.d.ts(10,12): error TS2304: Cannot find name 'NotAType'.`；还原后退出码 0 且文件逐字节一致。
- `npm pack --dry-run --json --ignore-scripts`：`entryCount=59`、`size=361,974`、`unpackedSize=1,318,750`；`npm pack --dry-run`（不跳过生命周期）会执行 `prepack → npm run verify`，其中嵌套的包体积检查使用 `--ignore-scripts` 不递归，退出码 0 且不产生 tarball。
- `compat-watch` 测试：`node --test scripts/compat-watch/lib.test.mjs scripts/compat-watch/e2e.test.mjs` 共 17 pass / 0 fail（真实 `plugin/` 与离线 fixture 均通过；`dshWorkshop.compatibility.dshVersions` 不存在时 `preparePackageJson` 跳过写回，不再复制白名单；`scripts/compat-watch` 本身未改）。
- YAML 语法：用 `yaml` 解析 `ci.yml` / `publish.yml` 成功；jobs 为 `test`（ubuntu-latest、Node 24、`npm run verify`）、`test-macos`（macos-latest、Node 24、`npm run verify`）与 `publish`。
- publish 安装步骤抽取实跑：有效 lock 下退出 0（`added 91 packages`）；在临时目录把 `package.json` 加入不存在的依赖制造 stale lock 后退出 1，并打印 `::error::npm ci 失败…请在本地执行：cd plugin && npm install --no-audit --no-fund…提交 package-lock.json…`，不再回退安装。
- 文档引用：根 `README.md` 的 `docs/assets/compaction-benchmark-subq.png` 与 `plugin/README*.md` 的 raw 地址对应同一张移至 `docs/assets/` 的原图（440,963 B）；`plugin/README.md#基准测试长上下文主动压缩` 锚点对应的三级标题已存在。

## 5. #18 验证记录（release-notes 分支）

- 根 `CHANGELOG.md`：覆盖 `0.1.0`–`0.4.9` 共 16 个版本（每版至少一条用户向条目）与 `Unreleased` 当前改动；用发布说明脚本逐版提取 16/16 命中，`v0.4.0`–`v0.4.9` 实际 tag 全部命中；「0.4.9 起每版必填」写入文件头与 `CONTRIBUTING.md`。
- 发布说明脚本：`plugin/scripts/release-notes.mjs`；`node --test plugin/test/release-notes.test.mjs` 7 pass / 0 fail（fixture 覆盖版本节命中、0.4.1 不误命中 0.4.10、链接式 / v 前缀标题、空版本节视为缺失、缺失时回退提交列表且 notes 非空 + 告警、无提交列表仍非空 + 告警、CLI 命中 / 回退 / 写文件模式）。
- 本地 dry-run：`--tag v0.4.9 --version 0.4.9 --dry-run --changelog CHANGELOG.md` 退出 0，来源 `changelog`，输出 0.4.9 版本正文；缺失版本（`--version 9.9.9`）回退 `v0.4.8..v0.4.9` 提交列表，stderr 告警且退出 0，notes 非空。
- workflow：`publish.yml` 新增 `Create GitHub Release`（`if: ${{ success() && github.ref_type == 'tag' }}`，`gh release create "$TAG" --title "$TAG" --notes-file <file> --verify-tag`，已存在 Release 时跳过并输出 `::warning::`）；checkout 设为 `fetch-depth: 0`；permissions 为 `contents: write` + `id-token: write`；`npm publish --provenance --access public` 步骤保持不变。用 `yaml` 解析通过，共 8 个 step。
- 包内容：`plugin/package.json#files` 移除 `CHANGELOG.md`；`REQUIRED_FILES` 同步移除，并把 `^CHANGELOG\.md$` 加入 `FORBIDDEN_PATTERNS`；`plugin/test/pack-budget.test.mjs` 增加禁止进包断言。`npm pack --dry-run --json --ignore-scripts` 在 release-notes 分支实测 89 文件 / 打包 423,220 B / 解包 1,592,558 B（移除前 90 / 442,996 / 1,635,844），合入集成分支后复测 89 文件 / 423,540 B / 1,592,977 B，`CHANGELOG.md` 均不在包内。`evaluatePackReport` 在临时放宽预算至 2,000,000 / 500,000 时 `ok: true, violations: []`；当前旧阈值下 `npm run check:pack` 仅报两条体积超限（退出 1），内容规则自洽，阈值由 lead 统一调整。
- 测试：`npm test` 706 pass / 0 fail（基线 699 + 新增 release-notes 7）；`npm run test:integration` 7 pass / 0 fail；`npm run test:client` 87 pass / 0 fail；`npm run typecheck` 通过；`npm run lint` 0 warnings / 0 errors（148 files）；`compat-watch` 17 pass / 0 fail。
- `npm run verify` 的 `check:pack` 阶段因当前旧阈值超限（见第 1 节 #18 更新与实际输出）返回非零，其余阶段全绿。
