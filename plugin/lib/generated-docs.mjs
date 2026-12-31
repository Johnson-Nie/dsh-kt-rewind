// lib/generated-docs.mjs — 程序生成上下文文档（压缩摘要/新交接文档）识别与用户显式「必须保留」行首标记判定（共享单一实现、纯字符串结构判断、不用正则）。
export const SUMMARY_DOC_HEADINGS = Object.freeze([
  '## Task Overview',
  '## Progress',
  '## 技术约束与决策',
  '## Errors & Fixes',
  '## Active Context',
  '## Next Steps',
  '## Commitments & Constraints',
])

export function isHandoffDocumentText(text) {
  const source = String(text ?? '').trimStart()
  return source.startsWith('## 交接') && source.includes('来源会话 ID：')
}

export function isGeneratedSummaryLike(text) {
  const source = String(text ?? '').trimStart()
  if (source === '') return false
  if (source.startsWith('<compacted-summary>') || source.includes('</compacted-summary>')) return true
  // 必须 7 个标题各自独占一整行、按模板顺序全部出现；普通用户消息里顺手提到几个小标题不会被误判。
  const lines = source.split('\n').map(line => line.trimEnd())
  let next = 0
  for (const line of lines) {
    if (line === SUMMARY_DOC_HEADINGS[next]) {
      next += 1
      if (next === SUMMARY_DOC_HEADINGS.length) return true
    }
  }
  return false
}

export function isGeneratedContextText(text) {
  return isGeneratedSummaryLike(text) || isHandoffDocumentText(text)
}

/** 仅认显式行首「必须保留：/MUST KEEP:」（允许列表符号、缩进、冒号前后空白），不做关键词猜测。 */
export function hasExplicitKeepLine(text) {
  if (typeof text !== 'string') return false
  for (const rawLine of text.split('\n')) {
    let t = rawLine.trim()
    if (t !== '' && '-*+•'.includes(t[0]) && (t[1] === ' ' || t[1] === '\t')) t = t.slice(1).trimStart()
    else {
      let i = 0
      while (i < t.length && t[i] >= '0' && t[i] <= '9') i += 1
      if (i > 0 && (t[i] === '.' || t[i] === ')' || t[i] === '）') && (t[i + 1] === ' ' || t[i + 1] === '\t')) t = t.slice(i + 1).trimStart()
    }
    const upper = t.toUpperCase()
    const colonAfter = (word) => {
      if (!upper.startsWith(word)) return false
      let j = word.length
      while (j < upper.length && (upper[j] === ' ' || upper[j] === '\t')) j += 1
      return upper[j] === ':' || upper[j] === '：'
    }
    if ((t.startsWith('必须保留') && colonAfter('必须保留')) || colonAfter('MUST KEEP') || colonAfter('MUST-KEEP')) return true
  }
  return false
}
