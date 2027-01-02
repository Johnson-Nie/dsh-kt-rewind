# kt-rewind 自动适配 DSH 新版

每 **12 小时** 巡检一次，同时看三个版本源：

1. npm 上 `@deepseek-ai/dsh-session` 的全部已发布版本（所有 dist-tag）；
2. 桌面自动更新通道 `stable` / `develop` / `nightly` 的 `*-mac.yml` 清单（`https://download.deepseek.com/dsh-desk/feeds/mac-arm64/`）；
3. **本机已安装桌面 App 实际内置的宿主版本**——直接读 `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar` 里的 `dsh/node_modules/@deepseek-ai/dsh-session/package.json`（可用 `KT_DSH_APP_ASAR` 覆写路径）。

仓库 `plugin/package.json` 的 devDependencies 基线只决定“插件仓库现在钉在哪个宿主”，**不再被当成桌面版本**。发现高于基线、且 npm 上有可安装包的新版就自动完成适配与发版；如果本机桌面或桌面通道已经领先基线，但 npm 还没有对应版本，状态记为 `awaiting-npm` 并发一次通知，不会静默报“已是最新”。运行在独立 worktree 里，不碰你正在用的桌面 profile、会话和 `app.asar`。

## 安装与查看

```bash
scripts/compat-watch/install-launchd.sh             # 安装并立即跑一次巡检（RunAtLoad）
scripts/compat-watch/install-launchd.sh --status    # launchd 状态 + 上次巡检结果
scripts/compat-watch/install-launchd.sh --run-now   # 手动触发一次
scripts/compat-watch/install-launchd.sh --uninstall # 卸载（保留日志与状态）
```

- launchd 标签：`com.cpuser.kt-rewind-compat-watch`，`StartInterval = 43200` 秒
- plist：`~/Library/LaunchAgents/com.cpuser.kt-rewind-compat-watch.plist`
- 运行日志：`~/Library/Logs/kt-rewind-compat-watch/launchd.{out,err}.log`
- 状态与每次运行日志：`~/.dsh/kt-rewind-compat-watch/`（`state.json`、`last-run.json`、`logs/<runId>/`、失败报告 `reports/`）

## 自动适配代理用的模型

`model.patch.yml` 通过 `dsh --profile headless --patch` 覆写 `agent-default-model`，固定为 **DeepSeek V4.1 Flash · WorkBuddy AI**（`workbuddy-ai/deepseek-v4.1-flash`，provider `magpie`）。只有测试/安装失败、需要改代码时才调用模型；直接升级依赖就能全绿的新版不会消耗模型调用。代理启动阶段报 `UNKNOWN_MODEL` 等配置错误时，流水线立即判 `agent-unavailable` 并中止：不空跑第二轮、不记入 `lastFailedVersion`（下一轮定时巡检自动重试），失败报告写明原始错误。

## 一次巡检做什么

1. 查 npm 版本列表，选高于当前 `plugin/package.json` devDependencies 基线的最高版本；没有新版直接结束（不通知）。
2. 从 `main` 建隔离 worktree 与临时分支 `auto/compat-<版本>-<runId>`。
3. 把与旧基线一致的 `@deepseek-ai/dsh-*` devDependencies 升到候选版本，按候选宿主 peerDependencies 配套 Cordis；跨 minor 时在第一次 verify 前就扩 `lib/compat.mjs` 的 `SUPPORTED_DSH_RANGE`、`engines.dsh` 与 DSH peer 区间（已验证清单仍等收尾复测通过后再追加），并同步 `package.json` 的 `dshWorkshop.compatibility.dshVersions` 白名单。刷新版本钉死测试后执行 `npm install`。
4. 跑 `npm run verify`。失败则把失败输出、`v<旧基线>` 的官方 upgrade-guide 交给上面的模型在 worktree 里修（最多 2 轮），每轮后重装依赖并复测。每轮后核对既有测试文件的断言行：代理若删除或改弱既有断言（而非新增测试）立即中止，报告写明需人工处理，不提交不发布。
5. 全绿后收尾：插件 patch 版本 +1、追加 `SUPPORTED_DSH_VERSIONS`、同步 `plugin/docs/compatibility.md` 与测试期望版本、写 `plugin/CHANGELOG.md`（内部明细）与根 `CHANGELOG.md`（用户向版本节，发布 workflow 从它生成 GitHub Release notes）、同步 lock 版本，再跑一遍 verify。
6. 旧宿主回归：把候选源码配上主仓当前的 `package.json` / `package-lock.json`，`npm ci` 后用旧基线再跑一遍 `npm run verify`，保证不砸正在用的宿主。
7. 检查所有改动都在 `plugin/` 内（流水线自己维护的根 `CHANGELOG.md` 除外）。之后 `git add -A -- plugin`（以及根 `CHANGELOG.md`）把新增源码/测试（含未跟踪文件）一并暂存，提交 `fix: 自动适配 DSH <版本>，发布 <新版本>`，快进合并本地 `main`，对齐主仓 `node_modules`，推送 `main` 与 `v<新版本>` tag，由现有 `.github/workflows/publish.yml` 发布 npm。

## 失败与重试

- 同一候选版本失败后记入 `state.json` 的 `lastFailedVersion`，之后定时巡检直接跳过，避免每 12 小时重复烧模型；修好原因后用 `--force` 强制重试。
- 桌面/通道领先但 npm 未发布时记 `awaiting-npm`，不挡后续轮次；npm 一出现同版本包，下一轮自动继续。
- 失败时保留 worktree/分支、写 `reports/*.md`、发 macOS 通知；成功发版也会通知。
- 主分支在适配窗口内被推进、有未提交的已跟踪改动、或代理改动越出 `plugin/` 时，流程会停在合并前并通知，不会硬推。

## 手动与冒烟

```bash
node scripts/compat-watch/watch.mjs --status
node scripts/compat-watch/watch.mjs --dry-run --version <版本> --force   # 只验证，不 commit/push/发版
node --test scripts/compat-watch/lib.test.mjs                             # 纯函数单测
node --test scripts/compat-watch/e2e.test.mjs                             # 离线端到端夹具（CI 同款，约 6s）
```

端到端夹具在系统临时目录建 bare 远端 + clone 的假插件仓，用固定旧/新宿主包、PATH 上的 `npm`/`dsh` 替身和本地 `127.0.0.1` registry 真实跑 `watch.mjs` 全流程；不访问外网、不写 `~/.dsh`、不污染本仓。`KT_WATCH_REGISTRY`、`KT_WATCH_OFFLINE=1`、`KT_WATCH_DISABLE_NOTIFY=1` 仅用于夹具注入，不改变生产校验。

`watch.mjs` 无第三方依赖（Node 24 内置 fetch）。自动适配代理需要 `dsh` 在 PATH 中且 `~/.dsh/profiles/headless` 的 magpie provider 可用（`~/.dsh/.env` 里的 `MAGPIE_GATEWAY_KEY`）。
