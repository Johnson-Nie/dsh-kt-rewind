import test from 'node:test'
import assert from 'node:assert/strict'

await import('./index.js')
const core = globalThis.__ktRewindInternals

function makePayload(overrides = {}) {
  const usage = {
    sessionId: 's1',
    pressureTokens: 96000,
    contextWindow: 128000,
    contextBreakdown: { systemTokens: 12000, toolsTokens: 18000, messageTokens: 66000 },
    thresholdMode: 'tokens',
    thresholdPercent: 0,
    thresholdTokens: 130000,
    effectiveThresholdTokens: 111616,
    headroomTokens: 16384,
    thresholdTruncated: true,
    ...overrides.usage,
  }
  return {
    sessionId: 's1',
    usage,
    breakdownAvailable: overrides.breakdownAvailable === undefined ? true : overrides.breakdownAvailable,
    breakdown: overrides.breakdown || usage.contextBreakdown,
    threshold: {
      mode: 'tokens',
      percent: 0,
      tokens: 130000,
      effectiveThresholdTokens: 111616,
      effectivePercent: 87.2,
      headroomTokens: 16384,
      thresholdTruncated: true,
      contextWindow: 128000,
      ...overrides.threshold,
    },
    compaction: {
      count: 2,
      hasHistory: true,
      latest: { seq: 20, stats: { stepsSummarized: 12, tokensBefore: 153600, tokensAfter: 31200, summaryTokens: 4200, durationMs: 1250, mode: 'auto' } },
      currentSummary: { available: true, seq: 20, tokens: 6800, hardRulesTokens: 1200 },
      ...overrides.compaction,
    },
    ...overrides.top,
  }
}

function FakeCard() {}

function h(type, props, ...children) {
  return { type, props: props || {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) }
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}

function findAll(tree, predicate) {
  const out = []
  walk(tree, node => { if (predicate(node)) out.push(node) })
  return out
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children || [])
}

test('#14 面板 view-model：分类占用、用量与阈值和 contextUsageGet/设置页回显同源', () => {
  const payload = makePayload()
  const model = core.contextPanelViewModel(payload)
  assert.equal(model.usage.pressureTokens, payload.usage.pressureTokens)
  assert.equal(model.usage.contextWindow, payload.usage.contextWindow)
  assert.equal(model.usage.percent, 75)
  assert.equal(model.usage.usedText, '96K token')
  assert.equal(model.usage.windowText, '128K token')
  assert.equal(model.usage.percentText, '75%')
  assert.equal(model.breakdown.available, true)
  assert.equal(model.breakdown.totalTokens, 96000)
  assert.deepEqual(model.breakdown.segments.map(s => [s.key, s.label, s.tokens, s.valueText]), [
    ['system', '系统', 12000, '12K'],
    ['tools', '工具', 18000, '18K'],
    ['messages', '消息', 66000, '66K'],
  ])
  assert.deepEqual(model.breakdown.segments.map(s => s.width), [9.375, 14.063, 51.563])
  assert.deepEqual(model.breakdown.segments.map(s => s.className), [
    'kt-r-context-seg-system', 'kt-r-context-seg-tools', 'kt-r-context-seg-messages',
  ])

  // 设置页「实际在 X token 时压缩 / 已截断」回显来自同一个 compactThresholdView。
  const echo = core.compactThresholdView({ thresholdPercent: payload.usage.thresholdPercent, thresholdTokens: payload.usage.thresholdTokens, usage: payload.usage })
  assert.equal(model.threshold.mode, echo.mode)
  assert.equal(model.threshold.headline, echo.headline)
  assert.equal(model.threshold.configuredTokens, echo.configuredTokens)
  assert.equal(model.threshold.effectiveTokens, echo.effectiveTokens)
  assert.equal(model.threshold.effectiveTokens, payload.threshold.effectiveThresholdTokens)
  assert.equal(model.threshold.headroomTokens, echo.headroomTokens)
  assert.equal(model.threshold.truncated, echo.truncated)
  assert.equal(model.threshold.truncated, true)
  assert.equal(model.threshold.badge, echo.badge)
  assert.equal(model.threshold.badge, '已截断')
  assert.match(model.threshold.truncationNotice, /安全余量/u)
  assert.equal(model.threshold.effectivePercent, 87.2)
  assert.equal(model.threshold.markerPercent, 87.2)
  assert.equal(model.threshold.text, '压缩阈值 111.6K token（87.2%）')
})

