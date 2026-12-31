  // ============================================================================
  // client/src/04-compact-threshold-view.js — 压缩阈值视图模型（tokens / 百分比 / 原生三态）
  // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
  // ============================================================================
  var COMPACT_THRESHOLD_HEADROOM_DEFAULT = 16384
  var COMPACT_THRESHOLD_MAX_TOKENS = 2000000
  var COMPACT_THRESHOLD_CHIPS = [
    { label: '原生默认', value: 0 },
    { label: '40% 省流', value: 40 },
    { label: '50% 均衡', value: 50 },
    { label: '67% 晚压', value: 67 },
    { label: '80% 极限', value: 80 },
  ]

  function compactThresholdInt(value, min, max) {
    var n
    if (typeof value === 'number') n = value
    else if (typeof value === 'string' && value.trim() !== '') n = Number(value.trim())
    else return 0
    return Number.isInteger(n) && n >= min && n <= max ? n : 0
  }

  function compactThresholdPreviewPercent(value) {
    var n
    if (typeof value === 'number') n = value
    else if (typeof value === 'string' && value.trim() !== '') n = Number(value.trim())
    else return 0
    if (!isFiniteNumber(n) || n <= 0) return 0
    return Math.max(1, Math.min(99, Math.round(n)))
  }

  function compactThresholdEffectivePercent(effective, window) {
    if (!(window > 0) || !isFiniteNumber(effective)) return null
    var p = Math.round((effective / window * 1000)) / 10
    return isFiniteNumber(p) ? p : null
  }

  function compactThresholdNumberText(value) {
    return String(Math.round(value * 10) / 10)
  }

  /**
   * 设置页触发阈值的单一视图模型：大字、滑块、快捷档位、占位符、提示、截断回显与禁用态全部由此派生。
   * 语义与 server resolveThresholdState 对齐：tokens > percent > native；headroom 截断后按真实生效阈值展示。
   * @param {{thresholdPercent?: unknown, thresholdTokens?: unknown, usage?: Record<string, any>, sliderPreview?: unknown, busy?: unknown, saved?: unknown}} input - 设置载荷与交互态。
   * @returns {Record<string, any>} 视图模型。
   */
  function compactThresholdView(input) {
    var cfg = input && typeof input === 'object' ? input : {}
    var usage = cfg.usage && typeof cfg.usage === 'object' ? cfg.usage : {}
    var configuredTokens = compactThresholdInt(cfg.thresholdTokens, 1, COMPACT_THRESHOLD_MAX_TOKENS)
    var configuredPercent = compactThresholdInt(cfg.thresholdPercent, 1, 99)
    var mode = configuredTokens > 0 ? 'tokens' : configuredPercent > 0 ? 'percent' : 'native'
    var window = isFiniteNumber(usage.contextWindow) && usage.contextWindow > 0 ? usage.contextWindow : 0
    var headroom = isFiniteNumber(usage.headroomTokens) && usage.headroomTokens >= 0 ? usage.headroomTokens : COMPACT_THRESHOLD_HEADROOM_DEFAULT
    var previewPercent = compactThresholdPreviewPercent(cfg.sliderPreview)
    var previewing = previewPercent > 0
    var displayMode = previewing ? 'percent' : mode
    var displayPercent = displayMode === 'percent' ? (previewing ? previewPercent : configuredPercent) : 0
    var busy = cfg.busy === true
    var saved = cfg.saved === true

    function resolveEffective(kind, percent, tokens) {
      var rawTokens = 0
      var effective = 0
      var truncated = false
      var cap = window > 0 ? Math.max(0, window - headroom) : 0
      if (kind === 'tokens') {
        if (window > 0) {
          rawTokens = tokens
          effective = Math.min(tokens, cap)
          truncated = tokens > cap
        } else {
          rawTokens = tokens
          effective = tokens
        }
      } else if (kind === 'percent') {
        if (window > 0) {
          rawTokens = Math.floor(window * percent / 100)
          effective = Math.min(rawTokens, cap)
          truncated = rawTokens > cap
        }
      }
      // server 载荷与当前配置同模式时优先采信（避免客户端 headroom 常量与 server 漂移）；过期/异模式载荷忽略。
      if (!previewing && usage.thresholdMode === kind) {
        var sameConfig = kind === 'tokens'
          ? compactThresholdInt(usage.thresholdTokens, 1, COMPACT_THRESHOLD_MAX_TOKENS) === tokens
          : kind === 'percent' ? compactThresholdInt(usage.thresholdPercent, 1, 99) === percent : true
        if (sameConfig) {
          if (typeof usage.thresholdTruncated === 'boolean') truncated = usage.thresholdTruncated
          if ((kind === 'tokens' || truncated) && isFiniteNumber(usage.effectiveThresholdTokens) && usage.effectiveThresholdTokens >= 0) {
            effective = usage.effectiveThresholdTokens
          }
        }
      }
      effective = isFiniteNumber(effective) ? Math.max(0, Math.floor(effective)) : 0
      return { rawTokens: isFiniteNumber(rawTokens) ? Math.max(0, Math.floor(rawTokens)) : 0, effectiveTokens: effective, truncated: truncated === true }
    }

    var resolved = displayMode === 'tokens'
      ? resolveEffective('tokens', 0, configuredTokens)
      : displayMode === 'percent'
        ? resolveEffective('percent', displayPercent, 0)
        : { rawTokens: 0, effectiveTokens: 0, truncated: false }
    var meta = compactThresholdMeta(displayMode === 'percent' ? displayPercent : 0)
    var effectivePercent = displayMode === 'native' ? null : compactThresholdEffectivePercent(resolved.effectiveTokens, window)

    var hero
    if (displayMode === 'native') hero = '原生'
    else if (displayMode === 'tokens') hero = resolved.effectiveTokens + ' token'
    else if (resolved.truncated) hero = resolved.effectiveTokens + ' token'
    else hero = meta.percent + '%'

    var headline
    var detail
    var badge
    var tone
    var truncationNotice = null
    if (displayMode === 'native') {
      headline = meta.headline
      detail = meta.detail
      badge = meta.badge
      tone = meta.tone
    } else if (displayMode === 'tokens') {
      if (resolved.truncated) {
        headline = '实际在 ' + resolved.effectiveTokens + ' token 时压缩'
        detail = '上下文窗口 ' + window + ' token 扣除安全余量 ' + headroom + ' token 后，实际生效 ' + resolved.effectiveTokens + ' token（原设置 ' + configuredTokens + ' token）；拖动滑块或点击百分比档位会切换为百分比阈值并清除绝对阈值。'
        badge = '已截断'
        tone = 'warn'
        truncationNotice = '已按安全余量截断：配置 ' + configuredTokens + ' token，实际生效 ' + resolved.effectiveTokens + ' token'
      } else {
        headline = '绝对阈值 ' + configuredTokens + ' token'
        detail = '上下文用量达到 ' + configuredTokens + ' token 时自动压缩；拖动滑块或点击百分比档位会切换为百分比阈值并清除绝对阈值。'
        badge = '绝对阈值'
        tone = 'neutral'
      }
    } else {
      if (resolved.truncated) {
        var effPctText = effectivePercent === null ? '不足 1%' : compactThresholdNumberText(effectivePercent) + '%'
        headline = '实际在 ' + effPctText + ' 即压缩（' + resolved.effectiveTokens + ' token）'
        detail = '上下文窗口 ' + window + ' token 扣除安全余量 ' + headroom + ' token 后，实际生效 ' + resolved.effectiveTokens + ' token；原设置 ' + meta.percent + '% 约 ' + resolved.rawTokens + ' token。'
        badge = '已截断'
        tone = 'warn'
        truncationNotice = '已按安全余量截断：设置 ' + meta.percent + '% 约 ' + resolved.rawTokens + ' token，实际生效 ' + resolved.effectiveTokens + ' token'
      } else {
        headline = meta.headline
        detail = meta.detail
        badge = meta.badge
        tone = meta.tone
      }
    }

    var statusKind = busy ? 'saving' : saved ? 'saved' : 'badge'
    var statusText = busy ? '保存中…' : saved ? '已生效' : badge
    var badgeTone = statusKind === 'saving'
      ? 'neutral'
      : statusKind === 'saved'
        ? 'good'
        : tone === 'warn' ? 'warn' : tone === 'good' ? 'accent' : 'neutral'

    var chips = COMPACT_THRESHOLD_CHIPS.map(function (chip) {
      var selected
      if (displayMode === 'native') selected = chip.value === 0
      else if (displayMode === 'percent') selected = chip.value > 0 && chip.value === meta.percent
      else selected = false
      var action = chip.value === 0
        ? (configuredTokens > 0 ? { kind: 'clearTokens' } : { kind: 'setPercent', percent: 0 })
        : { kind: 'setPercent', percent: chip.value }
      return { key: chip.value, label: chip.label, value: chip.value, selected: selected, disabled: busy, action: action }
    })

    var sliderValue = displayMode === 'percent' ? meta.sliderValue : 80
    var sliderIsNative = displayMode !== 'percent'
    var sliderAriaValueText
    if (displayMode === 'tokens') {
      sliderAriaValueText = resolved.truncated
        ? '绝对阈值 ' + configuredTokens + ' token（实际生效 ' + resolved.effectiveTokens + ' token），拖动切换为百分比'
        : '绝对阈值 ' + configuredTokens + ' token，拖动切换为百分比'
    } else if (displayMode === 'percent') {
      sliderAriaValueText = resolved.truncated
        ? '当前实际生效 ' + resolved.effectiveTokens + ' token（约 ' + compactThresholdNumberText(effectivePercent === null ? 0 : effectivePercent) + '%），拖动切换为百分比'
        : '触发压缩的上下文占比 ' + meta.percent + '%'
    } else {
      sliderAriaValueText = '原生默认触发时机，拖动切换为百分比'
    }

    var percentPlaceholder = mode === 'native' ? '跟随原生' : mode === 'tokens' ? '未启用百分比' : '1–99'
    var tokensPlaceholder = mode === 'tokens' ? String(configuredTokens) : '未设置'
    var percentHint = mode === 'tokens'
      ? '当前为绝对阈值；填入 1–99 并应用会切换为百分比阈值'
      : mode === 'percent'
        ? '0 或留空 = 恢复跟随原生（1–99 整数）'
        : '1–99 整数；0 或留空 = 跟随原生'

    return {
      mode: mode,
      displayMode: displayMode,
      previewing: previewing,
      configuredPercent: configuredPercent,
      configuredTokens: configuredTokens,
      contextWindow: window,
      headroomTokens: headroom,
      rawTokens: resolved.rawTokens,
      effectiveTokens: resolved.effectiveTokens,
      effectivePercent: effectivePercent,
      truncated: resolved.truncated,
      truncationNotice: truncationNotice,
      hero: hero,
      headline: headline,
      detail: detail,
      badge: badge,
      tone: tone,
      badgeTone: badgeTone,
      statusKind: statusKind,
      statusText: statusText,
      sliderValue: sliderValue,
      sliderFill: (((sliderValue - 20) / 75) * 100).toFixed(2) + '%',
      sliderIsNative: sliderIsNative,
      sliderAriaValueText: sliderAriaValueText,
      sliderDisabled: busy,
      disabled: busy,
      chips: chips,
      percentPlaceholder: percentPlaceholder,
      tokensPlaceholder: tokensPlaceholder,
      percentHint: percentHint,
    }
  }
