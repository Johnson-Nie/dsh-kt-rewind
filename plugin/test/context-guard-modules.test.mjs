// test/context-guard-modules.test.mjs — Context Guard 拆分后的模块体积预算与薄入口导出契约。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const libDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib')

const MODULES = [
  'context-guard.mjs',
  'context-guard-runtime.mjs',
  'context-guard-utils.mjs',
  'context-guard-store.mjs',
  'context-guard-loader.mjs',
  'context-guard-patch.mjs',
  'context-guard-scan.mjs',
  'context-guard-mount.mjs',
  'context-guard-events.mjs',
  'context-guard-actions.mjs',
  'context-guard-tool.mjs',
]

const PUBLIC_EXPORTS = [
  'LOAD_MCP_TOOL_NAME',
  'canMountScopedPlugin',
  'createContextGuard',
  'isFiberDisposed',
  'mountScopedPlugin',
  'parsePatchServerNames',
  'resolveProfileName',
]

test('context-guard 每个职责模块文件均小于 30KB', () => {
  for (const name of MODULES) {
    const size = fs.statSync(path.join(libDir, name)).size
    assert.ok(size < 30 * 1000, `${name} 为 ${size} 字节，超出 30KB 预算`)
  }
})

test('薄入口 lib/context-guard.mjs 保留原有全部公共导出', async () => {
  const mod = await import('../lib/context-guard.mjs')
  assert.deepEqual(Object.keys(mod).sort(), [...PUBLIC_EXPORTS].sort())
  assert.equal(typeof mod.LOAD_MCP_TOOL_NAME, 'string')
  for (const name of PUBLIC_EXPORTS.filter(n => n !== 'LOAD_MCP_TOOL_NAME')) {
    assert.equal(typeof mod[name], 'function', `${name} 应继续作为函数导出`)
  }
})