test('#14 面板 view-model：压缩账本三行（次数/摘要占用/最近一次节省）', () => {
  const model = core.contextPanelViewModel(makePayload())
  assert.equal(model.ledger.hasHistory, true)
  assert.deepEqual(model.ledger.rows, [
    { key: 'count', label: '累计压缩', value: '2 次', sub: '' },
    { key: 'summary', label: '摘要占用', value: '6.8K token', sub: '硬规则 1.2K token' },
    { key: 'saving', label: '最近一次节省', value: '省 122.4K token', sub: '153.6K → 31.2K · 自动 · 12 步 · 1.3s' },
  ])
  assert.equal(model.compaction.saving, 122400)
  assert.equal(model.compaction.hasStats, true)
})

test('#14 面板 view-model：无压缩历史时账本为空状态，仍展示占用条与阈值', () => {
  const payload = makePayload({ compaction: { count: 0, hasHistory: false, latest: null, currentSummary: { available: false, seq: null, tokens: 0, hardRulesTokens: 0 } } })
  const model = core.contextPanelViewModel(payload)
  assert.equal(model.ledger.hasHistory, false)
  assert.deepEqual(model.ledger.rows, [])
  assert.equal(model.ledger.emptyText, '暂无压缩记录')
  assert.equal(model.compaction.countText, '0 次')
  assert.equal(model.threshold.markerPercent, 87.2)

  const tree = core.renderContextPanel(h, model, FakeCard)
  assert.equal(textOf(tree).includes('暂无压缩记录'), true)
  assert.equal(findAll(tree, node => node.props['data-kt-context-ledger'] === 'empty').length, 1)
  assert.equal(findAll(tree, node => node.props['data-kt-context-ledger-row'] !== undefined).length, 0)
  assert.equal(findAll(tree, node => node.props['data-kt-context-seg'] !== undefined).length, 3)
  assert.equal(findAll(tree, node => node.props['data-kt-context-threshold-line'] !== undefined).length, 1)
})

test('#14 面板 view-model：旧日志缺 stats / 缺字段容错，最近一次节省显示未记录且摘要占用仍显示', () => {
  const legacy = makePayload({ compaction: { count: 1, hasHistory: true, latest: { seq: 10, stats: null }, currentSummary: { available: true, seq: 10, tokens: 6800, hardRulesTokens: 0 } } })
  const model = core.contextPanelViewModel(legacy)
  assert.equal(model.ledger.hasHistory, true)
  assert.equal(model.compaction.hasStats, false)
  assert.equal(model.compaction.saving, null)
  assert.deepEqual(model.ledger.rows, [
    { key: 'count', label: '累计压缩', value: '1 次', sub: '' },
    { key: 'summary', label: '摘要占用', value: '6.8K token', sub: '' },
    { key: 'saving', label: '最近一次节省', value: '未记录', sub: '' },
  ])
  const tree = core.renderContextPanel(h, model, FakeCard)
  const text = textOf(tree)
  assert.equal(text.includes('未记录'), true)
  assert.equal(text.includes('1 次'), true)
  assert.equal(text.includes('硬规则'), false)

  const partial = makePayload({ compaction: { count: 1, hasHistory: true, latest: { seq: 10, stats: { mode: 'manual', tokensBefore: 50000 } }, currentSummary: { available: true, seq: 10, tokens: 6800, hardRulesTokens: 1200 } } })
  const partialModel = core.contextPanelViewModel(partial)
  assert.equal(partialModel.compaction.saving, null)
  assert.equal(partialModel.ledger.rows[2].value, '未记录')
  assert.equal(partialModel.ledger.rows[2].sub, '手动')
  assert.doesNotThrow(() => core.renderContextPanel(h, partialModel, FakeCard))

  const noStatsFields = makePayload({ compaction: { count: 1, hasHistory: true, latest: { seq: 10, stats: { tokensBefore: 'bad', tokensAfter: -1, durationMs: NaN } }, currentSummary: { available: true, seq: 10, tokens: 0, hardRulesTokens: 0 } } })
  const broken = core.contextPanelViewModel(noStatsFields)
  assert.equal(broken.compaction.hasStats, false)
  assert.equal(broken.ledger.rows[2].value, '未记录')
  // 摘要被回退移出上下文：仍有压缩次数，但摘要占用显示占位与说明。
  const hiddenSummary = core.contextPanelViewModel(makePayload({ compaction: { count: 1, hasHistory: true, latest: { seq: 10, stats: null }, currentSummary: { available: false, seq: null, tokens: 0, hardRulesTokens: 0 } } }))
  assert.equal(hiddenSummary.ledger.rows[1].value, '—')
  assert.equal(hiddenSummary.ledger.rows[1].sub, '当前上下文无摘要')
})

