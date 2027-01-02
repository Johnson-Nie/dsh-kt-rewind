// test/compaction-guide-rules.test.mjs — 压缩指南四条规则回归（#33 无支撑标记 / #34 承诺引文 / #37 请求范围诚实 / #41 截断声明）

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildCompactionPrompt } from '../lib/compaction.mjs'
import { buildEngineCompactionInstruction, readCompactionGuide } from '../lib/compaction-host.mjs'

const GUIDE_URL = new URL('../docs/compaction-guide.md', import.meta.url)

function sectionOf(guide, heading) {
  const start = guide.indexOf(`${heading}\n`)
  assert.notEqual(start, -1, `guide 缺少标题 ${heading}`)
  const rest = guide.slice(start + heading.length + 1)
  const next = rest.search(/^## /mu)
  return next === -1 ? rest : rest.slice(0, next)
}

function fidelityRules(guide) {
  const start = guide.indexOf('**Fidelity and evidence rules:**')
  assert.notEqual(start, -1, 'guide 缺少 Fidelity and evidence rules 段')
  const end = guide.indexOf('**Incremental update mode', start)
  assert.notEqual(end, -1, 'guide 缺少 Incremental update mode 段')
  return guide.slice(start, end)
}

const RUNTIME_SNIPPETS = [
  ['#33 无支撑标记', '(not supported by tool output)'],
  ['#33 禁止自行纠正或解读', 'never correct, reinterpret, or explain exit codes, status names, or error classes'],
  ['#34 user 逐字引文格式', '(user: "逐字引文")'],
  ['#34 assistant 逐字引文格式', '(assistant promised: "逐字引文")'],
  ['#34 无引文省略', 'Omit the item entirely when no such verbatim quote exists'],
  ['#34 习惯/模板/旧建议不算承诺', 'Habits, templates, and old advice are not commitments'],
  ['#37 未做标记', '`not done`'],
  ['#37 禁止预测下个请求', "Never predict or invent the user's next request"],
  ['#41 部分可见声明', 'only part of that output was visible'],
  ['#41 recall 指向', '/kt-rewind recall <seq|keyword>'],
]

function assertRulesPresent(text, where) {
  for (const [label, snippet] of RUNTIME_SNIPPETS) {
    assert.ok(text.includes(snippet), `${where} 未带出规则片段 ${label}: ${snippet}`)
  }
}

describe('compaction-guide 规则（#33 #34 #37 #41）', () => {
  it('#33 无支撑或与工具输出矛盾的结论统一标记 (not supported by tool output)，只许标记、禁止自行纠正或解读', async () => {
    const guide = await readFile(GUIDE_URL, 'utf8')
    const rules = fidelityRules(guide)
    assert.ok(rules.includes('(not supported by tool output)'), '#33 缺少英文标记原文')
    assert.match(rules, /no supporting tool output/u)
    assert.match(rules, /contradicts the tool output/u)
    assert.match(rules, /Only mark it/u)
    assert.match(rules, /never correct, reinterpret, or explain exit codes, status names, or error classes/u)
    assert.match(rules, /the tool output itself does not explain/u)
  })

  it('#34 Commitments 每条以两种逐字引文格式之一结尾，无引文整条省略，习惯/模板/旧建议不算承诺', async () => {
    const guide = await readFile(GUIDE_URL, 'utf8')
    const constraints = sectionOf(guide, '## Commitments & Constraints')
    assert.ok(constraints.includes('(user: "逐字引文")'), '#34 缺少 user 逐字引文格式')
    assert.ok(constraints.includes('(assistant promised: "逐字引文")'), '#34 缺少 assistant promised 逐字引文格式')
    assert.match(constraints, /must end with/u)
    assert.match(constraints, /verbatim from the corresponding speaker's message/u)
    assert.match(constraints, /Omit the item entirely when no such verbatim quote exists/u)
    assert.match(constraints, /Habits, templates, and old advice are not commitments/u)
  })

  it('#37 逐条比对请求与实际完成，未做部分标 not done 并写进 Next Steps，禁止预测用户下个请求', async () => {
    const guide = await readFile(GUIDE_URL, 'utf8')
    const rules = fidelityRules(guide)
    assert.match(rules, /check every user request item one by one against what was actually completed/iu)
    assert.ok(rules.includes('`not done`'), '#37 缺少 not done 标记')
    assert.match(rules, /list it under `Next Steps`/u)
    assert.match(rules, /Never predict or invent the user's next request/u)
  })

  it('#41 工具结果被省略/缩小时声明只看到一部分，指向重读原输出或 /kt-rewind recall，禁止计数/汇总/推断', async () => {
    const guide = await readFile(GUIDE_URL, 'utf8')
    const rules = fidelityRules(guide)
    assert.match(rules, /tool result was omitted or shortened/u)
    assert.match(rules, /only part of that output was visible/u)
    assert.match(rules, /re-reading the original output/u)
    assert.ok(rules.includes('/kt-rewind recall <seq|keyword>'), '#41 缺少 /kt-rewind recall 命令指向')
    assert.match(rules, /kt_recall/u)
    assert.match(rules, /Never count, sum, or infer omitted content/u)
  })

  it('运行时注入：readCompactionGuide → buildCompactionPrompt / buildEngineCompactionInstruction 的 system 文本带出四条规则', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kt-rewind-guide-rules-'))
    try {
      const loaded = await readCompactionGuide({ dataDir: dir })
      assert.equal(loaded.ok, true)
      for (const mode of ['initial', 'update']) {
        const { system } = buildCompactionPrompt({ guide: loaded.guide, transcript: '〔seq:1〕 [User] 继续', mode })
        assertRulesPresent(system, `buildCompactionPrompt(${mode}).system`)
      }
      assertRulesPresent(buildEngineCompactionInstruction(loaded.guide), 'buildEngineCompactionInstruction')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
