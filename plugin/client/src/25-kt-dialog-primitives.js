      // ============================================================================
      // client/src/25-kt-dialog-primitives.js — 设置页设计系统（三）：弹窗、提示与卡片容器
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      function KtFallbackModal(props) {
        useEffect(function () {
          function onKeyDown(event) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              if (!props.busy) props.onClose()
            }
          }
          document.addEventListener('keydown', onKeyDown, true)
          return function () { document.removeEventListener('keydown', onKeyDown, true) }
        }, [props.busy, props.onClose])
        if (createPortal) {
          return createPortal(createElement('div', { className: 'kt-r-fallback-root', role: 'presentation', onMouseDown: function (event) { if (event.target === event.currentTarget && !props.busy) props.onClose() } },
            createElement('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title, style: { width: 'min(500px, 100%)', background: 'var(--kt-r-bg-card)', borderRadius: '20px', border: '1px solid var(--kt-r-border-strong)', boxShadow: 'var(--kt-r-pop-shadow)', overflow: 'hidden' } }, props.frame)),
          document.body)
        }
        return null
      }

      function KtModal(props) {
        var openProp = props.open !== false
        var renderedPair = useState(openProp)
        var rendered = renderedPair[0]
        var setRendered = renderedPair[1]
        var mountedPair = useState(false)
        var mounted = mountedPair[0]
        var setMounted = mountedPair[1]
        var closeTimerRef = useRef(null)
        var rafRef = useRef(null)
        if (openProp && !rendered) setRendered(true)

        useEffect(function () {
          if (closeTimerRef.current) { clearTimeout(closeTimerRef.current); closeTimerRef.current = null }
          if (openProp) {
            rafRef.current = setTimeout(function () { setMounted(true) }, 20)
          } else {
            setMounted(true)
            closeTimerRef.current = setTimeout(function () {
              setRendered(false)
              setMounted(false)
            }, 175)
          }
          return function () {
            if (closeTimerRef.current) { clearTimeout(closeTimerRef.current); closeTimerRef.current = null }
            if (rafRef.current) { clearTimeout(rafRef.current); rafRef.current = null }
          }
        }, [openProp])

        if (!rendered) return null
        var frame = createElement('div', {
          className: 'kt-r-modal-frame',
          'data-kt-r-modal': props.kind || '',
          'data-state': openProp ? 'open' : 'closed',
          'data-mounted': mounted ? 'true' : 'false',
        },
          createElement('div', { className: 'kt-r-modal-head' },
            props.icon ? createElement('div', { className: 'kt-r-icon-tile ' + tileToneClass(props.tone) }, ktIcon(props.icon, 16)) : null,
            createElement('div', { className: 'kt-r-modal-head-text' },
              createElement('h3', { className: 'kt-r-modal-title' }, props.title),
              props.subtitle ? createElement('p', { className: 'kt-r-modal-sub' }, props.subtitle) : null),
            createElement('button', { type: 'button', className: 'kt-r-icon-btn', 'aria-label': '关闭弹窗', disabled: props.busy === true, onClick: props.onClose }, ktIcon('x', 15))),
          createElement('div', { className: 'kt-r-modal-scroll' }, props.children),
          props.footer ? createElement('div', { className: 'kt-r-modal-foot' }, props.footer) : null)
        if (uiPrimitives && typeof uiPrimitives.Modal === 'function') {
          return createElement(uiPrimitives.Modal, {
            open: true,
            onClose: function () { if (openProp && !props.busy) props.onClose() },
            title: props.title,
            closeLabel: '关闭',
            headless: true,
            backdropBlur: false,
            className: 'kt-r-modal-shell',
          }, frame)
        }
        return createElement(KtFallbackModal, { title: props.title, busy: props.busy, onClose: props.onClose, frame: frame })
      }

      function KtNotice(props) {
        if (!props.text) return null
        var isErr = props.kind === 'error'
        return createElement('div', { className: 'kt-r-notice ' + (isErr ? 'kt-r-notice-error' : 'kt-r-notice-info'), role: isErr ? 'alert' : 'status', 'data-kt-rewind-tidy-error': isErr ? '' : undefined, 'data-kt-rewind-tidy-message': !isErr ? '' : undefined },
          createElement('span', { style: { display: 'inline-flex', flex: 'none', marginTop: '1px' }, 'aria-hidden': 'true' }, ktIcon(isErr ? 'alert' : 'info', 15)),
          createElement('div', { className: 'kt-r-notice-text' }, props.text),
          props.onDismiss ? createElement('button', { type: 'button', className: 'kt-r-icon-btn kt-r-notice-close', style: { width: '22px', height: '22px' }, 'aria-label': '关闭提示', onClick: props.onDismiss }, ktIcon('x', 13)) : null)
      }

      function KtCard(props) {
        return createElement('section', { className: 'kt-r-card' + (props.hero ? ' kt-r-card-hero' : ''), 'data-pending': props.hero ? (props.heroPending ? 'true' : 'false') : undefined, 'aria-label': props.title, style: props.style },
          createElement('div', { className: 'kt-r-card-head' },
            createElement('div', { className: 'kt-r-card-head-left' },
              props.icon ? createElement('span', { className: 'kt-r-icon-tile ' + tileToneClass(props.iconTone) }, ktIcon(props.icon, 15)) : null,
              createElement('div', { style: { minWidth: 0 } },
                createElement('h3', { className: 'kt-r-card-title' }, props.title),
                props.subtitle ? createElement('p', { className: 'kt-r-card-sub' }, props.subtitle) : null)),
            props.right ? createElement('div', { className: 'kt-r-card-right' }, props.right) : null),
          props.children)
      }

      function ContextGuardMinToolsRow(props) {
        var valueProp = Math.max(1, Math.floor(Number(props.value) || 10))
        var draftPair = useState(String(valueProp))
        var draft = draftPair[0]
        var setDraft = draftPair[1]
        var focusedRef = useRef(false)
        useEffect(function () {
          if (!focusedRef.current) setDraft(String(valueProp))
        }, [valueProp])
        function commit() {
          var n = Number(String(draft).trim())
          if (!isFinite(n) || n < 1) {
            setDraft(String(valueProp))
            return
          }
          n = Math.min(10000, Math.floor(n))
          setDraft(String(n))
          if (n !== valueProp) props.onSave(n)
        }
        return createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' } },
          createElement('div', { style: { minWidth: 0 } },
            createElement('div', { className: 'kt-r-switch-title' }, '最少工具数阈值'),
            createElement('div', { className: 'kt-r-switch-desc' }, '全局挂载工具数达到该值才视为重型 MCP 并提示询问')),
          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
            createElement('input', {
              type: 'number',
              inputMode: 'numeric',
              min: 1,
              max: 10000,
              className: 'kt-r-input kt-r-input-num',
              value: draft,
              disabled: props.disabled === true,
              'aria-label': '最少工具数阈值',
              'data-kt-cg-min-tools': '',
              onFocus: function () { focusedRef.current = true },
              onBlur: function () { focusedRef.current = false; commit() },
              onChange: function (e) { setDraft(e && e.target ? String(e.target.value) : '') },
              onKeyDown: function (e) {
                if (e.key === 'Enter' && e.target && typeof e.target.blur === 'function') e.target.blur()
              },
            }),
            createElement('span', { className: 'kt-r-input-suffix' }, '个工具')))
      }

      function ContextGuardIdleUnloadRow(props) {
        var rawValue = Number(props.value)
        var valueProp = isFinite(rawValue) && rawValue >= 0 ? Math.floor(rawValue) : 30
        var draftPair = useState(String(valueProp))
        var draft = draftPair[0]
        var setDraft = draftPair[1]
        var focusedRef = useRef(false)
        useEffect(function () {
          if (!focusedRef.current) setDraft(String(valueProp))
        }, [valueProp])
        function commit() {
          var n = Number(String(draft).trim())
          if (!isFinite(n) || n < 0) {
            setDraft(String(valueProp))
            return
          }
          n = Math.min(100000, Math.floor(n))
          setDraft(String(n))
          if (n !== valueProp) props.onSave(n)
        }
        return createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' } },
          createElement('div', { style: { minWidth: 0 } },
            createElement('div', { className: 'kt-r-switch-title' }, '闲置自动卸载（分钟）'),
            createElement('div', { className: 'kt-r-switch-desc' }, '按需挂载的工具超过该时长未用会自动断开连接；0 表示不自动卸载')),
          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
            createElement('input', {
              type: 'number',
              inputMode: 'numeric',
              min: 0,
              max: 100000,
              className: 'kt-r-input kt-r-input-num',
              value: draft,
              disabled: props.disabled === true,
              'aria-label': '闲置自动卸载（分钟）',
              'data-kt-cg-idle-unload': '',
              onFocus: function () { focusedRef.current = true },
              onBlur: function () { focusedRef.current = false; commit() },
              onChange: function (e) { setDraft(e && e.target ? String(e.target.value) : '') },
              onKeyDown: function (e) {
                if (e.key === 'Enter' && e.target && typeof e.target.blur === 'function') e.target.blur()
              },
            }),
            createElement('span', { className: 'kt-r-input-suffix' }, '分钟')))
      }
