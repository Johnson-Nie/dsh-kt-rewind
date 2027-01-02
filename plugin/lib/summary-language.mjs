// lib/summary-language.mjs — #40 摘要语言机械检测（纯函数）：CJK 按字、字母按词，剔除代码/引用/路径/标题行。

const FENCED_CODE = /```[\s\S]*?```|~~~[\s\S]*?~~~/gu
const INLINE_CODE = /`[^`\n]*`/gu
const URL_TOKEN = /https?:\/\/\S+/giu
const QUOTE_LINE = /^\s{0,3}>.*$/gmu
const HEADING_LINE = /^\s{0,3}#{1,6}\s.*$/gmu
const QUOTED_SPAN = /"[^"\n]*"|“[^”\n]*”|「[^」\n]*」/gu
const PATH_TOKEN = /(?:[A-Za-z]:)?(?:\.{1,2}\/|\/)?[\w.@-]+(?:\/[\w.@-]+)+\/?/gu
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/gu
const LATIN_WORD = /[A-Za-z]+(?:['’-][A-Za-z]+)*/gu

/** 用户文字定调阈值：某文字占比 ≥30% 即以其为主语言。 */
export const USER_LANGUAGE_MIN_SHARE = 0.3
/** 摘要语言匹配阈值：用户主语言在摘要中占比 <15% 判不匹配。 */
export const SUMMARY_LANGUAGE_MIN_SHARE = 0.15

/** 剔除非正文：代码段/行内代码/引用/路径/URL/标题行（固定格式标题不计入语言）。 */
export function stripNonProse(text) {
  return String(text ?? '')
    .replace(FENCED_CODE, ' ')
    .replace(INLINE_CODE, ' ')
    .replace(URL_TOKEN, ' ')
    .replace(QUOTE_LINE, ' ')
    .replace(HEADING_LINE, ' ')
    .replace(QUOTED_SPAN, ' ')
    .replace(PATH_TOKEN, ' ')
}

function scriptCounts(text) {
  const prose = stripNonProse(text)
  const cjk = (prose.match(CJK_CHAR) ?? []).length
  const latin = (prose.match(LATIN_WORD) ?? []).length
  return { cjk, latin, total: cjk + latin }
}

/** 指定文字（'cjk' | 'latin'）在正文中的占比；无正文返回 0。 */
export function scriptShare(text, script) {
  const { cjk, latin, total } = scriptCounts(text)
  if (total === 0) return 0
  return (script === 'cjk' ? cjk : latin) / total
}

/** 判定用户主语言：某文字占比 ≥30% 且不低于另一文字；都不到 30% 或正文为空返回 null。 */
export function detectPrimaryScript(text) {
  const { cjk, latin, total } = scriptCounts(text)
  if (total === 0) return null
  const cjkShare = cjk / total
  const latinShare = latin / total
  if (cjkShare >= USER_LANGUAGE_MIN_SHARE && cjkShare >= latinShare) return 'cjk'
  if (latinShare >= USER_LANGUAGE_MIN_SHARE && latinShare > cjkShare) return 'latin'
  return null
}

/** 用户主语言在摘要中占比 <15% 判不匹配；用户语言不可判定时不翻译。 */
export function isSummaryLanguageMismatch(userText, summaryText) {
  const script = detectPrimaryScript(userText)
  if (script === null) return false
  return scriptShare(summaryText, script) < SUMMARY_LANGUAGE_MIN_SHARE
}

/** 只译摘要的翻译提示词：目标语言随用户主语言（'latin' → English，其余/默认 → Chinese/中文）；标题/数字/引文/路径原样。 */
export function buildSummaryTranslationPrompt(summary, script = 'cjk') {
  const target = script === 'latin' ? 'English' : 'Chinese (中文)'
  const system = [
    'You are a translation-only assistant.',
    `Translate the progress summary below into ${target}, matching the language of the user conversation.`,
    'Keep all 7 Markdown section headings exactly as they are, and keep all numbers, verbatim quotes (including text inside double quotes), file paths, code identifiers, commands, and 〔seq:N〕 citations unchanged.',
    'Do not add, remove, summarize, or reorder information. Output ONLY the translated Markdown summary, with no code fences and no commentary.',
  ].join('\n')
  return { system, user: `Translate this summary only:\n\n${String(summary ?? '')}` }
}
