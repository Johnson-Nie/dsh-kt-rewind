// test/summary-caller-unified.test.mjs — 唯一公共摘要调用器与统一错误分级。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { callSummaryModelOnce, classifySummaryFailure, validateSummarySkeleton } from '../lib/compaction-host.mjs'
import { SUMMARY_SECTION_HEADINGS } from '../lib/compaction.mjs'

const SEVEN_MD = SUMMARY_SECTION_HEADINGS.map((heading, index) => `${heading}\n第 ${index + 1} 段内容`).join('\n\n')

function makeFaultLlm({ text = SEVEN_MD, finish = { kind: 'stop' }, hangMs = 0, error } = {}) {
  const calls = []
  return {
    calls,
    async prepareCall(config) {
      calls.push({ kind: 'prepareCall', config })
      if (error !== undefined) throw error
      return {
        config: { provider: config.provider, model: config.model, maxTokens: config.maxTokens },
        stream: (streamOptions) => (async function* () {
          calls.push({ kind: 'stream', options: streamOptions })
          if (hangMs > 0) {
            await new Promise(resolve => {
              const timer = setTimeout(resolve, hangMs)
              streamOptions.signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve() }, { once: true })
            })
          }
          if (text !== '') {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
          }
          yield { type: 'finish', reason: finish }
        })(),
      }
    },
  }
}

const HANDOFF_SELECTION = { provider: 'handoff-provider', model: 'handoff-model', maxTokens: 3072 }
const COMPACT_SELECTION = { provider: 'compact-provider', model: 'compact-model', maxTokens: 4096 }

describe('唯一 callSummaryModelOnce 与统一错误分级', () => {
  it('统一分级覆盖取消/超时/max-tokens/空摘要/tool-call/骨架/鉴权', () => {
    assert.equal(classifySummaryFailure('交接摘要已中止'), 'aborted')
    assert.equal(classifySummaryFailure('交接摘要模型调用超时（1000ms）'), 'timeout')
    assert.equal(classifySummaryFailure('压缩摘要模型调用失败（max-tokens）'), 'max_tokens')
    assert.equal(classifySummaryFailure('模型返回空摘要（finish: stop）'), 'empty_summary')
    assert.equal(classifySummaryFailure('交接摘要模型调用返回了工具调用（tool-calls）'), 'tool_call')
    assert.equal(classifySummaryFailure('摘要骨架校验失败：缺少标题'), 'skeleton_failed')
    assert.equal(classifySummaryFailure('默认模型未配置（provider/model 为空）'), 'auth_config')
    assert.equal(classifySummaryFailure('模型流未正常结束'), 'model_failed')
  })

  it('同一调用器在交接与压缩两个 selection 下行为一致，骨架校验由调用器统一执行', async () => {
    for (const selection of [HANDOFF_SELECTION, COMPACT_SELECTION]) {
      const okLlm = makeFaultLlm()
      const ok = await callSummaryModelOnce({
        llm: okLlm, selection, system: 'SYS', user: 'USER', timeoutMs: 500,
        validateSkeleton: true, usage: { inputTokens: 11, outputTokens: 7 },
      })
      assert.equal(ok.ok, true)
      assert.equal(ok.category, 'ok')
      assert.equal(okLlm.calls.length, 2)

      const badLlm = makeFaultLlm({ text: '## 目标\n旧 6 节\n## 下一步\n继续' })
      const bad = await callSummaryModelOnce({
        llm: badLlm, selection, system: 'SYS', user: 'USER', timeoutMs: 500, validateSkeleton: true,
      })
      assert.equal(bad.ok, false)
      assert.equal(bad.category, 'skeleton_failed')
      assert.equal(badLlm.calls.length, 2, '骨架不合规不触发反馈重试')
    }
  })

  it('三类故障注入（超时 / 空摘要 / 骨架不合规）在两个 selection 下确定性关闭', async () => {
    const cases = [
      [{ hangMs: 200 }, 'timeout'],
      [{ text: '' }, 'empty_summary'],
      [{ text: '## 目标\n旧版骨架' }, 'skeleton_failed'],
    ]
    for (const [fault, expected] of cases) {
      for (const selection of [HANDOFF_SELECTION, COMPACT_SELECTION]) {
        const llm = makeFaultLlm(fault)
        const res = await callSummaryModelOnce({
          llm, selection, system: 'SYS', user: 'USER', timeoutMs: 40, validateSkeleton: true,
        })
        assert.equal(res.ok, false, `${expected}/${selection.provider} 必须失败关闭`)
        assert.equal(res.category, expected, `${expected}/${selection.provider} 分类一致`)
        assert.equal(llm.calls.filter(call => call.kind === 'prepareCall').length, 1, '单次调用无额外请求')
      }
    }
  })

  it('wrapper 保留 7 段骨架校验且无 mode 分流', () => {
    assert.equal(validateSummarySkeleton(SEVEN_MD).ok, true)
    assert.equal(validateSummarySkeleton('## 目标\n旧版').ok, false)
  })
})
