import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveCompactionPolicy,
  resolveHostTriggerTokens,
  resolveRetainBudgetTokens,
  resolveThresholdState,
} from '../lib/compaction-engine.mjs'
import {
  prewriteLeadTokens,
  prewriteStartTokens,
  createPrecompactManager,
} from '../lib/precompact.mjs'

/**
 * 独立复算宿主 BasicCompactionEngine resolveCompactSpec 的触发线，
 * 不引用被测实现，防止测试镜像实现。
 */
function hostLine(window, ratio, headroom, reserve) {
  return Math.max(0, Math.floor(Math.min(window * ratio, window - reserve - headroom)))
}

describe('阈值策略单一来源：预写触发线与宿主真实触发线同口径', () => {
  it('matt 复审必 修项：默认 native W=128000、输出预留 4000 时真实触发线 58464', () => {
    const p = resolveCompactionPolicy({ thresholdTokens: 0, thresholdPercent: 0, contextWindow: 128000, reservedCompletionTokens: 4000 })
    assert.equal(p.mode, 'native')
    assert.equal(p.thresholdRatio, 0.8)
    assert.equal(p.headroomTokens, 65536)
    assert.equal(p.effectiveThresholdTokens, 58464)
    assert.equal(resolveHostTriggerTokens({ contextWindow: 128000, thresholdRatio: 0.8, headroomTokens: 65536, reservedCompletionTokens: 4000 }), 58464)
  })

  it('percent 80% 小窗口被 headroom 截断：W=32000 时生效 15616，不再是未截断的 25600', () => {
    const p = resolveCompactionPolicy({ thresholdTokens: 0, thresholdPercent: 80, contextWindow: 32000, reservedCompletionTokens: 0 })
    assert.equal(p.mode, 'percent')
    assert.equal(p.effectiveThresholdTokens, 15616)
    assert.equal(p.thresholdTruncated, true)
  })

  it('tokens 模式同时扣除输出预留与 headroom；未超限时保持原值', () => {
    const ok = resolveCompactionPolicy({ thresholdTokens: 50000, thresholdPercent: 0, contextWindow: 128000, reservedCompletionTokens: 4000 })
    assert.equal(ok.effectiveThresholdTokens, 50000)
    assert.equal(ok.thresholdTruncated, false)
    const capped = resolveCompactionPolicy({ thresholdTokens: 120000, thresholdPercent: 0, contextWindow: 128000, reservedCompletionTokens: 4000 })
    assert.equal(capped.effectiveThresholdTokens, 107616)
    assert.equal(capped.thresholdTruncated, true)
  })

  it('native 模式采用宿主原始阈值/余量；modelPolicies 按 provider/model 命中时以命中项为准', () => {
    const base = { thresholdRatio: 0.7, headroomTokens: 20000, retainRatio: 0.12, modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.5, headroomTokens: 10000 }] }
    const plain = resolveCompactionPolicy({ thresholdTokens: 0, thresholdPercent: 0, contextWindow: 128000, reservedCompletionTokens: 4000, baseConfig: base, provider: 'x', model: 'y' })
    assert.equal(plain.effectiveThresholdTokens, hostLine(128000, 0.7, 20000, 4000))
    const hit = resolveCompactionPolicy({ thresholdTokens: 0, thresholdPercent: 0, contextWindow: 128000, reservedCompletionTokens: 4000, baseConfig: base, provider: 'p', model: 'm' })
    assert.equal(hit.effectiveThresholdTokens, hostLine(128000, 0.5, 10000, 4000))
  })

  it('矩阵不变量：native / percent / tokens × 各窗口档，预写启动线严格早于宿主真实触发线', () => {
    const windows = [8000, 16384, 32000, 128000, 1000000]
    const reserves = [0, 4000]
    const modes = [
      { thresholdTokens: 0, thresholdPercent: 0, ratio: 0.8, headroom: 65536 },
      { thresholdTokens: 0, thresholdPercent: 10, ratio: 0.1, headroom: 16384 },
      { thresholdTokens: 0, thresholdPercent: 80, ratio: 0.8, headroom: 16384 },
      { thresholdTokens: 2000, thresholdPercent: 0, ratio: null, headroom: 16384 },
      { thresholdTokens: 50000, thresholdPercent: 0, ratio: null, headroom: 16384 },
      { thresholdTokens: 130000, thresholdPercent: 0, ratio: null, headroom: 16384 },
    ]
    for (const w of windows) {
      for (const reserve of reserves) {
        for (const m of modes) {
          const p = resolveCompactionPolicy({ thresholdTokens: m.thresholdTokens, thresholdPercent: m.thresholdPercent, contextWindow: w, reservedCompletionTokens: reserve })
          let ratio = m.ratio
          if (ratio === null) ratio = Math.min(m.thresholdTokens, Math.max(0, w - m.headroom)) / w
          const expected = hostLine(w, ratio, m.headroom, reserve)
          assert.equal(p.effectiveThresholdTokens, expected, `W=${w} reserve=${reserve} mode=${p.mode} ${m.thresholdPercent}/${m.thresholdTokens}`)
          const trigger = p.effectiveThresholdTokens
          if (trigger > 0) {
            const start = prewriteStartTokens(trigger, 60_000)
            assert.ok(start < trigger, `预写启动线 ${start} 必须早于真实触发线 ${trigger}（W=${w} ${p.mode}）`)
            assert.equal(start, trigger - Math.min(60_000, Math.floor(trigger * 0.25)))
          }
        }
      }
    }
  })

  it('保留预算与宿主同源：输出预留参与计算，小于 2000 的尾部仍保留既有下限', () => {
    assert.equal(resolveRetainBudgetTokens(128000, { thresholdTokens: 0, thresholdPercent: 0 }), Math.floor(128000 * 0.16))
    assert.equal(resolveRetainBudgetTokens(128000, { thresholdTokens: 0, thresholdPercent: 0, reservedCompletionTokens: 4000 }), Math.floor((128000 - 4000) * 0.16))
    assert.equal(resolveRetainBudgetTokens(128000, { thresholdTokens: 0, thresholdPercent: 10, reservedCompletionTokens: 4000 }), Math.floor((128000 - 4000) * 0.05))
    assert.equal(resolveRetainBudgetTokens(8000, { thresholdTokens: 0, thresholdPercent: 10 }), 2000)
  })

  it('resolveThresholdState 兼容字段并反映真实生效线（含输出预留）', () => {
    const s = resolveThresholdState({ thresholdTokens: 64000, thresholdPercent: 0, contextWindow: 128000 })
    assert.equal(s.effectiveThresholdTokens, 64000)
    assert.equal(s.thresholdTruncated, false)
    const s2 = resolveThresholdState({ thresholdTokens: 0, thresholdPercent: 80, contextWindow: 32000, reservedCompletionTokens: 4000 })
    assert.equal(s2.effectiveThresholdTokens, 32000 - 4000 - 16384)
    assert.equal(s2.thresholdTruncated, true)
  })

  it('prewriteLeadTokens 非正触发线返回 0，小阈值按 25% 收敛', () => {
    assert.equal(prewriteLeadTokens(0), 0)
    assert.equal(prewriteLeadTokens(100), 25)
    assert.equal(prewriteLeadTokens(58464), 14616)
    assert.equal(prewriteLeadTokens(400000), 60000)
  })
})

