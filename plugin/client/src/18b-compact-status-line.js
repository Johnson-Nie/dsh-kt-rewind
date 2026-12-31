      // ============================================================================
      // client/src/18b-compact-status-line.js — 底部 dock 压缩状态行（#13）：压缩中计时 + 手动取消
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 压缩状态行：从聊天快照观察进行中的压缩（手动命令优先，其次自动接管）；只在运行期间 1s tick，不常驻轮询。 ---
      function compactCancelRequest(sessionId) {
        return Promise.resolve().then(function () {
          return callTidy('tidyCall', [compactCancelTidyPayload(sessionId)])
        })
      }

      function CompactStatusLine(props) {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
        const useChat = props.useChat
        const detected = typeof useChat === 'function'
          ? useChat(function (snapshot) { return detectCompactRunningFromSnapshot(snapshot) })
          : null
        const tickPair = useState(0)
        const setTick = tickPair[1]
        const [feedback, setFeedback] = useState(null)
        const [busy, setBusy] = useState(false)
        const observedRef = useRef(null)
        const dismissedRef = useRef(null)
        const detectedKey = detected ? detected.key : null

        var running = null
        var runningKey = null
        if (!detected) {
          observedRef.current = null
          dismissedRef.current = null
        } else if (dismissedRef.current !== detected.key) {
          if (!observedRef.current || observedRef.current.key !== detected.key) {
            observedRef.current = {
              key: detected.key,
              startedAt: typeof detected.startedAt === 'number' && Number.isFinite(detected.startedAt) ? detected.startedAt : Date.now(),
            }
          }
          running = { source: detected.source, startedAt: observedRef.current.startedAt }
          runningKey = detected.key
        }

        // 只有压缩进行期间才开 1s tick；结束后立即清定时器，不常驻轮询。
        useEffect(function () {
          if (!runningKey) return undefined
          const id = setInterval(function () { setTick(function (n) { return n + 1 }) }, 1000)
          return function () { clearInterval(id) }
        }, [runningKey])

        // 新一轮压缩开始时清掉上一轮的一次性回显。
        const prevDetectedKeyRef = useRef(detectedKey)
        useEffect(function () {
          if (detectedKey && detectedKey !== prevDetectedKeyRef.current) setFeedback(null)
          prevDetectedKeyRef.current = detectedKey
        }, [detectedKey])

        // 取消回显短时保留，超时自动清除。
        useEffect(function () {
          if (!feedback) return undefined
          const id = setTimeout(function () { setFeedback(null) }, KT_COMPACT_FEEDBACK_TIMEOUT_MS)
          return function () { clearTimeout(id) }
        }, [feedback])

        const vm = compactStatusViewModel({ running: running, nowMs: Date.now(), cancelFeedback: feedback })
        if (!vm.visible) return null

        function onCancel() {
          if (busy || !runningKey) return
          const key = runningKey
          setBusy(true)
          compactCancelRequest(sessionId).then(function (raw) {
            const out = compactCancelFeedbackFromTidyResult(raw)
            if (out.ok) dismissedRef.current = key
            setFeedback({ ok: out.ok, message: out.text })
            setBusy(false)
          }, function (caught) {
            setFeedback({ ok: false, message: formatRemoteError(caught) })
            setBusy(false)
          })
        }

        const tone = vm.tone === 'success'
          ? 'var(--kt-r-accent, #3aa76d)'
          : vm.tone === 'error'
            ? 'var(--kt-r-danger, #d64545)'
            : 'var(--dsw-alias-label-tertiary, #8a8f98)'
        return createElement('div', {
          'data-kt-compact-status': vm.state,
          'data-kt-compact-tone': vm.tone,
          role: 'status',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px',
            boxSizing: 'border-box',
            height: '22px',
            lineHeight: '22px',
            padding: '0 8px',
            font: 'inherit',
            fontSize: '12px',
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            color: tone,
          },
        },
          createElement('span', { 'data-kt-compact-status-text': '' }, vm.text),
          vm.action
            ? createElement('button', {
              type: 'button',
              'data-kt-compact-cancel': '',
              disabled: busy || !vm.action.enabled,
              onClick: onCancel,
              style: {
                background: 'transparent',
                border: 'none',
                padding: '0 2px',
                font: 'inherit',
                color: 'var(--kt-r-accent, #4c7ef3)',
                cursor: busy ? 'default' : 'pointer',
                opacity: busy ? 0.5 : 1,
              },
            }, vm.action.label)
            : null)
      }