test('#14 面板渲染：卡片在顶部、分类色块 + 阈值线 + 账本三行，并带读屏标签', () => {
  const model = core.contextPanelViewModel(makePayload())
  const tree = core.renderContextPanel(h, model, FakeCard)
  assert.equal(tree.type, FakeCard)
  assert.equal(tree.props.title, '上下文占用')
  assert.equal(tree.props.icon, 'shield')
  assert.equal(tree.props.iconTone, 'cyan')
  const panel = findAll(tree, node => node.props['data-kt-context-panel'] !== undefined)
  assert.equal(panel.length, 1)
  assert.deepEqual(panel[0].props, { className: 'kt-r-context-panel', 'data-kt-context-panel': '' })

  const bars = findAll(tree, node => node.props['data-kt-context-bar'] !== undefined)
  assert.equal(bars.length, 1)
  assert.equal(bars[0].props.role, 'img')
  assert.match(bars[0].props['aria-label'], /上下文占用 96K token \/ 128K token/u)
  assert.match(bars[0].props['aria-label'], /已用 75%/u)
  assert.match(bars[0].props['aria-label'], /系统 12K，工具 18K，消息 66K/u)
  assert.match(bars[0].props['aria-label'], /压缩阈值 111\.6K token（87\.2%）/u)
  assert.match(bars[0].props['aria-label'], /安全余量截断/u)
  assert.equal(findAll(tree, node => node.type === 'div' && node.props['data-kt-context-bar'] !== undefined).length, 1)

  const segments = findAll(tree, node => node.props['data-kt-context-seg'] !== undefined)
  assert.deepEqual(segments.map(node => node.props['data-kt-context-seg']), ['system', 'tools', 'messages'])
  assert.deepEqual(segments.map(node => node.props.style.width), ['9.375%', '14.063%', '51.563%'])
  assert.deepEqual(segments.map(node => node.props.className), [
    'kt-r-context-seg kt-r-context-seg-system',
    'kt-r-context-seg kt-r-context-seg-tools',
    'kt-r-context-seg kt-r-context-seg-messages',
  ])
  const lines = findAll(tree, node => node.props['data-kt-context-threshold-line'] !== undefined)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].props.style.left, '87.2%')
  assert.equal(lines[0].props['aria-hidden'], 'true')

  const legend = findAll(tree, node => node.props.className === 'kt-r-context-legend')[0]
  assert.equal(legend.children.length, 3)
  assert.deepEqual(legend.children.map(textOf), ['系统12K', '工具18K', '消息66K'])
  assert.deepEqual(findAll(legend, node => /kt-r-context-swatch-/.test(node.props.className || '')).map(node => node.props.className), [
    'kt-r-context-swatch kt-r-context-swatch-system',
    'kt-r-context-swatch kt-r-context-swatch-tools',
    'kt-r-context-swatch kt-r-context-swatch-messages',
  ])

  const badge = findAll(tree, node => node.props['data-kt-context-truncated'] !== undefined)
  assert.equal(badge.length, 1)
  assert.equal(badge[0].props['data-kt-context-truncated'], 'true')
  assert.equal(textOf(badge[0]), '已截断')
  assert.match(badge[0].props.title, /安全余量截断/u)

  const rows = findAll(tree, node => node.props['data-kt-context-ledger-row'] !== undefined)
  assert.deepEqual(rows.map(node => node.props['data-kt-context-ledger-row']), ['count', 'summary', 'saving'])
  assert.deepEqual(rows.map(textOf), [
    '累计压缩2 次',
    '摘要占用6.8K token硬规则 1.2K token',
    '最近一次节省省 122.4K token153.6K → 31.2K · 自动 · 12 步 · 1.3s',
  ])
})

