      // ============================================================================
      // client/src/17-context-guard-banner.js — 上下文守护横幅（composer 上方轻量询问）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      /** 对话内轻量询问横幅：挂在 VisibilityHost（composer overlayAnchor）内，绝对定位于输入框上方。 */
      function ContextGuardBanner(props) {
        var sessionId = props.sessionId
        var dataPair = useState(null)
        var data = dataPair[0]
        var setData = dataPair[1]
        var dismissedPair = useState({})
        var dismissed = dismissedPair[0]
        var setDismissed = dismissedPair[1]
        var busyPair = useState(null)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var errPair = useState(null)
        var err = errPair[0]
        var setErr = errPair[1]
        var dataSessionRef = useRef(null)
        var sessionRef = useRef(sessionId)
        sessionRef.current = sessionId
        var refreshGateRef = useRef(null)
        if (!refreshGateRef.current) refreshGateRef.current = createRequestGate()
        var actionGateRef = useRef(null)
        if (!actionGateRef.current) actionGateRef.current = createRequestGate()
        var busyRef = useRef(null)
        var rootRef = useRef(null)
        var posPair = useState(null)
        var bannerPos = posPair[0]
        var setBannerPos = posPair[1]

        useEffect(function () {
          function measure() {
            try {
              if (typeof document === 'undefined') return
              var host = document.querySelector('[data-composer-overlay]')
              if (!host) return
              var anchorTop = host.getBoundingClientRect().top
              var cardRect = host.parentElement ? host.parentElement.getBoundingClientRect() : host.getBoundingClientRect()
              var vh = window.innerHeight || 800
              var vw = window.innerWidth || 1200
              var rects = []
              var kids = typeof host.querySelectorAll === 'function' ? host.querySelectorAll('*') : []
              var limit = Math.min(kids.length, 600)
              for (var i = 0; i < limit; i++) {
                var kid = kids[i]
                if (!kid) continue
                if (rootRef.current && (kid === rootRef.current || (typeof kid.contains === 'function' && kid.contains(rootRef.current)))) continue
                var r = kid.getBoundingClientRect()
                if (r.height < 12 || r.width < 180) continue
                rects.push(r)
              }
              var bottomPx = computeOverlayStackBottom(anchorTop, rects, vh)
              var w = Math.min(680, Math.max(280, cardRect.width - 24))
              var left = cardRect.left + Math.max(12, (cardRect.width - w) / 2)
              if (left + w > vw - 8) left = Math.max(8, vw - w - 8)
              var next = { left: Math.round(left), width: Math.round(w), bottom: bottomPx }
              setBannerPos(function (prev) {
                return prev && prev.left === next.left && prev.width === next.width && prev.bottom === next.bottom ? prev : next
              })
            } catch { /* 测量失败沿用默认位置 */ }
          }
          measure()
          window.addEventListener('resize', measure)
          var t = setInterval(measure, 2500)
          return function () {
            window.removeEventListener('resize', measure)
            clearInterval(t)
          }
        }, [data, err, busy, dismissed])

        useEffect(function () {
          var cancelled = false
          var inFlight = false
          dataSessionRef.current = null
          refreshGateRef.current.invalidate()
          actionGateRef.current.invalidate()
          busyRef.current = null
          setData(null)
          setDismissed(readContextGuardClosed(sessionId))
          setErr(null)
          setBusy(null)
          function refresh() {
            if (cancelled || inFlight) return Promise.resolve()
            inFlight = true
            var reqSession = sessionId
            var token = refreshGateRef.current.next()
            return contextGuardGetSnapshot(reqSession).then(function (out) {
              inFlight = false
              if (cancelled || !contextGuardResponseCurrent(token, refreshGateRef.current, reqSession, sessionRef.current)) return
              if (out.ok && out.data && typeof out.data === 'object') {
                dataSessionRef.current = reqSession
                setData(out.data)
                setErr(null)
              }
            }, function () {
              inFlight = false
            })
          }
          void refresh()
          var timer = setInterval(refresh, 5000)
          function onFocus() { if (!cancelled) void refresh() }
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('focus', onFocus)
          }
          return function () {
            cancelled = true
            clearInterval(timer)
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
              window.removeEventListener('focus', onFocus)
            }
          }
          }, [sessionId])

        useEffect(function () {
          if (!data || !Array.isArray(data.servers)) return
          if (dataSessionRef.current !== sessionId) return
          setDismissed(function (prev) {
            var next = contextGuardPruneDismissed(prev, data.servers)
            if (next !== prev) writeContextGuardClosed(sessionId, next)
            return next
          })
        }, [data, sessionId])

        function dismissStatus(serverName, status) {
          setDismissed(function (prev) {
            var next = contextGuardDismissStatus(prev, serverName, status)
            writeContextGuardClosed(sessionId, next)
            return next
          })
        }

        function runBannerAction(key, actionBody) {
          if (busyRef.current) return
          busyRef.current = key
          setBusy(key)
          setErr(null)
          var reqSession = sessionId
          var token = actionGateRef.current.next()
          void contextGuardActionSnapshot(actionBody, reqSession).then(function (out) {
            if (!contextGuardResponseCurrent(token, actionGateRef.current, reqSession, sessionRef.current)) return
            busyRef.current = null
            setBusy(null)
            if (out.ok && out.data && typeof out.data === 'object') {
              dataSessionRef.current = reqSession
              setData(out.data)
              setErr(null)
            } else {
              setErr(out.error || '操作失败，请稍后重试')
            }
          })
        }

        var items = contextGuardBannerItems(data, dismissed)
        var statusItems = contextGuardStatusItems(data, dismissed)
        var restartNotice = contextGuardRestartNotice(data, dismissed)
        var connectedAutoHideKey = contextGuardConnectedAutoHideKey(statusItems, dismissed)
        useEffect(function () {
          if (!connectedAutoHideKey) return undefined
          var timer = setTimeout(function () {
            var names = connectedAutoHideKey.split(',')
            setDismissed(function (prev) {
              var next = Object.assign({}, prev)
              names.forEach(function (name) { next[name + ':connected'] = true })
              writeContextGuardClosed(sessionId, next)
              return next
            })
          }, 5000)
          return function () { clearTimeout(timer) }
        }, [connectedAutoHideKey, sessionId])
        if (items.length === 0 && statusItems.length === 0 && !restartNotice && !err) return null

        function bannerRowStyle(isError) {
          return {
            background: 'var(--kt-r-bg-card, #232326)',
            border: '1px solid ' + (isError ? 'var(--kt-r-danger-border)' : 'var(--kt-r-border-strong)'),
            borderRadius: '11px',
            boxShadow: 'var(--kt-r-pop-shadow)',
            padding: '7px 12px',
            display: 'flex',
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            color: isError ? 'var(--kt-r-danger)' : 'var(--kt-r-text)',
            fontSize: '12px',
            lineHeight: '18px',
          }
        }

        var children = []
        if (restartNotice) {
          children.push(createElement('div', {
            key: 'restart-required',
            role: 'status',
            style: bannerRowStyle(false),
          },
            createElement('span', { style: { minWidth: 0 } }, restartNotice),
            createElement(KtBtn, {
              key: 'dismiss', size: 'sm', variant: 'ghost',
              onClick: function () {
                setDismissed(function (prev) {
                  var next = Object.assign({}, prev)
                  next.__restartRequired__ = true
                  writeContextGuardClosed(sessionId, next)
                  return next
                })
              },
            }, '关闭')))
        }
        if (err) {
          children.push(createElement('div', {
            key: 'err',
            role: 'alert',
            style: {
              padding: '8px 12px',
              borderRadius: '10px',
              background: 'var(--kt-r-bg-card, #232326)',
              border: '1px solid var(--kt-r-danger-border)',
              color: 'var(--kt-r-danger)',
              fontSize: '12px',
              lineHeight: '18px',
              boxShadow: 'var(--kt-r-pop-shadow)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            },
          },
            createElement('span', { style: { minWidth: 0 } }, err),
            createElement(KtBtn, {
              size: 'sm', variant: 'ghost',
              onClick: function () { setErr(null) },
            }, '知道了')))
        }
        items.forEach(function (s) {
          var isAuto = s.mode === 'auto'
          var title = s.displayName || s.serverName
          var text = isAuto
            ? title + ' 已改为按需加载：平时完全不连接，用到才挂进当前对话（省约 ' + formatTokenCount(s.estimatedTokens) + '）。正常吗？'
            : '全局挂载的 ' + title + '（' + (Number(s.toolCount) || 0) + ' 工具，约 ' + formatTokenCount(s.estimatedTokens) + '）挂在当前对话。这个配置正常吗？'
          var buttons = isAuto
            ? [
                createElement(KtBtn, {
                  key: 'ack', size: 'sm', variant: 'primary', disabled: busy !== null,
                  onClick: function () { runBannerAction(s.serverName + ':ack', { action: 'acknowledge', server: s.serverName }) },
                }, '正常，保持按需'),
                createElement(KtBtn, {
                  key: 'keep', size: 'sm', variant: 'outline', disabled: busy !== null,
                  onClick: function () { runBannerAction(s.serverName + ':keep', { action: 'setMode', server: s.serverName, mode: 'keep' }) },
                }, '恢复全局'),
              ]
            : [
                createElement(KtBtn, {
                  key: 'auto', size: 'sm', variant: 'primary', disabled: busy !== null,
                  onClick: function () { runBannerAction(s.serverName + ':auto', { action: 'setMode', server: s.serverName, mode: 'auto' }) },
                }, '改为按需加载'),
                createElement(KtBtn, {
                  key: 'keep', size: 'sm', variant: 'outline', disabled: busy !== null,
                  onClick: function () { runBannerAction(s.serverName + ':keep', { action: 'setMode', server: s.serverName, mode: 'keep' }) },
                }, '保持全局'),
                createElement(KtBtn, {
                  key: 'dismiss', size: 'sm', variant: 'ghost', disabled: busy !== null,
                  onClick: function () {
                    setDismissed(function (prev) { var next = Object.assign({}, prev); next[s.serverName] = true; return next })
                  },
                }, '忽略'),
              ]
          children.push(createElement('div', {
            key: s.serverName,
            'data-kt-cg-server': s.serverName,
            style: bannerRowStyle(false),
          },
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', flex: '1 1 260px', minWidth: 0 } },
              createElement('span', { style: { color: 'var(--kt-r-accent-text)', display: 'inline-flex', flex: 'none' }, 'aria-hidden': 'true' }, ktIcon('shield', 14)),
              createElement('span', { style: { minWidth: 0 } }, text)),
            createElement('div', { style: { display: 'flex', flex: 'none', alignItems: 'center', gap: '6px' } }, buttons)))
        })
        statusItems.forEach(function (s) {
          var title = s.displayName || s.serverName
          var status = s.mountedStatus
          var text = ''
          var buttons = []
          var actions = contextGuardStatusActions(status)
          if (status === 'loading') {
            text = '正在连接 ' + title + ' 工具…'
          } else if (status === 'connected') {
            text = title + ' 工具已挂载到当前对话（' + (Number(s.toolCount) || 0) + ' 个，未用其他对话不受影响）'
          } else {
            text = title + ' 按需挂载失败：' + (s.mountError || '连接失败')
          }
          if (actions.indexOf('unload') !== -1) {
            buttons.push(createElement(KtBtn, {
              key: 'unload', size: 'sm', variant: 'outline', disabled: busy !== null,
              onClick: function () {
                runBannerAction(s.serverName + ':unload', { action: 'enableForSession', server: s.serverName, sessionId: sessionId, enabled: false })
              },
            }, '断开并卸载'))
          }
          if (actions.indexOf('retry') !== -1) {
            buttons.push(createElement(KtBtn, {
              key: 'retry', size: 'sm', variant: 'outline', disabled: busy !== null,
              onClick: function () {
                setDismissed(function (prev) {
                  if (!prev[s.serverName + ':error']) return prev
                  var next = Object.assign({}, prev)
                  delete next[s.serverName + ':error']
                  return next
                })
                runBannerAction(s.serverName + ':retry', { action: 'enableForSession', server: s.serverName, sessionId: sessionId, enabled: true })
              },
            }, '重试挂载'))
          }
          if (actions.indexOf('dismiss') !== -1) {
            buttons.push(createElement(KtBtn, {
              key: 'dismiss', size: 'sm', variant: 'ghost',
              onClick: function () { dismissStatus(s.serverName, status) },
            }, status === 'error' ? '忽略' : '关闭'))
          }
          children.push(createElement('div', {
            key: 'status:' + s.serverName,
            'data-kt-cg-status': status,
            'data-kt-cg-server': s.serverName,
            role: status === 'error' ? 'alert' : 'status',
            style: bannerRowStyle(status === 'error'),
          },
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', flex: '1 1 260px', minWidth: 0 } },
              status === 'loading'
                ? createElement('span', { style: { display: 'inline-flex', flex: 'none' } }, ktSpin())
                : createElement('span', { style: { color: status === 'error' ? 'var(--kt-r-danger)' : 'var(--kt-r-accent-text)', display: 'inline-flex', flex: 'none' }, 'aria-hidden': 'true' }, ktIcon(status === 'error' ? 'alert' : 'shield', 14)),
              createElement('span', { style: { minWidth: 0 } }, text)),
            buttons.length > 0
              ? createElement('div', { style: { display: 'flex', flex: 'none', alignItems: 'center', gap: '6px' } }, buttons)
              : null))
        })

        var outer = createElement('div', {
          ref: rootRef,
          className: 'kt-rewind-cg-banner',
          'data-kt-cg-banner': '',
          style: {
            position: 'fixed',
            bottom: (bannerPos ? bannerPos.bottom : 120) + 'px',
            left: bannerPos ? bannerPos.left + 'px' : 'auto',
            right: bannerPos ? 'auto' : '0',
            width: bannerPos ? bannerPos.width + 'px' : '680px',
            maxWidth: 'calc(100vw - 24px)',
            zIndex: 45,
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          },
        }, children)
        return createPortal && typeof document !== 'undefined' && document.body ? createPortal(outer, document.body) : outer
      }
