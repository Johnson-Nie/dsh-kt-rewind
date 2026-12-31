// lib/context-guard.mjs — 上下文守护（Context Guard）宿主薄入口：仅做公共导出转发。
//
// 不使用 tools.restrict 遮罩：按 defaultMode / modeExplicit 推导每个 server 的 effectiveMode（auto / keep / ask），
// effectiveMode === auto 且可独立管理的 server 的 config 捕获进 state.servers[name].config 并从 patch 撤下、卸载全局实例；
// 真正用到时通过 mountScopedPlugin(agent.ctx, McpClientPlugin, resolvedConfig) 只挂载到当前对话 agent 作用域，
// 用完 await handle.dispose() 彻底卸载，支持并发去重与闲置自动卸载；状态持久化在 <dataDir>/context-guard.json。
//
// 职责模块（均位于 lib/）：
//   context-guard-utils.mjs    常量、纯工具、作用域挂载原语、patch/profile 文本解析
//   context-guard-store.mjs    状态持久化/指纹重载、串行任务队列、宿主服务与工具自省
//   context-guard-loader.mjs   Loader entry 启停、MCP 客户端插件模块解析、生效 config 构建
//   context-guard-patch.mjs    patch 多文件读写/备份、Figma 托管块解析、config 恢复/同步/撤下/回写
//   context-guard-scan.mjs     server 扫描、配置恢复、effectiveMode/canManage 判定、自动收编名单
//   context-guard-mount.mjs    快照、按会话作用域挂载/卸载、闲置清理
//   context-guard-events.mjs   收编/回滚流水线、会话事件触发、工具加载
//   context-guard-actions.mjs  模式切换与动作执行
//   context-guard-tool.mjs     kt_load_mcp_tools 工具定义与注册
//   context-guard-runtime.mjs  createContextGuard 装配、启动初始化、watcher/定时器、dispose
export { LOAD_MCP_TOOL_NAME, mountScopedPlugin, canMountScopedPlugin, isFiberDisposed, parsePatchServerNames, resolveProfileName } from './context-guard-utils.mjs'
export { createContextGuard } from './context-guard-runtime.mjs'