describe('预写草稿缓存 key 纳入模型与配置维度', () => {
  function setup() {
    const live = { precompactBackground: true, compactReplaceNative: true }
    const calls = []
    const manager = createPrecompactManager({
      getLive: () => live,
      leadTokens: 60_000,
      generate: async (args) => {
        calls.push(args)
        return { ok: true, markdown: `draft-${calls.length}`, provider: 'p', model: args.modelKey ?? 'm' }
      },
    })
    return { manager, calls }
  }

  it('相同模型/窗口/批次可复用草稿；换模型或换批次/窗口后旧草稿不再命中', async () => {
    const { manager, calls } = setup()
    const base = { sessionId: 's1', contextTokens: 90_000, triggerTokens: 100_000, modelContextWindow: 128000, batchTokens: 80000, shadowedSeqs: [1, 2, 3], modelKey: 'p/m1' }
    const started = manager.maybeStart(base)
    assert.equal(started.started, true)
    await new Promise(r => setTimeout(r, 0))
    assert.equal(calls.length, 1)

    // 同配置：不重复启动，直接取到草稿
    assert.equal(manager.maybeStart(base).reason, 'already-ready')
    const same = await manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2, 3], modelKey: 'p/m1', modelContextWindow: 128000, batchTokens: 80000 })
    assert.equal(same?.markdown, 'draft-1')

    // 换模型：旧草稿不能交出，必须重新预写
    const newModel = { ...base, modelKey: 'p/m2' }
    assert.equal(await manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2, 3], modelKey: 'p/m2', modelContextWindow: 128000, batchTokens: 80000 }), null)
    assert.equal(manager.maybeStart(newModel).started, true)
    await new Promise(r => setTimeout(r, 0))
    assert.equal(calls.length, 2)
    assert.equal(await manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2, 3], modelKey: 'p/m1', modelContextWindow: 128000, batchTokens: 80000 }), null)
    const fresh = await manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2, 3], modelKey: 'p/m2', modelContextWindow: 128000, batchTokens: 80000 })
    assert.equal(fresh?.markdown, 'draft-2')

    // 换批次配置：旧草稿失效并重新预写
    const newBatch = { ...newModel, batchTokens: 40000 }
    assert.equal(await manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2, 3], modelKey: 'p/m2', modelContextWindow: 128000, batchTokens: 40000 }), null)
    assert.equal(manager.maybeStart(newBatch).started, true)
    await new Promise(r => setTimeout(r, 0))
    assert.equal(calls.length, 3)
    const third = await manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2, 3], modelKey: 'p/m2', modelContextWindow: 128000, batchTokens: 40000 })
    assert.equal(third?.markdown, 'draft-3')
  })

  it('换窗口后旧草稿失效', async () => {
    const { manager, calls } = setup()
    const base = { sessionId: 's2', contextTokens: 90_000, triggerTokens: 100_000, modelContextWindow: 128000, batchTokens: 80000, shadowedSeqs: [1, 2], modelKey: 'p/m' }
    manager.maybeStart(base)
    await new Promise(r => setTimeout(r, 0))
    assert.equal(await manager.takeMatching({ sessionId: 's2', shadowedSeqs: [1, 2], modelKey: 'p/m', modelContextWindow: 200000, batchTokens: 80000 }), null)
    const next = { ...base, modelContextWindow: 200000 }
    assert.equal(manager.maybeStart(next).started, true)
    await new Promise(r => setTimeout(r, 0))
    assert.equal(calls.length, 2)
  })
})
