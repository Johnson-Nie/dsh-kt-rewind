// test/squad-models.test.mjs — 模型场景表：场景解析、派单参数、白名单外自动降级明示。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSquadModelScenariosText,
  checkSquadSubagentModelArgs,
  parseSquadModelScenarios,
  resolveScenarioDelegation,
} from '../lib/squad-models.mjs'

const CONFIG = JSON.stringify({
  verify: { provider: 'strong-p', model: 'strong-m', reasoning_effort: 'high', description: '验证/复审（强模型）' },
  batch: { provider: 'cheap-p', model: 'cheap-m', reasoning_effort: 'low', description: '批量机械改动（便宜模型）' },
})

describe('模型场景表解析', () => {
  it('解析 JSON 字符串与对象；缺 provider/model、非法 effort、非 JSON 都进 issues 且跳过该条', () => {
    const parsed = parseSquadModelScenarios(CONFIG)
    assert.deepEqual(parsed.issues, [])
    assert.deepEqual(parsed.entries.verify, { provider: 'strong-p', model: 'strong-m', reasoning_effort: 'high', description: '验证/复审（强模型）' })
    assert.equal(parsed.entries.batch.reasoning_effort, 'low')

    const alias = parseSquadModelScenarios({ x: { provider: 'p', model: 'm', effort: 'medium' } })
    assert.equal(alias.entries.x.reasoning_effort, 'medium')

    const bad = parseSquadModelScenarios(JSON.stringify({
      ok: { provider: 'p', model: 'm' },
      missing: { provider: 'p' },
      effort: { provider: 'p', model: 'm', reasoning_effort: 'turbo' },
    }))
    assert.deepEqual(Object.keys(bad.entries), ['ok'])
    assert.equal(bad.issues.length, 2)
    assert.ok(bad.issues.some((i) => i.includes('missing')))
    assert.ok(bad.issues.some((i) => i.includes('turbo')))

    const invalidJson = parseSquadModelScenarios('{not json')
    assert.deepEqual(invalidJson.entries, {})
    assert.equal(invalidJson.issues.length, 1)
  })
})

describe('场景命中与白名单外自动降级明示', () => {
  it('场景命中：按配置填 provider/model/reasoning_effort，大小写不敏感', () => {
    const hit = resolveScenarioDelegation('VERIFY', CONFIG, { allowedRoutes: [{ provider: 'strong-p', model: 'strong-m' }] })
    assert.equal(hit.matched, true)
    assert.equal(hit.downgraded, false)
    assert.deepEqual(hit.args, { provider: 'strong-p', model: 'strong-m', reasoning_effort: 'high' })
    const batch = resolveScenarioDelegation('batch', CONFIG, { allowedRoutes: [{ provider: 'cheap-p', model: 'cheap-m' }] })
    assert.deepEqual(batch.args, { provider: 'cheap-p', model: 'cheap-m', reasoning_effort: 'low' })
    const miss = resolveScenarioDelegation('unknown-type', CONFIG, { allowedRoutes: [{ provider: 'strong-p', model: 'strong-m' }] })
    assert.equal(miss.matched, false)
    assert.equal(miss.args, null)
  })

  it('白名单外自动降级：不传模型参数（继承主对话），notice 明示配置路由与原因', () => {
    const routes = [{ provider: 'strong-p', model: 'strong-m' }]
    const down = resolveScenarioDelegation('batch', CONFIG, { allowedRoutes: routes })
    assert.equal(down.matched, true)
    assert.equal(down.downgraded, true)
    assert.deepEqual(down.args, {})
    assert.deepEqual(down.configuredArgs, { provider: 'cheap-p', model: 'cheap-m', reasoning_effort: 'low' })
    assert.ok(down.notice.includes('cheap-p/cheap-m'))
    assert.ok(down.notice.includes('不在允许的模型白名单内'))
    assert.ok(down.notice.includes('已自动降级为继承主对话'))
    assert.ok(down.notice.includes('strong-p/strong-m'))
  })

  it('白名单未启用时：与父路由同路由放行，否则降级继承主对话', () => {
    const parent = { provider: 'strong-p', model: 'strong-m' }
    const sameAsParent = resolveScenarioDelegation('verify', CONFIG, { parentSelection: parent })
    assert.equal(sameAsParent.downgraded, false)
    assert.equal(sameAsParent.args.provider, 'strong-p')
    const other = resolveScenarioDelegation('batch', CONFIG, { parentSelection: parent })
    assert.equal(other.downgraded, true)
    assert.deepEqual(other.args, {})
    assert.ok(other.notice.includes('未启用'))
  })

  it('注入队长的提示段列出命中/未配置/已降级场景以及无效配置告警', () => {
    const routes = [{ provider: 'strong-p', model: 'strong-m' }]
    const text = buildSquadModelScenariosText(CONFIG, { allowedRoutes: routes })
    assert.ok(text.includes('模型场景表'))
    assert.ok(text.includes('verify（验证/复审（强模型））：→ provider=strong-p，model=strong-m，reasoning_effort=high'))
    assert.ok(text.includes('batch（批量机械改动（便宜模型））：配置 cheap-p/cheap-m，reasoning_effort=low → 已降级为继承主对话'))
    const partial = buildSquadModelScenariosText(JSON.stringify({ verify: { provider: 'strong-p', model: 'strong-m' } }), { allowedRoutes: routes })
    assert.ok(partial.includes('batch（批量机械改动 / 整理（建议便宜模型））：未配置 → 继承主对话'))
    const withBad = buildSquadModelScenariosText('{bad', { allowedRoutes: routes })
    assert.ok(withBad.includes('不是合法 JSON'))
  })
})

describe('派单参数门禁（pre-execute 不能改写参数，只能拒绝并给降级指令）', () => {
  it('不传模型参数永远放行；白名单内放行；白名单外拒绝且指示省略参数重发', () => {
    const routes = [{ provider: 'strong-p', model: 'strong-m' }]
    assert.deepEqual(checkSquadSubagentModelArgs({}, { allowedRoutes: routes }), { ok: true })
    assert.deepEqual(checkSquadSubagentModelArgs({ description: 'x', prompt: 'y' }, { allowedRoutes: routes }), { ok: true })
    assert.deepEqual(checkSquadSubagentModelArgs({ provider: 'strong-p', model: 'strong-m', reasoning_effort: 'high' }, { allowedRoutes: routes }), { ok: true })
    const denied = checkSquadSubagentModelArgs({ provider: 'cheap-p', model: 'cheap-m', reasoning_effort: 'low' }, { allowedRoutes: routes })
    assert.equal(denied.ok, false)
    assert.ok(denied.reason.includes('已自动降级为继承主对话'))
    assert.ok(denied.reason.includes('strong-p/strong-m'))
    assert.ok(denied.reason.includes('省略'))
  })

  it('只给 provider 或只给 effort 被拒并明确说明同时提供或全部省略', () => {
    const routes = [{ provider: 'strong-p', model: 'strong-m' }]
    const onlyProvider = checkSquadSubagentModelArgs({ provider: 'strong-p' }, { allowedRoutes: routes })
    assert.equal(onlyProvider.ok, false)
    assert.ok(onlyProvider.reason.includes('必须同时提供'))
    const effortOnly = checkSquadSubagentModelArgs({ reasoning_effort: 'high' }, { allowedRoutes: routes })
    assert.equal(effortOnly.ok, false)
  })
})