test('#14 面板 view-model：原生/百分比阈值与设置页回显一致；未截断不显示截断徽标', () => {
  const nativeUsage = { thresholdMode: 'native', thresholdPercent: 0, thresholdTokens: 0, effectiveThresholdTokens: 50000, headroomTokens: 0, thresholdTruncated: false }
  const nativePayload = makePayload({
    usage: nativeUsage,
    threshold: { mode: 'native', percent: 0, tokens: 0, effectiveThresholdTokens: 50000, effectivePercent: 39.06, headroomTokens: 0, thresholdTruncated: false },
  })
  const nativeModel = core.contextPanelViewModel(nativePayload)
  const nativeEcho = core.compactThresholdView({ thresholdPercent: 0, thresholdTokens: 0, usage: nativePayload.usage })
  assert.equal(nativeModel.threshold.mode, 'native')
  assert.equal(nativeModel.threshold.headline, nativeEcho.headline)
  assert.equal(nativeModel.threshold.effectiveTokens, 50000)
  assert.equal(nativeModel.threshold.effectivePercent, 39.06)
  assert.equal(nativeModel.threshold.markerPercent, 39.06)
  assert.equal(nativeModel.threshold.truncated, nativeEcho.truncated)
  assert.equal(nativeModel.threshold.truncated, false)
  assert.equal(nativeModel.threshold.badge, nativeEcho.badge)
  assert.equal(nativeModel.threshold.text, '原生阈值 50K token（39.1%）')

  const percentUsage = { thresholdMode: 'percent', thresholdPercent: 40, thresholdTokens: 0, effectiveThresholdTokens: 51200, headroomTokens: 0, thresholdTruncated: false }
  const percentPayload = makePayload({
    usage: percentUsage,
    threshold: { mode: 'percent', percent: 40, tokens: 0, effectiveThresholdTokens: 51200, effectivePercent: 40, headroomTokens: 0, thresholdTruncated: false },
  })
  const percentModel = core.contextPanelViewModel(percentPayload)
  const percentEcho = core.compactThresholdView({ thresholdPercent: 40, thresholdTokens: 0, usage: percentPayload.usage })
  assert.equal(percentModel.threshold.mode, 'percent')
  assert.equal(percentModel.threshold.headline, percentEcho.headline)
  assert.equal(percentModel.threshold.configuredPercent, percentEcho.configuredPercent)
  assert.equal(percentModel.threshold.effectiveTokens, percentEcho.effectiveTokens)
  assert.equal(percentModel.threshold.effectivePercent, 40)
  assert.equal(percentModel.threshold.markerPercent, 40)
  assert.equal(percentModel.threshold.truncated, percentEcho.truncated)
  assert.equal(percentModel.threshold.truncated, false)
  assert.equal(percentModel.threshold.badge, '')
  assert.equal(percentModel.threshold.text, '压缩阈值 51.2K token（40%）')
  const tree = core.renderContextPanel(h, percentModel, FakeCard)
  assert.equal(findAll(tree, node => node.props['data-kt-context-threshold-line'] !== undefined).length, 1)
  assert.equal(findAll(tree, node => node.props['data-kt-context-truncated'] !== undefined).length, 0)
})

