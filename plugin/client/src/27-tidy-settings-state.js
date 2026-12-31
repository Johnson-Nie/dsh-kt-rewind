      // ============================================================================
      // client/src/27-tidy-settings-state.js — TidySettingsSection（一）：策略转换、状态与数据加载
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      function policyToRaw(policy) {
        var p = policy || {}
        var raw = {}
        Object.keys(TIDY_FIELD_META).forEach(function (key) {
          raw[key] = TIDY_FIELD_META[key].bool ? p[key] === true : (p[key] === undefined || p[key] === null ? '' : String(p[key]))
        })
        return raw
      }

      function TidySettingsSection() {
        var tabs = [
          { id: 'compact', label: '智能压缩', icon: 'layers' },
          { id: 'tidy', label: '会话整理', icon: 'sliders' },
          { id: 'trash', label: '回收站', icon: 'trash' },
          { id: 'context', label: '上下文守护', icon: 'shield' },
          { id: 'squad', label: '小队', icon: 'users' },
        ]
        var tabPair = useState('compact')
        var tab = tabPair[0]
        var setTab = tabPair[1]
        var tabsOrder = tabs.map(function (t) { return t.id })
        var selectedIndex = Math.max(0, tabsOrder.indexOf(tab))
        var tabsBarRef = useRef(null)
        var tabsIndRef = useRef(null)
        var prevTabIndexRef = useRef(null)
        var viaKeyboardRef = useRef(false)
        var dataPair = useState(null)
        var data = dataPair[0]
        var setData = dataPair[1]
        var compactPair = useState(null)
        var compactCfg = compactPair[0]
        var setCompactCfg = compactPair[1]
        var contextGuardPair = useState(null)
        var contextGuardData = contextGuardPair[0]
        var setContextGuardData = contextGuardPair[1]
        var loadErrorPair = useState(null)
        var loadError = loadErrorPair[0]
        var setLoadError = loadErrorPair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var messagePair = useState(null)
        var message = messagePair[0]
        var setMessage = messagePair[1]
        var pendingPair = useState({})
        var pendingMap = pendingPair[0]
        var setPendingMap = pendingPair[1]
        var toastPair = useState(null)
        var toast = toastPair[0]
        var setToast = toastPair[1]
        var toastSeqRef = useRef(0)

        // 压缩阈值草稿
        var thresholdDraftPair = useState('')
        var thresholdDraft = thresholdDraftPair[0]
        var setThresholdDraft = thresholdDraftPair[1]
        var thresholdFieldErrPair = useState(null)
        var thresholdFieldErr = thresholdFieldErrPair[0]
        var setThresholdFieldErr = thresholdFieldErrPair[1]
        var sliderPreviewPair = useState(null)
        var sliderPreview = sliderPreviewPair[0]
        var setSliderPreview = sliderPreviewPair[1]
        var thresholdSavedPair = useState(false)
        var thresholdSaved = thresholdSavedPair[0]
        var setThresholdSaved = thresholdSavedPair[1]
        var thresholdInputFocusedRef = useRef(false)
        var thresholdTokensDraftPair = useState('')
        var thresholdTokensDraft = thresholdTokensDraftPair[0]
        var setThresholdTokensDraft = thresholdTokensDraftPair[1]
        var thresholdTokensErrPair = useState(null)
        var thresholdTokensErr = thresholdTokensErrPair[0]
        var setThresholdTokensErr = thresholdTokensErrPair[1]
        var thresholdTokensFocusedRef = useRef(false)
        var compactRefreshSeqRef = useRef(0)
        var contextPanelPair = useState(null)
        var contextPanel = contextPanelPair[0]
        var setContextPanel = contextPanelPair[1]
        var contextPanelRequestRef = useRef(0)
        var sliderTimerRef = useRef(null)
        var thresholdFlashTimerRef = useRef(null)

        // 保留要求文档编辑器
        var preserveEditPair = useState(false)
        var preserveEditing = preserveEditPair[0]
        var setPreserveEditing = preserveEditPair[1]
        var preserveDraftPair = useState('')
        var preserveDraft = preserveDraftPair[0]
        var setPreserveDraft = preserveDraftPair[1]
        var preserveErrPair = useState(null)
        var preserveErr = preserveErrPair[0]
        var setPreserveErr = preserveErrPair[1]
        var copiedPair = useState(false)
        var copied = copiedPair[0]
        var setCopied = copiedPair[1]
        var preserveTextareaRef = useRef(null)
        var copyTimerRef = useRef(null)

        // 全局整理策略草稿
        var policyRawPair = useState(null)
        var policyRaw = policyRawPair[0]
        var setPolicyRaw = policyRawPair[1]
        var policyErrsPair = useState({})
        var policyErrors = policyErrsPair[0]
        var setPolicyErrors = policyErrsPair[1]
        var advancedOpenPair = useState(false)
        var advancedOpen = advancedOpenPair[0]
        var setAdvancedOpen = advancedOpenPair[1]

        // 弹窗与工作区覆盖
        var confirmPair = useState(null)
        var confirmState = confirmPair[0]
        var setConfirm = confirmPair[1]
        var confirmErrPair = useState(null)
        var confirmErr = confirmErrPair[0]
        var setConfirmErr = confirmErrPair[1]
        var wsEditPair = useState(null)
        var wsEdit = wsEditPair[0]
        var setWsEdit = wsEditPair[1]
        var wsSaveErrPair = useState(null)
        var wsSaveErr = wsSaveErrPair[0]
        var setWsSaveErr = wsSaveErrPair[1]
        var wsErrPair = useState({})
        var wsErrors = wsErrPair[0]
        var setWsErrors = wsErrPair[1]
        var wsExpandPair = useState(false)
        var wsExpand = wsExpandPair[0]
        var setWsExpand = wsExpandPair[1]
        var protectedExpandPair = useState(false)
        var protectedExpand = protectedExpandPair[0]
        var setProtectedExpand = protectedExpandPair[1]
        var trashExpandPair = useState(false)
        var trashExpand = trashExpandPair[0]
        var setTrashExpand = trashExpandPair[1]
        var auditExpandPair = useState(false)
        var auditExpand = auditExpandPair[0]
        var setAuditExpand = auditExpandPair[1]
        var rootRef = useRef(null)
        var lastConfirmRef = useRef(null)
        var lastWsRef = useRef(null)
        var titlesInFlightRef = useRef(new Set())

        useEffect(function () {
          return function () {
            if (sliderTimerRef.current) clearTimeout(sliderTimerRef.current)
            if (thresholdFlashTimerRef.current) clearTimeout(thresholdFlashTimerRef.current)
            if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
          }
        }, [])

        // Tab 指示器 FLIP：从屏幕上的实时位置平滑滑向目标，支持中途打断与弹性拉伸
        useLayoutEffect(function () {
          var bar = tabsBarRef.current
          var ind = tabsIndRef.current
          if (!bar || !ind) return undefined
          var btn = bar.querySelector('#kt-r-tab-' + tab)
          if (!btn) return undefined
          function liveX() {
            try {
              var cs = getComputedStyle(ind).transform
              if (cs && cs !== 'none') return new DOMMatrix(cs).m41
            } catch { /* fallback */ }
            return null
          }
          function syncStatic() {
            var tW = btn.offsetWidth
            var tX = btn.offsetLeft
            if (ind.style.width !== tW + 'px') ind.style.width = tW + 'px'
            var hasRunning = false
            if (typeof ind.getAnimations === 'function') {
              hasRunning = ind.getAnimations().some(function (a) { return a.playState === 'running' || a.playState === 'pending' })
            }
            if (!hasRunning) ind.style.transform = 'translate3d(' + tX + 'px, 0, 0)'
          }
          function place(animate) {
            var targetX = btn.offsetLeft
            var targetW = btn.offsetWidth
            var curX = liveX()
            if (curX === null) curX = targetX
            ind.style.width = targetW + 'px'
            ind.style.transform = 'translate3d(' + targetX + 'px, 0, 0)'
            if (typeof ind.getAnimations === 'function') ind.getAnimations().forEach(function (a) { try { a.cancel() } catch { /* noop */ } })
            if (!animate || typeof ind.animate !== 'function') return
            var dx = targetX - curX
            if (Math.abs(dx) < 0.5) return
            var midX = curX + dx * 0.72
            var overX = targetX + dx * 0.09
            var stretch = 1 + Math.min(0.24, Math.abs(dx) / 520)
            try {
              var anim = ind.animate([
                { transform: 'translate3d(' + curX + 'px, 0, 0) scaleX(1)', offset: 0 },
                { transform: 'translate3d(' + midX + 'px, 0, 0) scaleX(' + stretch.toFixed(3) + ')', offset: 0.42 },
                { transform: 'translate3d(' + overX + 'px, 0, 0) scaleX(0.97)', offset: 0.78 },
                { transform: 'translate3d(' + targetX + 'px, 0, 0) scaleX(1)', offset: 1 },
              ], { duration: 380, easing: 'cubic-bezier(0.22, 0.9, 0.26, 1)' })
              anim.finished.then(function () { try { anim.cancel() } catch { /* noop */ } }).catch(function () {})
            } catch { /* noop */ }
          }
          var shouldAnimate = prevTabIndexRef.current !== null && prevTabIndexRef.current !== tab
          prevTabIndexRef.current = tab
          place(shouldAnimate)
          if (typeof ResizeObserver === 'function') {
            var ro = new ResizeObserver(function () { syncStatic() })
            ro.observe(bar)
            return function () { ro.disconnect() }
          }
          return undefined
        }, [tab])

        // 首次打开设置页：一次性 8px 上浮渐入（不阻塞交互、后续重渲染不重放）
        useLayoutEffect(function () {
          if (!rootRef.current || typeof rootRef.current.querySelectorAll !== 'function') return
          var cards = Array.prototype.slice.call(rootRef.current.querySelectorAll('.kt-r-card')).slice(0, 6)
          var delays = [0, 45, 90, 125, 155, 180]
          cards.forEach(function (el, i) {
            if (typeof el.animate !== 'function') return
            try {
              var anim = el.animate([
                { opacity: 0, transform: 'translate3d(0, 8px, 0)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
              ], { duration: 280, delay: delays[i] || 150, easing: KT_EASE_OUT, fill: 'backwards' })
              anim.finished.then(function () { try { anim.cancel() } catch { /* noop */ } }).catch(function () {})
            } catch { /* noop */ }
          })
        }, [])

        function isPending(key) { return pendingMap[key] === true }

        function runWithPending(key, fn) {
          if (pendingMap[key]) return Promise.resolve(null)
          setPendingMap(function (cur) { var next = Object.assign({}, cur); next[key] = true; return next })
          return Promise.resolve().then(fn).then(function (value) {
            setPendingMap(function (cur) { var next = Object.assign({}, cur); delete next[key]; return next })
            return value
          }, function (err) {
            setPendingMap(function (cur) { var next = Object.assign({}, cur); delete next[key]; return next })
            throw err
          })
        }

        function notify(text, opts) {
          var o = opts || {}
          if (uiPrimitives && typeof uiPrimitives.Toast === 'function') {
            toastSeqRef.current += 1
            setToast({
              id: toastSeqRef.current,
              text: text,
              kind: o.kind || 'ok',
              actionLabel: o.actionLabel,
              onAction: o.onAction,
              holdMs: o.holdMs || (o.actionLabel ? 8000 : 3400),
            })
          } else {
            showToast(o.kind === 'error' ? 'error' : 'ok', text)
          }
        }

        function applyCompactPayload(payload) {
          if (!payload || typeof payload !== 'object') return
          setCompactCfg(function (prev) { return Object.assign({}, prev || {}, payload) })
          if (!thresholdInputFocusedRef.current && payload.thresholdPercent !== undefined) {
            var p = Number(payload.thresholdPercent) > 0 ? String(payload.thresholdPercent) : ''
            setThresholdDraft(p)
          }
          if (!thresholdTokensFocusedRef.current && payload.thresholdTokens !== undefined) {
            var t = Number(payload.thresholdTokens) > 0 ? String(payload.thresholdTokens) : ''
            setThresholdTokensDraft(t)
          }
          // 阈值/模式变化后同步刷新 Context 面板，保证阈值线与设置页回显同源同值。
          void refreshContextPanel()
        }

        function flashThresholdSaved() {
          setThresholdSaved(true)
          if (thresholdFlashTimerRef.current) clearTimeout(thresholdFlashTimerRef.current)
          thresholdFlashTimerRef.current = setTimeout(function () { setThresholdSaved(false) }, 1800)
        }

        function refreshCompact() {
          var seq = ++compactRefreshSeqRef.current
          return callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsGet' })]).catch(function () { return null }).then(function (raw) {
            if (seq !== compactRefreshSeqRef.current) return { ok: false }
            var out = parseTidyInner(raw)
            if (out.ok && out.data) applyCompactPayload(out.data)
            return out
          })
        }

        function refreshContextPanel() {
          var seq = ++contextPanelRequestRef.current
          return callTidy('tidyCall', [JSON.stringify({ op: 'contextPanelGet' })]).catch(function () { return null }).then(function (raw) {
            if (seq !== contextPanelRequestRef.current) return { ok: false }
            var out = parseTidyInner(raw)
            if (out.ok && out.data && typeof out.data === 'object') setContextPanel(out.data)
            return out
          })
        }

        function refreshContextGuard() {
          return contextGuardGetSnapshot().then(function (out) {
            if (out.ok && out.data && typeof out.data === 'object') setContextGuardData(out.data)
            return out
          })
        }
