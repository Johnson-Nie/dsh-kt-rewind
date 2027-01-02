// test/compat.test.mjs — 宿主版本声明与运行时兼容判定。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  HOST_VERSION_PACKAGE,
  SUPPORTED_DSH_RANGE,
  SUPPORTED_DSH_VERSIONS,
  checkHostCompatibility,
  isSupportedDshVersion,
  readHostDshVersion,
} from '../lib/compat.mjs'

describe('lib/compat.mjs', () => {
  it('按 semver 区间判断支持版本，覆盖已验证基线与明显越界的远期版本', () => {
    assert.deepEqual([...SUPPORTED_DSH_VERSIONS], ['0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1', '0.4.1-alpha.2'])
    assert.equal(HOST_VERSION_PACKAGE, '@deepseek-ai/dsh-session')
    assert.equal(isSupportedDshVersion('0.3.0-rc.4'), true)
    assert.equal(isSupportedDshVersion('0.3.0-rc.1'), true)
    assert.equal(isSupportedDshVersion('0.3.0'), true)
    assert.equal(isSupportedDshVersion('0.3.9'), true)
    assert.equal(isSupportedDshVersion('0.2.3'), false)
    assert.equal(isSupportedDshVersion('0.4.0-rc.1'), true)
    assert.equal(isSupportedDshVersion('0.4.0-0'), true)
    assert.equal(isSupportedDshVersion('0.4.0'), true)
    assert.equal(isSupportedDshVersion('0.4.0-rc.2'), true)
    assert.equal(isSupportedDshVersion('0.4.1-alpha.1'), true)
    assert.equal(isSupportedDshVersion('99.0.0-0'), false)
    assert.equal(isSupportedDshVersion(undefined), false)
    assert.equal(isSupportedDshVersion(0.3), false)
  })

  it('checkHostCompatibility：支持 / 不支持 / 未知 三种结果', () => {
    const ok = checkHostCompatibility('0.3.0-rc.4')
    assert.equal(ok.ok, true)
    assert.equal(ok.unknown, false)
    assert.match(ok.detail, /dsh-session@0\.3\.0-rc\.4/u)
    const ok4 = checkHostCompatibility('0.4.0-rc.1')
    assert.equal(ok4.ok, true)
    assert.equal(ok4.unknown, false)
    assert.match(ok4.detail, /dsh-session@0\.4\.0-rc\.1/u)
    const denied = checkHostCompatibility('99.0.0')
    assert.equal(denied.ok, false)
    assert.equal(denied.unknown, false)
    assert.match(denied.detail, /不在支持区间/u)
    assert.match(denied.detail, /停用/u)
    for (const value of [undefined, null, '']) {
      const unknown = checkHostCompatibility(value)
      assert.equal(unknown.ok, true)
      assert.equal(unknown.unknown, true)
      assert.match(unknown.detail, /未知/u)
    }
  })

  it('readHostDshVersion 在当前仓库解析到 0.4.1-alpha.1；解析失败返回 undefined 不抛', () => {
    const version = readHostDshVersion()
    assert.equal(typeof version, 'string')
    assert.match(version, /^\d+\.\d+\.\d+/u)
    assert.equal(version, '0.4.1-alpha.2')
    assert.equal(checkHostCompatibility(version).ok, true)
    assert.equal(readHostDshVersion('data:text/javascript,export const x = 1'), undefined)
  })

  it('不兼容宿主告警同时写明当前版本、支持区间、已验证版本与处理办法', () => {
    for (const version of ['0.5.0-alpha.1', '99.0.0']) {
      const denied = checkHostCompatibility(version)
      assert.equal(denied.ok, false)
      assert.equal(denied.unknown, false)
      assert.equal(denied.version, version)
      assert.ok(denied.detail.includes(`dsh-session@${version}`), '应包含当前宿主版本')
      assert.ok(denied.detail.includes(SUPPORTED_DSH_RANGE), '应包含支持区间')
      for (const verified of SUPPORTED_DSH_VERSIONS) {
        assert.ok(denied.detail.includes(verified), `应包含已验证版本 ${verified}`)
      }
      assert.match(denied.detail, /插件已停用/u)
      assert.match(denied.detail, /升级插件或切换到受支持的 DSH 版本/u)
    }
  })
})