test('#14 面板 view-model：缺字段/异常输入不崩溃，不臆造阈值线', () => {
  assert.equal(core.contextPanelViewModel(null), null)
  assert.equal(core.contextPanelViewModel(undefined), null)
  assert.equal(core.contextPanelViewModel({}), null)
  assert.equal(core.contextPanelViewModel({ usage: 'bad' }), null)

  const empty = core.contextPanelViewModel({ usage: {} })
  assert.equal(empty.usage.percent, null)
  assert.equal(empty.usage.usedText, '—')
  assert.equal(empty.breakdown.available, false)
  assert.deepEqual(empty.breakdown.segments.map(s => [s.width, s.valueText]), [[0, '—'], [0, '—'], [0, '—']])
  assert.equal(empty.threshold.markerPercent, null)
  assert.equal(empty.threshold.text, '原生阈值 —')
  assert.equal(empty.ledger.hasHistory, false)
  const tree = core.renderContextPanel(h, empty, FakeCard)
  assert.equal(findAll(tree, node => node.props['data-kt-context-threshold-line'] !== undefined).length, 0)
  assert.equal(findAll(tree, node => node.props['data-kt-context-seg'] !== undefined).every(node => node.props.style.width === '0%'), true)

  // provider 未上报分类：总数仍在，分类占位为 — 且宽度为 0。
  const noBreakdown = core.contextPanelViewModel(makePayload({ breakdownAvailable: false, breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } }))
  assert.equal(noBreakdown.usage.usedText, '96K token')
  assert.equal(noBreakdown.breakdown.available, false)
  assert.deepEqual(noBreakdown.breakdown.segments.map(s => [s.width, s.valueText]), [[0, '—'], [0, '—'], [0, '—']])
  const noBreakdownTree = core.renderContextPanel(h, noBreakdown, FakeCard)
  assert.equal(findAll(noBreakdownTree, node => node.props['data-kt-context-seg'] !== undefined).every(node => node.props.style.width === '0%'), true)
  assert.equal(textOf(noBreakdownTree).includes('96K token / 128K token'), true)
})

test('#14 面板刷新：隐藏区间签名变化触发广播，订阅可退订；不依赖轮询', () => {
  assert.equal(core.contextPanelCompactionSignal(undefined), '')
  assert.equal(core.contextPanelCompactionSignal([]), '')
  const before = [{ startSeq: 1, endSeq: 2, markerSeq: 3 }]
  assert.equal(core.contextPanelCompactionSignal(before), '1:2:3')
  const after = before.concat([{ startSeq: 4, endSeq: 5, markerSeq: 6 }])
  assert.notEqual(core.contextPanelCompactionSignal(after), core.contextPanelCompactionSignal(before))

  const previousWindow = globalThis.window
  const target = new EventTarget()
  globalThis.window = target
  try {
    const seen = []
    const off = core.subscribeContextPanelRefresh(detail => seen.push(detail))
    target.dispatchEvent(new Event('unrelated'))
    assert.deepEqual(seen, [])
    core.notifyContextPanelRefresh({ sessionId: 's1' })
    assert.deepEqual(seen, [{ sessionId: 's1' }])
    target.dispatchEvent(new CustomEvent('kt-rewind:context-panel-refresh', { detail: { sessionId: 's2' } }))
    assert.deepEqual(seen, [{ sessionId: 's1' }, { sessionId: 's2' }])
    off()
    core.notifyContextPanelRefresh({ sessionId: 's3' })
    assert.equal(seen.length, 2)
    off()
    // 无 window 环境（SSR/测试）静默降级。
    globalThis.window = undefined
    assert.doesNotThrow(() => core.notifyContextPanelRefresh({ sessionId: 's1' }))
    assert.equal(typeof core.subscribeContextPanelRefresh(() => {}), 'function')
  } finally {
    globalThis.window = previousWindow
  }
})
