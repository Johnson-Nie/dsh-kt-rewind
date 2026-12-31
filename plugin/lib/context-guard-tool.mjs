// lib/context-guard-tool.mjs — kt_load_mcp_tools 工具定义与注册。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { messageOf } from './errors.mjs'
import { LOAD_MCP_TOOL_NAME } from './context-guard-utils.mjs'

export function registerLoadMcpTool({ ctx, state, hasStoredConfig, collectAllPatchMcpEntries, loadServerTools, logWarn }) {
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      try {
        const loadableNames = new Set()
        for (const [name] of Object.entries(state.servers)) {
          if (hasStoredConfig(name)) loadableNames.add(name)
        }
        for (const entry of collectAllPatchMcpEntries()) loadableNames.add(entry.serverName)
        const namesSuffix = loadableNames.size > 0 ? `当前可加载的服务：${[...loadableNames].sort().join(', ')}` : ''
        scope.tools.register(defineTool({
          name: LOAD_MCP_TOOL_NAME,
          host: 'independent',
          description: `按需加载 MCP 服务工具。当任务需要用到某个 MCP 服务（如 Figma 设计稿、网页搜索、本地媒体、其他外部工具）但当前工具列表里没有 mcp__<服务名>__* 工具时，调用本工具按 serverName 加载该服务的工具，加载完成后下一轮即可调用。${namesSuffix}`,
          parameters: {
            server: { type: 'string', required: true, description: 'MCP 服务名称（serverName），例如 figma、concat、magpie_web_search' },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean', required: true },
                server: { type: 'string', required: true },
                toolCount: { type: 'number', required: true },
                loadedTools: { type: 'array', items: { type: 'string' }, required: true },
                message: { type: 'string', required: true },
              },
            },
            render: (_args, value) => [{ type: 'text', text: value.message }],
          },
          presentCall: (args) => ({
            card: 'generic',
            kind: 'other',
            title: `加载 ${String(args?.server ?? '')} MCP 工具`,
            rawInput: String(args?.server ?? ''),
            content: [],
          }),
          async execute(args, exec) {
            return loadServerTools(args?.server, exec?.agent ?? args?.agent)
          },
        }))
      } catch (error) {
        logWarn(`kt_load_mcp_tools registration failed: ${messageOf(error)}`)
      }
    })
  }
}
