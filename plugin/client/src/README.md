# client/src — dsh-kt-rewind 浏览器半源码

`client/index.js` 是生成物。浏览器与宿主只加载它：`window.__ModuleLoader__.load` 单包、零运行时依赖。
本目录的 `*.js` 是按功能域拆出的源码分片，由 `scripts/build-client.mjs`（零依赖）按清单顺序拼接回单文件。

## 修改与重建

在 `plugin/` 下：

```bash
node scripts/build-client.mjs           # 重新生成 client/index.js
node scripts/build-client.mjs --check   # 仅校验生成物是否最新（stale 时退出码非零）
```

不要手改 `client/index.js`；改完源码后重建并一起提交。`npm run test:client` 中的
`src-layout.test.mjs` 会校验生成物与重建结果逐字节一致。

## 为什么是分片而不是 ES Module

宿主只接受单个浏览器入口，且客户端要求零运行时依赖、零运行时构建。所有分片共享同一个
外层 IIFE 与 `factory` 闭包作用域，按原声明顺序拼进 `client/index.js`，因此函数提升、`var`
初始化顺序与组件闭包捕获的 state 均保持不变。分片不能单独解析或运行，`plugin/.eslintignore`
让 oxlint 只检查完整的生成物 `client/index.js`。

## 分片地图

| 分片 | 功能域 |
| --- | --- |
| `01-rewind-model.js` ~ `08-internals-export.js` | 纯函数区：标记/隐藏区间模型、Remote 描述符、整理策略与阈值视图、上下文守护模型、小队 Live board 视图模型（`06b`）、交接/工具状态模型、`__ktRewindInternals` 导出 |
| `09-browser-bootstrap.js` | `window.__ModuleLoader__.load` 入口、React 读取与 `domSupport` store |
| `10-styles-actions.js` ~ `12b-styles-squad.js` | 样式表（动作/令牌、整理/设置页、交接表单、小队三栏面板）与注入、toast、输入框回填 |
| `13-node-views.js` ~ `16-browser-runtime.js` | 对话节点渲染器、弹窗外壳、消息级动作、全局弹框 store 与远程调用 |
| `17-context-guard-banner.js` ~ `19-kt-select.js` | 上下文守护横幅、工具现状胶囊、自定义下拉选择器 |
| `20-handoff-dialog.js` ~ `22-session-dialogs-menu.js` | 交接弹窗（状态/动作与渲染）、回收站弹窗、会话信息与侧栏菜单项 |
| `23-kt-controls.js` ~ `26-context-guard-settings.js` | 设置页设计系统基础件与上下文守护设置面板 |
| `27-tidy-settings-state.js` ~ `33-tidy-settings-modals.js` | `TidySettingsSection` 的状态、动作、策略保存、各 Tab 渲染与弹窗（含「小队」子页签挂载点） |
| `33b-squad-board.js` | 设置页「小队」只读三栏面板（成员 / 任务 / 台账证据） |
| `34-plugin-apply.js` | Cordis 插件本体：`apply`、插槽注册与导出 |

每个 `*.js` 分片必须严格小于 30KB（字节），单元测试与构建脚本都会拒绝超限分片。
