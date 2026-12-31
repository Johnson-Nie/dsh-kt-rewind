import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

await import('./index.js')
const core = globalThis.__ktRewindInternals

function ruleBody(source, selector) {
  const match = source.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' \\{ ([^\']*) \\}'))
  return match ? match[1] : null
}

test('#21 设置页页签：5 个页签按实际数量占满 5 列单行，6 个同样自适应不换行', () => {
  const tabs = core.TIDY_SETTINGS_TABS
  assert.equal(Array.isArray(tabs), true, '页签清单应可被测试读取')
  assert.equal(tabs.length, 5)
  assert.deepEqual(tabs.map(tab => tab.id), ['compact', 'tidy', 'trash', 'context', 'squad'])
  assert.deepEqual(tabs.map(tab => tab.label), ['智能压缩', '会话整理', '回收站', '上下文守护', '小队'])

  assert.deepEqual(core.tidyTabBarStyle(5), { '--kt-tabs-count': '5' })
  assert.deepEqual(core.tidyTabBarStyle(6), { '--kt-tabs-count': '6' })
  assert.deepEqual(core.tidyTabBarStyle(0), { '--kt-tabs-count': '5' }, '异常数量回退到当前稳定的 5 列，不退回旧的 4 列')
  assert.deepEqual(core.tidyTabBarStyle(undefined), { '--kt-tabs-count': '5' })

  const bundle = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  const tabsRule = ruleBody(bundle, '.kt-r-tabs')
  assert.ok(tabsRule, '应存在 .kt-r-tabs 规则')
  assert.ok(
    tabsRule.includes('grid-template-columns: repeat(var(--kt-tabs-count, 5), minmax(max-content, 1fr))'),
    '列数必须由实际页签数变量驱动，且列宽不小于标签内容（5/6 个不换行、不溢出）',
  )
  assert.equal(/repeat\(4\b/.test(tabsRule), false, '不得保留旧的固定 4 列')
  assert.ok(tabsRule.includes('overflow-x: auto'), '窄屏下空间不够时横向滚动，不换行')
  assert.match(tabsRule, /display: grid/)

  const indRule = ruleBody(bundle, '.kt-r-tabs-ind')
  assert.ok(indRule, '应存在 .kt-r-tabs-ind 规则')
  assert.ok(
    indRule.includes('width: calc((100% - 4px - 2px * var(--kt-tabs-count, 5)) / var(--kt-tabs-count, 5))'),
    '指示器初始宽度按页签数量公式计算，与 grid 列宽一致',
  )
  assert.equal(indRule.includes('/ 4)'), false, '指示器不得保留写死的 /4')

  const tabRule = ruleBody(bundle, '.kt-r-tab')
  assert.ok(tabRule, '应存在 .kt-r-tab 规则')
  assert.ok(tabRule.includes('white-space: nowrap'), '页签文字保持单行')
  assert.equal(tabRule.includes('text-overflow: ellipsis'), false, '不得截断关键标签')
  assert.equal(tabRule.includes('overflow: hidden'), false, '不得隐藏或截断标签')

  const modalSource = readFileSync(new URL('./src/33-tidy-settings-modals.js', import.meta.url), 'utf8')
  assert.ok(modalSource.includes('tidyTabBarStyle(tabs.length)'), '页签容器应把实际 tabs.length 写入 CSS 变量')

  const styleSource = readFileSync(new URL('./src/10-styles-actions.js', import.meta.url), 'utf8')
  assert.ok(styleSource.includes('@media (max-width: 560px)'), '应有窄屏媒体查询收紧间距，保持完整标签可读')
})
