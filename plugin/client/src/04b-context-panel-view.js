      // ============================================================================
      // client/src/04b-context-panel-view.js — Context 面板（#14）：纯视图模型、占用条/账本渲染与刷新事件
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      var CONTEXT_PANEL_REFRESH_EVENT = 'kt-rewind:context-panel-refresh'
      var CONTEXT_PANEL_EMPTY_TEXT = '暂无压缩记录'

      function contextPanelNonNegative(value) {
        if (typeof value !== 'number' && typeof value !== 'string') return undefined
        if (typeof value === 'string' && value.trim() === '') return undefined
        var n = Number(value)
        if (!isFiniteNumber(n) || n < 0) return undefined
        return n
      }

      function contextPanelPercentText(value) {
        var n = Number(value)
        if (!isFiniteNumber(n)) return '—'
        return String(Math.round(n * 10) / 10)
      }

      function contextPanelStatNumber(stats, key) {
        if (!stats || typeof stats !== 'object') return undefined
        var n = contextPanelNonNegative(stats[key])
        return n === undefined ? undefined : Math.round(n)
      }

      function contextPanelModeLabel(mode) {
        if (mode === 'manual') return '手动'
        if (mode === 'auto') return '自动'
        if (mode === 'precompact-hit') return '预写命中'
        return typeof mode === 'string' ? mode : ''
      }

      function contextPanelDurationText(ms) {
        var n = contextPanelNonNegative(ms)
        if (n === undefined || n <= 0) return ''
        if (n < 1000) return String(Math.round(n)) + 'ms'
        var s = n / 1000
        return String(s >= 10 ? Math.round(s) : Math.round(s * 10) / 10) + 's'
      }

      /**
       * Context 面板视图模型：把 contextPanelGet 的读数转成占用条、阈值标记与三行压缩账本。
       * 数值与 contextUsageGet / 设置页 compactThresholdView 同源；统计缺失不外推。
       * @param {any} payload - contextPanelGet 返回值（可容错为空/缺字段）。
       * @returns {any} 视图模型；payload 不可用时返回 null。
       */
      function contextPanelViewModel(payload) {
        if (!payload || typeof payload !== 'object' || !payload.usage || typeof payload.usage !== 'object') return null
        var usage = payload.usage
        var thresholdRaw = payload.threshold && typeof payload.threshold === 'object' ? payload.threshold : {}
        var breakdownRaw = payload.breakdown && typeof payload.breakdown === 'object' ? payload.breakdown : {}
        var compactionRaw = payload.compaction && typeof payload.compaction === 'object' ? payload.compaction : {}

        var contextWindow = contextPanelNonNegative(usage.contextWindow) || 0
        var pressure = contextPanelNonNegative(usage.pressureTokens)
        var usedPercent = contextWindow > 0 && pressure !== undefined
          ? Math.round(pressure / contextWindow * 1000) / 10
          : null

        var breakdownAvailable = payload.breakdownAvailable === true
        var categories = [
          { key: 'system', label: '系统', className: 'kt-r-context-seg-system', swatchClass: 'kt-r-context-swatch-system', tokens: contextPanelNonNegative(breakdownRaw.systemTokens) || 0 },
          { key: 'tools', label: '工具', className: 'kt-r-context-seg-tools', swatchClass: 'kt-r-context-swatch-tools', tokens: contextPanelNonNegative(breakdownRaw.toolsTokens) || 0 },
          { key: 'messages', label: '消息', className: 'kt-r-context-seg-messages', swatchClass: 'kt-r-context-swatch-messages', tokens: contextPanelNonNegative(breakdownRaw.messageTokens) || 0 },
        ]
        var breakdownTotal = categories.reduce(function (sum, item) { return sum + item.tokens }, 0)
        var scale = contextWindow > 0 ? contextWindow : breakdownTotal
        var remaining = 100
        var segments = categories.map(function (item) {
          var percent = breakdownAvailable && scale > 0 ? item.tokens / scale * 100 : 0
          var width = Math.max(0, Math.min(remaining, percent))
          remaining = Math.max(0, remaining - width)
          return {
            key: item.key,
            label: item.label,
            tokens: item.tokens,
            valueText: breakdownAvailable ? formatTokenCount(item.tokens) : '—',
            width: Math.round(width * 1000) / 1000,
            className: item.className,
            swatchClass: item.swatchClass,
          }
        })

        // 阈值回显直接复用设置页同一视图模型，避免两处算法漂移。
        var echo = compactThresholdView({
          thresholdPercent: thresholdRaw.percent,
          thresholdTokens: thresholdRaw.tokens,
          usage: usage,
        })
        var effectiveTokens = contextPanelNonNegative(thresholdRaw.effectiveThresholdTokens)
        if (effectiveTokens === undefined || effectiveTokens <= 0) effectiveTokens = echo.effectiveTokens
        var effectivePercent = contextPanelNonNegative(thresholdRaw.effectivePercent)
        if (effectivePercent === undefined) effectivePercent = contextPanelNonNegative(echo.effectivePercent)
        if (effectivePercent === undefined && effectiveTokens > 0 && contextWindow > 0) {
          effectivePercent = Math.round(effectiveTokens / contextWindow * 1000) / 10
        }
        if (effectivePercent === undefined) effectivePercent = null
        var markerPercent = effectivePercent === null ? null : Math.max(0, Math.min(100, effectivePercent))
        var truncated = echo.truncated === true || thresholdRaw.thresholdTruncated === true
        var mode = echo.mode
        var percentLabel = effectivePercent === null ? '' : '（' + contextPanelPercentText(effectivePercent) + '%）'
        var valueText = effectiveTokens > 0 ? formatTokenCount(effectiveTokens) + ' token' : '—'
        var threshold = {
          mode: mode,
          percent: contextPanelNonNegative(thresholdRaw.percent) || 0,
          configuredPercent: echo.configuredPercent,
          configuredTokens: echo.configuredTokens,
          tokens: contextPanelNonNegative(thresholdRaw.tokens) || 0,
          effectiveTokens: effectiveTokens || 0,
          effectivePercent: effectivePercent,
          markerPercent: markerPercent,
          headroomTokens: contextPanelNonNegative(thresholdRaw.headroomTokens) || 0,
          truncated: truncated,
          badge: mode === 'native' ? echo.badge : (truncated ? echo.badge : ''),
          headline: echo.headline,
          truncationNotice: echo.truncationNotice || (truncated ? '已按 headroom 截断' : ''),
          text: (mode === 'native' ? '原生阈值 ' : '压缩阈值 ') + valueText + percentLabel,
        }

        var count = contextPanelStatNumber(compactionRaw, 'count') || 0
        var hasHistory = count > 0
        var currentSummary = compactionRaw.currentSummary && typeof compactionRaw.currentSummary === 'object' ? compactionRaw.currentSummary : {}
        var summaryAvailable = hasHistory && currentSummary.available === true
        var summaryTokens = contextPanelNonNegative(currentSummary.tokens) || 0
        var hardRulesTokens = contextPanelNonNegative(currentSummary.hardRulesTokens) || 0
        var latest = compactionRaw.latest && typeof compactionRaw.latest === 'object' ? compactionRaw.latest : null
        var stats = latest && latest.stats && typeof latest.stats === 'object' ? latest.stats : null
        var steps = contextPanelStatNumber(stats, 'stepsSummarized')
        var before = contextPanelStatNumber(stats, 'tokensBefore')
        var after = contextPanelStatNumber(stats, 'tokensAfter')
        var summaryStat = contextPanelStatNumber(stats, 'summaryTokens')
        var durationMs = contextPanelStatNumber(stats, 'durationMs')
        var modeLabel = stats ? contextPanelModeLabel(stats.mode) : ''
        var hasStats = Boolean(stats) && (steps !== undefined || before !== undefined || after !== undefined || summaryStat !== undefined || durationMs !== undefined || modeLabel !== '')
        var saving = before !== undefined && after !== undefined ? Math.max(0, before - after) : null
        var savingText = saving !== null ? '省 ' + formatTokenCount(saving) + ' token' : '未记录'
        var detailParts = []
        if (before !== undefined && after !== undefined) detailParts.push(formatTokenCount(before) + ' → ' + formatTokenCount(after))
        if (modeLabel !== '') detailParts.push(modeLabel)
        if (steps !== undefined && steps > 0) detailParts.push(String(steps) + ' 步')
        var durationText = contextPanelDurationText(durationMs)
        if (durationText !== '') detailParts.push(durationText)
        var savingSub = detailParts.join(' · ')

        var rows = []
        if (hasHistory) {
          rows.push({ key: 'count', label: '累计压缩', value: String(count) + ' 次', sub: '' })
          rows.push({
            key: 'summary',
            label: '摘要占用',
            value: summaryAvailable ? formatTokenCount(summaryTokens) + ' token' : '—',
            sub: summaryAvailable
              ? (hardRulesTokens > 0 ? '硬规则 ' + formatTokenCount(hardRulesTokens) + ' token' : '')
              : '当前上下文无摘要',
          })
          rows.push({ key: 'saving', label: '最近一次节省', value: savingText, sub: savingSub })
        }

        var barAriaParts = []
        barAriaParts.push('上下文占用 ' + (pressure === undefined ? '未知' : formatTokenCount(pressure) + ' token') + ' / ' + (contextWindow > 0 ? formatTokenCount(contextWindow) + ' token' : '未知窗口'))
        if (usedPercent !== null) barAriaParts.push('已用 ' + contextPanelPercentText(usedPercent) + '%')
        if (breakdownAvailable) {
          barAriaParts.push('系统 ' + formatTokenCount(segments[0].tokens) + '，工具 ' + formatTokenCount(segments[1].tokens) + '，消息 ' + formatTokenCount(segments[2].tokens))
        }
        barAriaParts.push(threshold.text + (truncated ? '（' + (threshold.truncationNotice || '已按 headroom 截断') + '）' : ''))

        return {
          usage: {
            pressureTokens: pressure === undefined ? null : pressure,
            contextWindow: contextWindow,
            percent: usedPercent,
            usedText: pressure === undefined ? '—' : formatTokenCount(pressure) + ' token',
            windowText: contextWindow > 0 ? formatTokenCount(contextWindow) + ' token' : '—',
            percentText: usedPercent === null ? '—' : contextPanelPercentText(usedPercent) + '%',
          },
          breakdown: {
            available: breakdownAvailable,
            totalTokens: breakdownTotal,
            segments: segments,
          },
          threshold: threshold,
          compaction: {
            count: count,
            countText: String(count) + ' 次',
            hasHistory: hasHistory,
            hasStats: hasStats,
            latest: latest,
            saving: saving,
            summary: {
              available: summaryAvailable,
              seq: isFiniteNumber(currentSummary.seq) ? currentSummary.seq : null,
              tokens: summaryTokens,
              hardRulesTokens: hardRulesTokens,
            },
          },
          ledger: {
            hasHistory: hasHistory,
            rows: rows,
            emptyText: CONTEXT_PANEL_EMPTY_TEXT,
          },
          aria: { bar: barAriaParts.join('；') },
        }
      }

      /**
       * 纯渲染：Context 面板卡片（占用条分类色块 + 阈值线 + 账本三行 / 空状态）。
       * @param {Function} createElement - React.createElement。
       * @param {any} model - contextPanelViewModel 的输出。
       * @param {any} [CardComponent] - 卡片外壳组件（宿主传入 KtCard；缺省退化为普通 section）。
       * @returns {any} 元素树或 null。
       */
      function renderContextPanel(createElement, model, CardComponent) {
        if (!model) return null
        var threshold = model.threshold
        var segmentNodes = model.breakdown.segments.map(function (segment) {
          return createElement('div', {
            key: segment.key,
            className: 'kt-r-context-seg ' + segment.className,
            style: { width: segment.width + '%' },
            title: segment.label + ' ' + segment.valueText + ' token',
            'data-kt-context-seg': segment.key,
          })
        })
        var barChildren = [createElement('div', { key: 'fill', className: 'kt-r-context-bar-fill' }, segmentNodes)]
        if (threshold.markerPercent !== null && threshold.markerPercent !== undefined) {
          barChildren.push(createElement('span', {
            key: 'threshold-line',
            className: 'kt-r-context-threshold-line',
            style: { left: threshold.markerPercent + '%' },
            'data-kt-context-threshold-line': '',
            'aria-hidden': 'true',
          }))
        }
        var legend = model.breakdown.segments.map(function (segment) {
          return createElement('span', { key: segment.key, className: 'kt-r-context-legend-item' },
            createElement('span', { className: 'kt-r-context-swatch ' + segment.swatchClass, 'aria-hidden': 'true' }),
            createElement('span', { className: 'kt-r-context-legend-label' }, segment.label),
            createElement('span', { className: 'kt-r-context-legend-value' }, segment.valueText))
        })
        var thresholdChildren = [
          createElement('span', { key: 'text', className: 'kt-r-context-threshold-text' }, threshold.text),
        ]
        if (threshold.badge) {
          thresholdChildren.push(createElement('span', {
            key: 'badge',
            className: 'kt-r-context-trunc' + (threshold.truncated ? ' kt-r-context-trunc-warn' : ''),
            title: threshold.truncated ? (threshold.truncationNotice || threshold.headline) : threshold.headline,
            'data-kt-context-truncated': threshold.truncated ? 'true' : 'false',
          }, threshold.badge))
        }
        var ledgerChildren = model.ledger.hasHistory
          ? model.ledger.rows.map(function (row) {
            return createElement('div', { key: row.key, className: 'kt-r-context-ledger-row', 'data-kt-context-ledger-row': row.key },
              createElement('span', { className: 'kt-r-context-ledger-label' }, row.label),
              createElement('span', { className: 'kt-r-context-ledger-main' },
                createElement('span', { className: 'kt-r-context-ledger-value' }, row.value),
                row.sub ? createElement('span', { className: 'kt-r-context-ledger-sub' }, row.sub) : null))
          })
          : [createElement('div', { key: 'empty', className: 'kt-r-context-empty' }, model.ledger.emptyText)]

        var body = createElement('div', { className: 'kt-r-context-panel', 'data-kt-context-panel': '' },
          createElement('div', { className: 'kt-r-context-head' },
            createElement('span', { className: 'kt-r-context-used' }, model.usage.usedText + ' / ' + model.usage.windowText),
            createElement('span', { className: 'kt-r-context-pct' }, model.usage.percentText)),
          createElement('div', {
            key: 'bar',
            className: 'kt-r-context-bar',
            role: 'img',
            'aria-label': model.aria.bar,
            'data-kt-context-bar': '',
          }, barChildren),
          createElement('div', { key: 'legend', className: 'kt-r-context-legend' }, legend),
          createElement('div', { key: 'threshold', className: 'kt-r-context-threshold-row' }, thresholdChildren),
          createElement('div', {
            key: 'ledger',
            className: 'kt-r-context-ledger',
            'data-kt-context-ledger': model.ledger.hasHistory ? 'rows' : 'empty',
          }, ledgerChildren))

        return createElement(CardComponent || 'section', {
          className: 'kt-r-context-card',
          title: '上下文占用',
          icon: 'shield',
          iconTone: 'cyan',
        }, body)
      }

      /** 投影隐藏区间签名：区间集合变化（含压缩新增）即代表需要刷新账本。 */
      function contextPanelCompactionSignal(ranges) {
        if (!Array.isArray(ranges) || ranges.length === 0) return ''
        return ranges.map(function (range) {
          if (!range || typeof range !== 'object') return ''
          return String(range.startSeq) + ':' + String(range.endSeq) + ':' + (range.markerSeq === undefined ? '' : String(range.markerSeq))
        }).join('|')
      }

      /** 广播一次“上下文账本需刷新”（压缩完成 / 区间变化时由 VisibilityHost 调用）。 */
      function notifyContextPanelRefresh(detail) {
        if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
        try {
          var event
          if (typeof CustomEvent === 'function') event = new CustomEvent(CONTEXT_PANEL_REFRESH_EVENT, { detail: detail || {} })
          else {
            event = document.createEvent('CustomEvent')
            event.initCustomEvent(CONTEXT_PANEL_REFRESH_EVENT, false, false, detail || {})
          }
          window.dispatchEvent(event)
        } catch { /* 事件不可用时静默：打开面板时仍会主动拉取 */ }
      }

      /** 订阅面板刷新事件，返回取消函数。 */
      function subscribeContextPanelRefresh(listener) {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || typeof listener !== 'function') return function () {}
        var handler = function (event) {
          try { listener(event && event.detail ? event.detail : {}) } catch { /* noop */ }
        }
        window.addEventListener(CONTEXT_PANEL_REFRESH_EVENT, handler)
        return function () {
          if (typeof window.removeEventListener === 'function') window.removeEventListener(CONTEXT_PANEL_REFRESH_EVENT, handler)
        }
      }
