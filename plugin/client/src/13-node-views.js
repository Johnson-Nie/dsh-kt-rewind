      // ============================================================================
      // client/src/13-node-views.js — 对话节点渲染器：已回退分隔条、压缩交接文档、可见性宿主
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 分隔条渲染器（conversation.chat.node keyed 'kt-rewind-marker'）。---
      function RewindMarkerNodeView(props) {
        var data = (props.node && props.node.data) || {}
        var range = isFiniteNumber(data.startSeq) && isFiniteNumber(data.endSeq)
          ? '原消息 #' + data.startSeq + '–#' + data.endSeq
          : undefined
        var t0 = typeof data.text === 'string' ? data.text : ''
        var label = t0.indexOf('本轮已重试') === 0 ? '已重试本轮回答' : t0.indexOf('已撤销压缩') === 0 ? '已撤销压缩' : t0.indexOf('此处的一轮对话') === 0 ? '已删除整轮对话' : t0.indexOf('此处的一条消息') === 0 ? '已删除一条消息' : '已回退到此处'
        return createElement('div', {
          role: 'separator',
          'aria-label': label,
          'data-kt-rewind-marker': String(data.seq == null ? '' : data.seq),
          title: range,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            margin: '10px 0',
            color: 'var(--dsw-alias-label-caption, #8a8f98)',
            fontSize: '12px',
            lineHeight: '18px',
            userSelect: 'none',
          },
        },
          createElement('span', { 'aria-hidden': 'true', style: { flex: '1 1 auto', height: '1px', background: 'currentColor', opacity: 0.28 } }),
          createElement('span', { style: { whiteSpace: 'nowrap' } }, label),
          createElement('span', { 'aria-hidden': 'true', style: { flex: '1 1 auto', height: '1px', background: 'currentColor', opacity: 0.28 } }),
        )
      }

      // --- 压缩交接文档渲染器（conversation.chat.node keyed 'kt-rewind-compact'）。---
      function CompactDocNodeView(props) {
        var data = (props.node && props.node.data) || {}
        var seq = data.seq == null ? '' : String(data.seq)
        var projection = typeof props.useProjection === 'function' ? props.useProjection(PROJECTION_KEY) : null
        var statsEntry = compactStatsLineForMarker(projection, data.seq)
        var statsLine = statsEntry
          ? createElement('div', {
            'data-kt-compact-stats-line': '',
            'data-kt-compact-stats-for': seq,
            'data-kt-compact-prewrite': statsEntry.prewrite ? '' : undefined,
            style: {
              marginTop: '8px',
              fontSize: '11px',
              lineHeight: '16px',
              color: 'var(--dsw-alias-label-caption, #8a8f98)',
              fontVariantNumeric: 'tabular-nums',
            },
          }, statsEntry.line)
          : null
        var card = createElement('details', {
          open: true,
          'data-kt-rewind-compact-doc': seq,
          style: {
            margin: '10px 0',
            padding: '10px 12px',
            border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))',
            borderRadius: '10px',
            background: 'var(--dsw-alias-bg-l2, transparent)',
          },
        },
          createElement('summary', { style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dsw-alias-label-caption, #8a8f98)', userSelect: 'none' } }, '上下文压缩交接文档'),
          createElement('pre', {
            style: {
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              margin: '8px 0 0',
              fontFamily: 'inherit',
              fontSize: '13px',
              lineHeight: '20px',
              color: 'var(--dsw-alias-label-primary, inherit)',
            },
          }, typeof data.text === 'string' ? data.text : ''))
        if (!statsLine) return card
        return createElement(react.Fragment, null, card, statsLine)
      }

      // --- 旧行隐藏宿主（conversation.input.overlay 常驻条目）：注入 style、自检 DOM。---
      function VisibilityHost(props) {
        var useChat = props.useChat
        var useProjection = props.useProjection
        var sessionId = props.sessionId
        var nodes = useChat(function (snapshot) {
          if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.values !== 'function') return EMPTY_NODES
          return snapshot.nodes.values()
        })
        var projection = useProjection(PROJECTION_KEY)
        var ranges = useMemo(function () { return extractHiddenRanges(projection) }, [projection])
        var contextPanelSignal = useMemo(function () { return contextPanelCompactionSignal(ranges) }, [ranges])
        var lastContextPanelSignalRef = useRef(null)
        var uiRanges = useMemo(function () { return computeEffectiveUiRanges(nodes, ranges) }, [nodes, ranges])
        var hiddenKeys = useMemo(function () { return computeHiddenNodeKeys(nodes, uiRanges) }, [nodes, uiRanges])
        var hiddenTurns = useMemo(
          function () { return computeFullyHiddenTurns(nodes, hiddenKeys, uiRanges) },
          [nodes, hiddenKeys, uiRanges],
        )
        var css = useMemo(function () { return buildHideCss(hiddenKeys, hiddenTurns) }, [hiddenKeys, hiddenTurns])
        var styleRef = useRef(null)
        var support = useDomSupport()
        var handoff = extractHandoffPrompt(projection)

        // Context 面板自动刷新：隐藏区间变化（压缩追加/回退改写）时广播一次，不轮询。
        useEffect(function () {
          var previous = lastContextPanelSignalRef.current
          lastContextPanelSignalRef.current = contextPanelSignal
          if (previous === null || previous === undefined || previous === contextPanelSignal) return
          notifyContextPanelRefresh({ sessionId: sessionId })
        }, [contextPanelSignal, sessionId])

        // 交接自动打开：只处理新鲜记录（120 秒内）且每个 seq 只处理一次（sessionStorage）。
        useEffect(function () {
          if (!handoff || handoff.open !== true) return
          var storageKey = 'kt-rewind:handoff-opened:' + String(sessionId == null ? '' : sessionId)
          var lastSeq
          try {
            var stored = window.sessionStorage.getItem(storageKey)
            lastSeq = stored == null ? undefined : Number(stored)
          } catch {
            lastSeq = undefined
          }
          if (!shouldAutoOpenHandoff(handoff, Date.now(), lastSeq)) return
          try { window.sessionStorage.setItem(storageKey, String(handoff.seq)) } catch { /* noop */ }
          if (typeof props.openSession === 'function') props.openSession(handoff.to)
          else if (runtime && typeof runtime.openSession === 'function') runtime.openSession(handoff.to)
        }, [handoff && handoff.seq, handoff && handoff.to, handoff && handoff.open, sessionId])

        useEffect(function () {
          if (typeof document === 'undefined' || !document.head) return undefined
          var style = document.createElement('style')
          style.setAttribute('data-kt-rewind-hidden', '')
          if (sessionId !== undefined) style.setAttribute('data-session', String(sessionId))
          style.textContent = css
          document.head.appendChild(style)
          styleRef.current = style
          return function () {
            if (style.parentNode) style.parentNode.removeChild(style)
            if (styleRef.current === style) styleRef.current = null
          }
        }, [sessionId])

        useEffect(function () {
          if (styleRef.current) styleRef.current.textContent = css
        }, [css])

        useEffect(function () {
          if (typeof document === 'undefined') return undefined
          if (ranges.length === 0 || hiddenKeys.length === 0) {
            domSupport.set('unknown')
            return undefined
          }
          var cancelled = false
          var timer = null
          function check() {
            if (cancelled) return
            var present = document.querySelector('[data-chat-node-key]') !== null
            if (present) {
              domSupport.set('ok')
              if (timer) { clearTimeout(timer); timer = null }
              return
            }
            if (domSupport.get() !== 'missing' && timer === null) {
              timer = setTimeout(function () {
                timer = null
                if (cancelled) return
                if (document.querySelector('[data-chat-node-key]') === null) domSupport.set('missing')
              }, 700)
            }
          }
          check()
          var observer = typeof MutationObserver === 'function' && document.body
            ? new MutationObserver(function () { if (domSupport.get() !== 'ok') check() })
            : null
          if (observer) observer.observe(document.body, { childList: true, subtree: true })
          return function () {
            cancelled = true
            if (timer) clearTimeout(timer)
            if (observer) observer.disconnect()
          }
        }, [ranges.length, hiddenKeys.length, hiddenKeys.join('\u0000')])

        // #11 自动 compact-checkpoint 分隔线账目行：原生压缩行不归本插件渲染，按 hidden 区间 stats 在行下补一行小字。
        var statsEntries = useMemo(function () { return compactStatsEntries(projection) }, [projection])
        var autoStatsSignature = statsEntries.map(function (entry) { return String(entry.markerSeq) + ':' + entry.line }).join('\u0000')
        useEffect(function () {
          if (typeof document === 'undefined') return undefined
          var cancelled = false
          var wanted = {}
          for (var i = 0; i < statsEntries.length; i++) {
            if (statsEntries[i].markerSeq === undefined || statsEntries[i].markerSeq === null) continue
            wanted[String(statsEntries[i].markerSeq)] = statsEntries[i]
          }
          function sync() {
            if (cancelled) return
            var injected = document.querySelectorAll('[data-kt-compact-stats-injected]')
            for (var j = 0; j < injected.length; j++) {
              var el = injected[j]
              var key = el.getAttribute('data-kt-compact-stats-for')
              var entry = wanted[key]
              if (!entry || el.getAttribute('data-kt-compact-stats-text') !== entry.line) el.parentNode.removeChild(el)
            }
            Object.keys(wanted).forEach(function (key) {
              var selector = '[data-kt-compact-stats-injected][data-kt-compact-stats-for="' + escapeCssAttributeValue(key) + '"]'
              if (document.querySelector(selector)) return
              var button = document.querySelector('[data-compaction-seq="' + escapeCssAttributeValue(key) + '"]')
              if (!button || !button.parentNode) return
              var row = typeof button.closest === 'function' ? button.closest('[class*="compactionRow"]') : null
              var anchor = row && row.parentNode ? row : button.parentNode
              if (!anchor || !anchor.parentNode) return
              var line = document.createElement('div')
              line.setAttribute('data-kt-compact-stats-injected', '')
              line.setAttribute('data-kt-compact-stats-for', key)
              line.setAttribute('data-kt-compact-stats-text', wanted[key].line)
              if (wanted[key].prewrite) line.setAttribute('data-kt-compact-prewrite', '')
              line.textContent = wanted[key].line
              line.style.cssText = 'margin:4px 0 8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption, #8a8f98);font-variant-numeric:tabular-nums;text-align:center;'
              anchor.parentNode.insertBefore(line, anchor.nextSibling)
            })
          }
          sync()
          var observer = typeof MutationObserver === 'function' && document.body
            ? new MutationObserver(function () { sync() })
            : null
          if (observer) observer.observe(document.body, { childList: true, subtree: true })
          return function () {
            cancelled = true
            if (observer) observer.disconnect()
            var leftovers = document.querySelectorAll('[data-kt-compact-stats-injected]')
            for (var k = 0; k < leftovers.length; k++) {
              if (leftovers[k].parentNode) leftovers[k].parentNode.removeChild(leftovers[k])
            }
          }
        }, [autoStatsSignature, sessionId])

        var degradedNotice = support === 'missing' && hiddenKeys.length > 0
          ? createElement('div', {
            className: 'kt-rewind-degraded-notice',
            role: 'status',
            'data-kt-rewind-degraded-notice': '',
          }, 'KT Rewind：' + hiddenKeys.length + ' 条旧消息未能隐藏（界面已降级为灰显标记）')
          : null
        return createElement(react.Fragment, null,
          degradedNotice,
          createElement(ContextGuardBanner, { sessionId: sessionId }),
          createElement(GlobalDialogsHost, {
            onClose: closeGlobalDialog,
            onOpenSession: typeof props.openSession === 'function'
              ? props.openSession
              : function (id) { if (runtime && typeof runtime.openSession === 'function') runtime.openSession(id) },
          }))
      }
