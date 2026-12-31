import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

await import('./index.js')
const core = globalThis.__ktRewindInternals

const WINDOWS = [8000, 16384, 32000, 128000, 1000000]
const HEADROOM = 16384
const PERCENTS = [40, 50, 67, 80]
const TOKENS = [50000, 990000]
const CHIP_VALUES = [0, 40, 50, 67, 80]

// 与 server resolveThresholdState 同语义的测试夹具（只用于生成 usage 载荷）。
function resolveServerThreshold({ mode, percent = 0, tokens = 0, window }) {
  const headroom = HEADROOM
  if (mode === 'tokens') {
    const cap = Math.max(0, window - headroom)
    const effective = Math.min(tokens, cap)
    return {
      thresholdMode: 'tokens', thresholdTokens: tokens, thresholdPercent: 0,
      effectiveThresholdTokens: effective, thresholdTruncated: tokens > cap,
      headroomTokens: headroom, contextWindow: window,
    }
  }
  if (mode === 'percent') {
    const raw = Math.floor(window * percent / 100)
    const cap = Math.max(0, window - headroom)
    const effective = Math.min(raw, cap)
    const truncated = raw > cap
    return {
      thresholdMode: 'percent', thresholdTokens: 0, thresholdPercent: percent,
      thresholdTruncated: truncated, headroomTokens: headroom, contextWindow: window,
      ...(truncated ? { effectiveThresholdTokens: effective } : {}),
    }
  }
  return {
    thresholdMode: 'native', thresholdTokens: 0, thresholdPercent: 0,
    thresholdTruncated: false, headroomTokens: headroom, contextWindow: window,
  }
}

function buildInput({ mode, percent = 0, tokens = 0, window, busy = false, saved = false, sliderPreview = null }) {
  const usage = window > 0 ? resolveServerThreshold({ mode, percent, tokens, window }) : undefined
  return {
    thresholdPercent: mode === 'percent' ? percent : 0,
    thresholdTokens: mode === 'tokens' ? tokens : 0,
    usage,
    sliderPreview,
    busy,
    saved,
  }
}

