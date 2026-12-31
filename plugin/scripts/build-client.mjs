#!/usr/bin/env node
// scripts/build-client.mjs — 将 client/src/*.js 的源码分片按清单顺序拼接为单文件客户端入口。
//
// 设计约束：
// - 零依赖：只用 node: 内置模块，不需要打包器或 npm install。
// - 运行时代码零构建步骤：浏览器 / 宿主仍只加载 client/index.js 这个 window.__ModuleLoader__.load 单包。
// - 分片共享同一个外层 IIFE 与 factory 闭包作用域，因此行为与原单体逐句一致。
// - 每个源码分片必须小于 30KB；生成物 index.js 不计入该限制。
//
// 用法（在 plugin/ 下）：node scripts/build-client.mjs
// 只校验生成物是否为最新：node scripts/build-client.mjs --check

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
export const pluginRoot = path.resolve(scriptDir, '..')
export const srcDir = path.join(pluginRoot, 'client', 'src')
export const outFile = path.join(pluginRoot, 'client', 'index.js')
export const MAX_SOURCE_BYTES = 30 * 1024

// 拼接顺序即原 client/index.js 中的声明顺序（var 初始化与闭包捕获依赖该顺序）。
export const CLIENT_SRC_FILES = Object.freeze([
  '01-rewind-model.js',
  '02-remote-descriptors.js',
  '03-tidy-policy.js',
  '03b-tidy-tabs-model.js',
  '04-compact-threshold-view.js',
  '04b-context-panel-view.js',
  '05-tidy-view-helpers.js',
  '06-context-guard-model.js',
  '06b-squad-board-model.js',
  '07-action-models.js',
  '07b-compaction-ui-model.js',
  '08-internals-export.js',
  '09-browser-bootstrap.js',
  '10-styles-actions.js',
  '11-styles-tidy.js',
  '11b-styles-context-panel.js',
  '12-styles-handoff-feedback.js',
  '12b-styles-squad.js',
  '13-node-views.js',
  '14-dialog-shells.js',
  '15-message-actions.js',
  '16-browser-runtime.js',
  '17-context-guard-banner.js',
  '18-tool-status-pill.js',
  '18b-compact-status-line.js',
  '19-kt-select.js',
  '20-handoff-dialog.js',
  '21-handoff-dialog-view.js',
  '22-session-dialogs-menu.js',
  '23-kt-controls.js',
  '24-kt-motion.js',
  '25-kt-dialog-primitives.js',
  '26-context-guard-settings.js',
  '27-tidy-settings-state.js',
  '28-tidy-settings-actions.js',
  '29-tidy-settings-policy.js',
  '30-tidy-settings-compact-tab.js',
  '30b-tidy-context-panel-card.js',
  '31-tidy-settings-tidy-tab.js',
  '32-tidy-settings-trash-tab.js',
  '33-tidy-settings-modals.js',
  '33b-squad-board.js',
  '34-plugin-apply.js',
])

const GENERATED_BANNER = [
  '// ============================================================================',
  '// 生成物，勿手改，改 client/src 后运行 node scripts/build-client.mjs 重新生成。',
  '// 本文件由 scripts/build-client.mjs 拼接 client/src/*.js 生成；直接编辑会在重建时被覆盖。',
  '// 浏览器 / 宿主只加载本文件（window.__ModuleLoader__.load 单包，零运行时依赖）。',
  '// ============================================================================',
  '',
  '// client/index.js — dsh-kt-rewind（KT Rewind）浏览器半：消息级动作',
  '// （撤回重发 / 删除单条 / 回退到此）、「已回退到此处」分隔条、旧行隐藏与降级。',
  '//',
  '// 单文件入口：客户端包与底座设置面板同形态，React 经 require(\'react\') 由壳层提供。',
  '// 源码按功能域分片在 client/src/，由零依赖脚本拼成本文件；纯函数位于源码前部并通过',
  '// globalThis.__ktRewindInternals 暴露给 node:test（浏览器里无副作用）。',
  '//',
  '// 对照 DSH 0.3.0-rc.4 真实源码：',
  '// - 槽位声明：dsh-client-ui-chat/src/client/contract/slots.ts',
  '//   （conversation.chat.user-actions / assistant-actions / conversation.chat.node）',
  '// - 槽位注册：dsh-client-ui-message-feedback/src/client/index.ts（list 条目 id/order/inject）',
  '// - 会话标准 props：dsh-client-ui-session/src/client/index.ts（sessionId/useProjection/useSession）',
  '// - 分隔条先例：dsh-client-ui-chat/src/client/conversation-nodes/inherited-history.ts',
  '// - 行 DOM 属性：dsh-client-ui-chat/src/client/chat/ChatNodeSeat.tsx（data-chat-node-key）',
  '// - 输入框回填：dsh-client-ui-conversation/src/client/contract/input.ts（SessionInput.setDraft）',
].join('\n')

const WRAPPER_OPEN = ["(function (globalScope) {", "  'use strict'"].join('\n')
const WRAPPER_CLOSE = "})(typeof globalThis !== 'undefined' ? globalThis : this)"

function readFragments() {
  const present = fs.readdirSync(srcDir).filter(name => name.endsWith('.js')).sort()
  const listed = [...CLIENT_SRC_FILES].sort()
  const missing = listed.filter(name => !present.includes(name))
  const extra = present.filter(name => !listed.includes(name))
  if (missing.length > 0 || extra.length > 0) {
    throw new Error('[build-client] client/src 分片清单不一致：缺少=' + JSON.stringify(missing) + ' 未登记=' + JSON.stringify(extra))
  }
  return CLIENT_SRC_FILES.map((name) => {
    const file = path.join(srcDir, name)
    const buffer = fs.readFileSync(file)
    if (buffer.length === 0) throw new Error('[build-client] 源码分片为空：' + name)
    if (buffer.length >= MAX_SOURCE_BYTES) {
      throw new Error('[build-client] 源码分片 ' + name + ' 为 ' + buffer.length + ' 字节，必须小于 30KB（' + MAX_SOURCE_BYTES + '）')
    }
    const text = buffer.toString('utf8')
    if (!text.includes('client/src/' + name)) {
      throw new Error('[build-client] 源码分片缺少功能域文件头：' + name)
    }
    return text.replace(/\r\n/gu, '\n').trimEnd()
  })
}

export function buildClientSource() {
  const fragments = readFragments()
  const source = [
    GENERATED_BANNER,
    '',
    WRAPPER_OPEN,
    '',
    fragments.join('\n\n'),
    WRAPPER_CLOSE,
    '',
  ].join('\n')
  // 只做语法编译校验，不执行生成物（避免触碰 window/document）。
  new vm.Script(source, { filename: 'client/index.js' })
  return source
}

export function main(argv = process.argv.slice(2)) {
  const source = buildClientSource()
  if (argv.includes('--check')) {
    const current = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : ''
    if (current !== source) {
      console.error('[build-client] stale: client/index.js 与 client/src 重建结果不一致；请运行 node scripts/build-client.mjs')
      process.exitCode = 1
      return false
    }
    console.log('[build-client] ok: client/index.js 与 client/src 重建结果一致（' + Buffer.byteLength(source) + ' bytes）')
    return true
  }
  fs.writeFileSync(outFile, source, 'utf8')
  console.log('[build-client] wrote client/index.js: ' + CLIENT_SRC_FILES.length + ' fragments, ' + Buffer.byteLength(source) + ' bytes')
  return true
}

function isMainModule() {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  try {
    main()
  } catch (error) {
    console.error(error && error.message ? error.message : error)
    process.exitCode = 1
  }
}
