import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  CLIENT_SRC_FILES,
  MAX_SOURCE_BYTES,
  buildClientSource,
  outFile,
  pluginRoot,
  srcDir,
} from '../scripts/build-client.mjs'

const GENERATED_NOTICE = '生成物，勿手改，改 client/src 后运行 node scripts/build-client.mjs 重新生成'
const buildScript = path.join(pluginRoot, 'scripts', 'build-client.mjs')

test('client/src 分片清单覆盖全部源码且每个分片 < 30KB', () => {
  const present = readdirSync(srcDir).filter(name => name.endsWith('.js')).sort()
  assert.deepEqual(present, [...CLIENT_SRC_FILES].sort(), 'client/src 下的 .js 分片必须与构建清单一一对应')
  assert.ok(CLIENT_SRC_FILES.length > 1, '客户端源码应按功能域拆为多个分片')
  for (const name of CLIENT_SRC_FILES) {
    const file = path.join(srcDir, name)
    const bytes = statSync(file).size
    assert.ok(bytes > 0, `${name} 不能为空`)
    assert.ok(bytes < MAX_SOURCE_BYTES, `${name} 为 ${bytes} 字节，必须严格小于 30KB（${MAX_SOURCE_BYTES}）`)
    assert.ok(readFileSync(file, 'utf8').includes('client/src/' + name), `${name} 缺少功能域文件头`)
  }
})

test('client/index.js 是带生成物标注的 ModuleLoader 单包且与重建结果逐字节一致', () => {
  const generated = buildClientSource()
  const committed = readFileSync(outFile, 'utf8')
  assert.equal(committed, generated, 'client/index.js 已过期或曾被手改；请运行 node scripts/build-client.mjs 重新生成')
  assert.ok(committed.startsWith('// ============================================================================\n// ' + GENERATED_NOTICE), '生成物文件头必须明确标注「生成物，勿手改」与重建命令')
  assert.equal(committed.endsWith('\n'), true)
  const loaderCalls = committed.split('window.__ModuleLoader__.load(').length - 1
  assert.equal(loaderCalls, 1, '浏览器入口只能保留一个 window.__ModuleLoader__.load 注册')
  assert.match(committed, /factory: function \(require\) \{/u)
  assert.match(committed, /globalScope\.__ktRewindInternals = core/u)
})

test('重建脚本 --check 可复现且对 stale 生成物返回非零', () => {
  const generated = buildClientSource()
  const ok = spawnSync(process.execPath, [buildScript, '--check'], { cwd: pluginRoot, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr || ok.stdout)
  assert.match(ok.stdout, /client\/index\.js 与 client\/src 重建结果一致/u)

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'kt-rewind-client-build-'))
  try {
    cpSync(path.join(pluginRoot, 'scripts'), path.join(tempRoot, 'scripts'), { recursive: true })
    cpSync(path.join(pluginRoot, 'client', 'src'), path.join(tempRoot, 'client', 'src'), { recursive: true })
    const tempScript = path.join(tempRoot, 'scripts', 'build-client.mjs')
    const tempOut = path.join(tempRoot, 'client', 'index.js')
    writeFileSync(tempOut, '// stale\n')
    const stale = spawnSync(process.execPath, [tempScript, '--check'], { cwd: tempRoot, encoding: 'utf8' })
    assert.notEqual(stale.status, 0, 'stale 的 client/index.js 应被 --check 拒绝')
    assert.match(stale.stderr, /stale/u)
    const rebuilt = spawnSync(process.execPath, [tempScript], { cwd: tempRoot, encoding: 'utf8' })
    assert.equal(rebuilt.status, 0, rebuilt.stderr || rebuilt.stdout)
    assert.equal(readFileSync(tempOut, 'utf8'), generated)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
