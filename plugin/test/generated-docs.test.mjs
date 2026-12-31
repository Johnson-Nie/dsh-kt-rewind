import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isGeneratedSummaryLike, isGeneratedContextText, isHandoffDocumentText, hasExplicitKeepLine } from '../lib/generated-docs.mjs'
import { isSummaryDocument, isSummaryEvent } from '../lib/compaction.mjs'

describe('generated-docs 严格结构与显式标记', () => {
  it('用户消息里提到 <compacted-summary> 标签或几个普通小标题不误判为生成摘要', () => {
    const text = '必须保留：上线前不要动 package.json 的 scripts\n顺便说下，文档里提到的 <compacted-summary> 标签贴在这里给同事看。\n## Task Overview 是我随手写的小标题\n## Progress\n## Next Steps'
    assert.equal(isGeneratedSummaryLike(text), false)
    assert.equal(isSummaryDocument(text), false)
    assert.equal(isSummaryEvent({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }), false)
    assert.equal(hasExplicitKeepLine(text), true, '提到标签不丢显式必须保留标记')
  })

  it('交接文档缺来源会话 ID 也按生成文档识别；正文含显式标记行不误当用户硬规则', () => {
    const handoff = '## 交接\n\n## 下一步任务\n继续实现\n- 必须保留：程序带过来的规则'
    assert.equal(isHandoffDocumentText(handoff), true)
    assert.equal(isGeneratedContextText(handoff), true)
  })

  it('整篇旧压缩摘要按 7 标题顺序识别', () => {
    const summary = ['## Task Overview', 'x', '## Progress', '## 技术约束与决策', '## Errors & Fixes', '## Active Context', '## Next Steps', '## Commitments & Constraints'].join('\n')
    assert.equal(isGeneratedSummaryLike(summary), true)
  })
})
