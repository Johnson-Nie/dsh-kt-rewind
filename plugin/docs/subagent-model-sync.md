# 子 agent 模型白名单实时同步（默认关闭，需手动开启）

## 背景

DSH 的 Host 平面设置 `subagent-model-selection-settings` 中，`allowedModels` 是子 agent 显式选择模型时的**精确 `{provider, model}` 授权白名单**（无通配），`list_subagent_models` 也按它过滤目录。本体不会从 `llm.listModels()` 派生这份白名单：网关模型增减时需要手工同步 profile 的 `cordis.patch.yml`，否则新模型无法选用、下线模型仍滞留在授权表里。

本插件在 Host 侧（`plugin/index.mjs` 的 `apply()`）提供可选同步器 `plugin/lib/subagent-model-sync.mjs`。**默认 `off`，不做任何写回**；仅当用户主动在设置页把 `subagentModelSync` 设为 `mirror` 或 `prune-only` 时才启用。

## 开启方式与模式

设置页开关：设置 →「对话整理」→「智能压缩」→「子 agent 模型授权」三态按钮（关闭 / 全量镜像 / 仅清理下线），对应 volatile 字段 `subagentModelSync`（默认 `off`，可选值 `off` / `mirror` / `prune-only`）。也可在 profile `cordis.patch.yml` 的 `- id: kt-rewind` 下手工设置 `subagentModelSync: mirror|prune-only`。切换后下一次目录/设置事件即生效，无需重启宿主（首次安装/升级插件代码后仍需重启 DSH App 加载新代码）。

| 模式 | 行为 |
|---|---|
| `off`（默认） | 不读目录、不写回，保持手工白名单；未知值、读取异常一律按 `off` 处理（空目录护栏见下文） |
| `mirror` | 全量镜像 `llm.listProviders()` × `llm.listModels(provider)` 的精确路由 |
| `prune-only` | 只从现有 `allowedModels` 删除已不在目录中的路由，不新增 |

**授权后果与磁盘持久化**：`allowedModels` 是授权而非展示列表。开启 `mirror` 会把实时目录里的每一个 `provider/model` 都写入授权，等于**放宽子 agent 可用模型范围**（含此前不在手工白名单内的模型）。写回走宿主 `settings.mutate('subagent-model-selection-settings', …)`，宿主会把它**持久化到当前 profile patch 文件**（实时生效且重启后保留），并非仅内存生效。关闭同步或卸载插件**不会自动恢复**原来的手工白名单，如需回退请手动编辑该设置的 `allowedModels`。

## 触发与事件语义

- 主监听：`settings/document-updated`（设置页热切换模式、宿主设置写回）与 `llm/adapters-updated`（provider 拓扑变化）。
- 辅助监听：`loader/volatile-update`、`llm/models-updated`、`app-boot/config-reload`、`ready`，以及挂载后的首次对齐；同 tick 合并为一次目录读取与写回。
- **远端模型目录变化不触发 `settings/document-updated`**；`loader/volatile-update` 由宿主按拥有者 fiber 定向发射，插件 fiber 收不到 `llm-pi-ai` 等其它 entry 的该事件。因此远端 provider/models 增删的**实际兜底依赖 `llm/models-updated`**（官方 deepseek 适配器会发）与 `llm/adapters-updated`；若某个自定义适配器不发表这两类事件，需要手动触发一次设置项保存来刷新。
- 写回：`settings.describe()` 取 `subagent-model-selection-settings` 的 `revision` 与当前 `allowedModels`，再 `settings.mutate(ns, [{op:'set', path:['allowedModels'], value: routes}], revision)`。

## 安全护栏

- **fail-safe 默认 off**：`undefined` / `null` / `''` / 任何无法识别的模式值（如 `disable`、`no`、拼写错误）与 `getMode()` 读取异常一律返回 `off`，绝不 fail-open。
- **空目录保护**：整体目录为空、`listModels()` 抛错或候选路由为空时跳过本次写回，绝不把 `allowedModels` 写空（否则宿主 `enabled=true` 时会报 `INVALID_MODEL_SELECTION_SETTINGS`，手工白名单丢失）。宿主会注册尚无模型的 provider（如 `deepseek-official`）：该 provider 从实时目录中跳过，且如果现有 `allowedModels` 已含其路由，会原样保留，绝不因空目录撤销既有授权。
- **自触发循环**：`mutate` 会触发 `settings/document-updated(ns, revision)`；同步器比较 desired 与 current 的路由集合，**相等即跳过写回**，循环随即终止。
- **revision 冲突**：收到 `SETTINGS_CONFLICT` 时重读最新 `revision` 与当前白名单，最多重试 4 次；仍冲突只告警，不向事件发射器抛异常，后续事件会重新对齐。

## 验证

`cd plugin && npm run verify`（含 `test/subagent-model-sync.test.mjs` 的契约测试：默认 off / 未知值与读取异常 fail-safe、设置页热开关、mirror 全量同步、相等跳过、revision 冲突重试、四类事件触发、prune-only、空目录保护、dispose 与 Host `apply` 挂载复现）。