function walkStrings(value, visit, keyPath = 'view') {
  if (typeof value === 'string') { visit(value, keyPath); return }
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${keyPath} 必须是有限数字，实际 ${value}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walkStrings(item, visit, `${keyPath}[${i}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assert.notEqual(v, undefined, `${keyPath}.${k} 不应为 undefined`)
      walkStrings(v, visit, `${keyPath}.${k}`)
    }
  }
}

function assertCleanView(view, label) {
  assert.ok(view && typeof view === 'object', `${label}: 视图模型必须是对象`)
  walkStrings(view, (text, where) => {
    assert.ok(!/undefined|NaN|Infinity|null/.test(text), `${label}: ${where} 出现非法文本 "${text}"`)
    assert.notEqual(text.trim(), '', `${label}: ${where} 不应为空字符串`)
  })
}

test('矩阵：{native,percent,tokens} × 窗口 × 截断 × busy 均无 undefined/NaN 且文案完整', () => {
  assert.equal(typeof core.compactThresholdView, 'function', '缺少客户端单一视图模型 compactThresholdView')
  let count = 0
  for (const window of WINDOWS) {
    for (const busy of [false, true]) {
      for (const saved of [false, true]) {
        const cases = [{ mode: 'native' }]
        for (const percent of PERCENTS) cases.push({ mode: 'percent', percent })
        for (const tokens of TOKENS) cases.push({ mode: 'tokens', tokens })
        for (const c of cases) {
          const label = `${c.mode}/${c.percent || c.tokens || ''}/W=${window}/busy=${busy}/saved=${saved}`
          const view = core.compactThresholdView(buildInput({ ...c, window, busy, saved }))
          assertCleanView(view, label)
          assert.ok(['native', 'percent', 'tokens'].includes(view.mode), `${label}: mode=${view.mode}`)
          assert.equal(view.displayMode, view.mode, `${label}: 无预览时 displayMode 应等于 mode`)
          assert.equal(view.disabled, busy, `${label}: disabled 应跟 busy 一致`)
          assert.equal(view.sliderDisabled, busy, `${label}: 滑块禁用应跟 busy 一致`)
          assert.equal(view.chips.length, 5, `${label}: 应有 5 个快捷档位`)
          for (const chip of view.chips) {
            assert.ok(typeof chip.label === 'string' && chip.label.length > 0, `${label}: 档位缺少 label`)
            assert.equal(chip.disabled, busy, `${label}: 档位禁用应跟 busy 一致`)
            assert.ok(chip.action && typeof chip.action.kind === 'string', `${label}: 档位缺少 action`)
          }
          assert.equal(view.statusKind, busy ? 'saving' : saved ? 'saved' : 'badge', `${label}: statusKind`)
          assert.equal(view.statusText, busy ? '保存中…' : saved ? '已生效' : view.badge, `${label}: statusText`)
          assert.ok(typeof view.hero === 'string' && view.hero.trim() !== '', `${label}: hero 为空`)
          assert.ok(typeof view.headline === 'string' && view.headline.trim() !== '', `${label}: headline 为空`)
          assert.ok(typeof view.detail === 'string' && view.detail.trim() !== '', `${label}: detail 为空`)
          assert.ok(typeof view.percentPlaceholder === 'string' && view.percentPlaceholder.trim() !== '', `${label}: percentPlaceholder 为空`)
          assert.ok(typeof view.tokensPlaceholder === 'string' && view.tokensPlaceholder.trim() !== '', `${label}: tokensPlaceholder 为空`)
          assert.ok(typeof view.percentHint === 'string' && view.percentHint.trim() !== '', `${label}: percentHint 为空`)
          assert.ok(['neutral', 'good', 'warn', 'accent'].includes(view.badgeTone), `${label}: badgeTone=${view.badgeTone}`)
          assert.equal(typeof view.truncated, 'boolean', `${label}: truncated 应为布尔`)
          count += 1
        }
      }
    }
  }
  assert.equal(count, WINDOWS.length * 2 * 2 * (1 + PERCENTS.length + TOKENS.length))
})

test('原生模式：大字与选中态指向原生默认，点击原生档位回归原生、点击百分比档位切百分比', () => {
  for (const window of WINDOWS) {
    const view = core.compactThresholdView(buildInput({ mode: 'native', window }))
    assert.equal(view.mode, 'native')
    assert.equal(view.hero, '原生')
    assert.equal(view.badge, '原生')
    assert.equal(view.truncated, false)
    assert.equal(view.truncationNotice, null)
    assert.equal(view.sliderValue, 80)
    assert.equal(view.sliderIsNative, true)
    assert.deepEqual(view.chips.map(c => c.selected), [true, false, false, false, false])
    assert.deepEqual(view.chips[0].action, { kind: 'setPercent', percent: 0 })
    assert.deepEqual(view.chips[4].action, { kind: 'setPercent', percent: 80 })
  }
})

test('百分比模式：未截断显示百分比，选中对应档位，实际生效 token 为窗口占比', () => {
  for (const window of WINDOWS) {
    for (const percent of PERCENTS) {
      const raw = Math.floor(window * percent / 100)
      const cap = Math.max(0, window - HEADROOM)
      if (raw > cap) continue
      const view = core.compactThresholdView(buildInput({ mode: 'percent', percent, window }))
      assert.equal(view.mode, 'percent')
      assert.equal(view.truncated, false)
      assert.equal(view.truncationNotice, null)
      assert.equal(view.hero, `${percent}%`, `W=${window} ${percent}%`)
      assert.match(view.headline, new RegExp(`${percent}%`))
      assert.equal(view.effectiveTokens, raw)
      assert.equal(view.sliderValue, Math.max(20, Math.min(95, percent)))
      assert.equal(view.sliderIsNative, false)
      assert.deepEqual(view.chips.map(c => c.selected), CHIP_VALUES.map(v => v === percent))
      for (const chip of view.chips) {
        assert.deepEqual(chip.action, { kind: 'setPercent', percent: chip.value })
      }
    }
  }
})

test('百分比模式被 headroom 截断：大字/标题/提示都显示真实生效阈值而非配置百分比', () => {
  const truncatedCases = []
  for (const window of WINDOWS) {
    for (const percent of PERCENTS) {
      const raw = Math.floor(window * percent / 100)
      const cap = Math.max(0, window - HEADROOM)
      if (raw > cap) truncatedCases.push({ window, percent, raw, effective: Math.min(raw, cap) })
    }
  }
  assert.ok(truncatedCases.length >= 5, '夹具应覆盖多个截断组合')
  for (const { window, percent, raw, effective } of truncatedCases) {
    for (const busy of [false, true]) {
      const view = core.compactThresholdView(buildInput({ mode: 'percent', percent, window, busy }))
      const label = `percent ${percent}% W=${window}`
      assert.equal(view.truncated, true, label)
      assert.equal(view.effectiveTokens, effective, label)
      assert.equal(view.hero, `${effective} token`, `${label}: 大字应显示真实生效 token`)
      assert.ok(view.headline.includes(String(effective)), `${label}: 标题应包含生效 token`)
      assert.match(view.headline, /实际/, label)
      assert.ok(view.truncationNotice && view.truncationNotice.includes(String(effective)), `${label}: 截断提示应含生效 token`)
      assert.ok(view.truncationNotice.includes(String(raw)), `${label}: 截断提示应含原配置折算 token`)
      assert.ok(view.truncationNotice.includes(`${percent}%`), `${label}: 截断提示应含原配置百分比`)
      assert.equal(view.badge, '已截断', label)
      assert.equal(view.tone, 'warn', label)
      assert.equal(view.badgeTone, busy ? 'neutral' : 'warn', label)
      assert.equal(view.truncated, true)
      assert.equal(view.sliderValue, Math.max(20, Math.min(95, percent)), label)
    }
  }
})

test('绝对阈值模式：大字显示绝对 token 数值，档位无选中，原生档位清除绝对阈值、百分比档位切百分比', () => {
  for (const window of WINDOWS) {
    for (const tokens of TOKENS) {
      const cap = Math.max(0, window - HEADROOM)
      const effective = Math.min(tokens, cap)
      const truncated = tokens > cap
      for (const busy of [false, true]) {
        const view = core.compactThresholdView(buildInput({ mode: 'tokens', tokens, window, busy }))
        const label = `tokens ${tokens} W=${window}`
        assert.equal(view.mode, 'tokens', label)
        assert.equal(view.displayMode, 'tokens', label)
        assert.equal(view.truncated, truncated, label)
        assert.equal(view.effectiveTokens, effective, label)
        assert.equal(view.hero, `${truncated ? effective : tokens} token`, label)
        assert.match(view.hero, /^\d+ token$/, label)
        assert.equal(view.sliderIsNative, true, label)
        assert.equal(view.sliderValue, 80, label)
        assert.match(view.sliderAriaValueText, /绝对阈值/, label)
        assert.match(view.sliderAriaValueText, new RegExp(String(tokens)), label)
        assert.match(view.sliderAriaValueText, /拖动切换为百分比/, label)
        assert.deepEqual(view.chips.map(c => c.selected), [false, false, false, false, false], label)
        assert.deepEqual(view.chips[0].action, { kind: 'clearTokens' }, label)
        for (const chip of view.chips.slice(1)) {
          assert.deepEqual(chip.action, { kind: 'setPercent', percent: chip.value }, label)
        }
        assert.match(view.percentHint, /绝对阈值/, label)
        if (truncated) {
          assert.equal(view.badge, '已截断', label)
          assert.equal(view.tone, 'warn', label)
          assert.equal(view.badgeTone, busy ? 'neutral' : 'warn', label)
          assert.ok(view.truncationNotice && view.truncationNotice.includes(String(effective)), label)
          assert.ok(view.truncationNotice.includes(String(tokens)), label)
          assert.ok(view.headline.includes(String(effective)), label)
          assert.ok(view.detail.includes(String(effective)), label)
        } else {
          assert.equal(view.badge, '绝对阈值', label)
          assert.equal(view.truncationNotice, null, label)
          assert.ok(view.headline.includes(String(tokens)), label)
          assert.ok(view.detail.includes(String(tokens)), label)
        }
      }
    }
  }
  // 极小窗口：安全余量吃满，生效 0 token，不得出现 undefined/NaN。
  for (const window of [8000, 16384]) {
    const view = core.compactThresholdView(buildInput({ mode: 'tokens', tokens: 50000, window }))
    assert.equal(view.effectiveTokens, 0)
    assert.equal(view.hero, '0 token')
    assert.ok(view.truncationNotice.includes('0 token'))
  }
})

test('滑块拖动预览：按百分比语义展示（含截断），档位选中跟随预览值', () => {
  for (const window of WINDOWS) {
    for (const preview of [20, 40, 67, 80, 95]) {
      const raw = Math.floor(window * preview / 100)
      const cap = Math.max(0, window - HEADROOM)
      const effective = Math.min(raw, cap)
      const truncated = raw > cap
      for (const mode of ['native', 'percent', 'tokens']) {
        const input = buildInput({ mode, percent: mode === 'percent' ? 50 : 0, tokens: mode === 'tokens' ? 50000 : 0, window, sliderPreview: preview })
        const view = core.compactThresholdView(input)
        const label = `preview ${preview}% ${mode} W=${window}`
        assert.equal(view.mode, mode, label)
        assert.equal(view.displayMode, 'percent', label)
        assert.equal(view.sliderValue, Math.max(20, Math.min(95, preview)), label)
        assert.equal(view.sliderIsNative, false, label)
        assert.equal(view.truncated, truncated, label)
        assert.equal(view.hero, truncated ? `${effective} token` : `${preview}%`, label)
        assert.deepEqual(view.chips.map(c => c.selected), CHIP_VALUES.map(v => v === preview), label)
        if (mode === 'tokens') assert.deepEqual(view.chips[0].action, { kind: 'clearTokens' }, label)
        else assert.deepEqual(view.chips[0].action, { kind: 'setPercent', percent: 0 }, label)
      }
    }
  }
})

test('保存中/刚保存状态：状态徽标由视图模型统一给出，控件禁用态一致', () => {
  const base = { mode: 'percent', percent: 50, window: 128000 }
  const idle = core.compactThresholdView({ ...buildInput(base), busy: false, saved: false })
  assert.equal(idle.statusKind, 'badge')
  assert.equal(idle.statusText, idle.badge)
  assert.equal(idle.badgeTone, 'accent')
  const busy = core.compactThresholdView({ ...buildInput(base), busy: true, saved: false })
  assert.equal(busy.statusKind, 'saving')
  assert.equal(busy.statusText, '保存中…')
  assert.equal(busy.badgeTone, 'neutral')
  assert.equal(busy.disabled, true)
  const saved = core.compactThresholdView({ ...buildInput(base), busy: false, saved: true })
  assert.equal(saved.statusKind, 'saved')
  assert.equal(saved.statusText, '已生效')
  assert.equal(saved.badgeTone, 'good')
  assert.equal(saved.disabled, false)
  // busy 优先于 saved
  const both = core.compactThresholdView({ ...buildInput(base), busy: true, saved: true })
  assert.equal(both.statusKind, 'saving')
})

test('残缺/过期 server 载荷兜底：缺失 usage、窗口未知、usage 与配置不同模式时仍按当前配置推导', () => {
  for (const mode of ['native', 'percent', 'tokens']) {
    const input = { thresholdPercent: mode === 'percent' ? 67 : 0, thresholdTokens: mode === 'tokens' ? 50000 : 0 }
    const view = core.compactThresholdView(input)
    assertCleanView(view, `no-usage/${mode}`)
    assert.equal(view.truncated, false, `no-usage/${mode}`)
    assert.equal(view.truncationNotice, null, `no-usage/${mode}`)
    if (mode === 'percent') assert.equal(view.hero, '67%')
    if (mode === 'tokens') assert.equal(view.hero, '50000 token')
  }
  for (const percent of [40, 50, 67, 80]) {
    const view = core.compactThresholdView({
      thresholdPercent: percent, thresholdTokens: 0,
      usage: { thresholdMode: 'percent', thresholdPercent: percent, headroomTokens: HEADROOM, contextWindow: 0, thresholdTruncated: false },
    })
    assertCleanView(view, `zero-window/${percent}`)
    assert.equal(view.hero, `${percent}%`)
    assert.equal(view.truncated, false)
  }
  // 过期 usage（上次是绝对阈值 120k 在 128k 窗口被截断），当前配置已切到 50% @ 128k：不得误报截断。
  const stale = core.compactThresholdView({
    thresholdPercent: 50, thresholdTokens: 0,
    usage: resolveServerThreshold({ mode: 'tokens', tokens: 120000, window: 128000 }),
  })
  assert.equal(stale.mode, 'percent')
  assert.equal(stale.truncated, false)
  assert.equal(stale.hero, '50%')
  assert.equal(stale.effectiveTokens, 64000)
  assert.equal(stale.truncationNotice, null)
})

test('非法输入兜底：负数/小数/非数字阈值回退原生，不产生非法数字', () => {
  const weird = [
    { thresholdPercent: -5, thresholdTokens: -1 },
    { thresholdPercent: 4.5, thresholdTokens: 1.2 },
    { thresholdPercent: 'abc', thresholdTokens: 'xyz' },
    { thresholdPercent: 100, thresholdTokens: 3_000_000 },
    { thresholdPercent: null, thresholdTokens: null, usage: { contextWindow: 'x', headroomTokens: -3 } },
  ]
  for (const input of weird) {
    const view = core.compactThresholdView(input)
    assertCleanView(view, JSON.stringify(input))
    assert.equal(view.mode, 'native')
    assert.equal(view.hero, '原生')
  }
})

test('渲染点只消费单一视图模型（renderCompactTab 不再自行派生阈值展示）', () => {
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  const start = source.indexOf('function renderCompactTab()')
  const end = source.indexOf('// 卡片：观测预警', start)
  assert.ok(start > 0 && end > start, '未定位到 renderCompactTab 阈值区域')
  const block = source.slice(start, end)
  assert.match(block, /compactThresholdView\(\{/, 'renderCompactTab 必须调用 compactThresholdView')
  assert.match(block, /view\.hero/, '大字必须消费视图模型 hero')
  assert.match(block, /view\.headline/, '标题必须消费视图模型 headline')
  assert.match(block, /view\.detail/, '说明必须消费视图模型 detail')
  assert.match(block, /view\.chips\.map/, '快捷档位必须消费视图模型 chips')
  assert.match(block, /view\.truncationNotice/, '截断回显必须消费视图模型 truncationNotice')
  assert.match(block, /view\.percentPlaceholder/, '百分比占位符必须消费视图模型')
  assert.match(block, /view\.tokensPlaceholder/, '绝对阈值占位符必须消费视图模型')
  assert.match(block, /view\.percentHint/, '百分比提示必须消费视图模型')
  assert.match(block, /view\.disabled/, '禁用态必须消费视图模型')
  assert.doesNotMatch(block, /compactThresholdMeta\(/, '渲染点不得自行调用 compactThresholdMeta 派生')
  assert.doesNotMatch(block, /tokensConfigured/, '渲染点不得自行判断 tokensConfigured')
  assert.doesNotMatch(block, /shownMeta/, '渲染点不得保留 shownMeta 派生')
  assert.doesNotMatch(block, /compactCfg\.usage\.thresholdTruncated/, '渲染点不得直接读取 server 截断字段')
})
