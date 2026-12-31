      // ============================================================================
      // client/src/14-dialog-shells.js — 弹窗外壳与确认 / 兜底复制弹窗
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 确认弹窗（portal 到 body；react-dom 不可用时退回内联 fixed）。---
      function DialogShell(props) {
        useEffect(function () {
          if (typeof document === 'undefined') return undefined
          function onKey(event) {
            if (event.key === 'Escape' && !props.pending) {
              event.stopPropagation()
              props.onCancel()
            }
          }
          document.addEventListener('keydown', onKey, true)
          return function () { document.removeEventListener('keydown', onKey, true) }
        }, [props.pending, props.onCancel])

        var node = createElement('div', {
          className: 'kt-rewind-modal-backdrop',
          'data-kt-rewind-dialog': props.kind,
          onMouseDown: function (event) {
            if (event.target === event.currentTarget && !props.pending) props.onCancel()
          },
        }, createElement('div', {
          className: 'kt-rewind-modal',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': props.title,
          onMouseDown: function (event) { event.stopPropagation() },
        }, props.children))

        if (createPortal && typeof document !== 'undefined' && document.body) return createPortal(node, document.body)
        return node
      }

      function ConfirmDialog(props) {
        var meta = props.meta
        return createElement(DialogShell, {
          kind: 'confirm',
          title: meta.title,
          pending: props.pending,
          onCancel: props.onCancel,
        },
          createElement('h3', { className: 'kt-rewind-modal-title' }, meta.title),
          createElement('p', { className: 'kt-rewind-modal-text' }, meta.desc),
          createElement('div', { className: 'kt-rewind-modal-preview' },
            props.preview ? props.preview : '（无文本内容）',
            props.seq !== undefined ? createElement('div', { style: { marginTop: '4px', opacity: 0.65 } }, '消息序号 #' + props.seq) : null),
          createElement('p', { className: 'kt-rewind-modal-note' }, '只影响模型可见上下文与界面显示，不修改工作区文件；会话日志只追加不删。'),
          props.error ? createElement('p', { className: 'kt-rewind-modal-error', role: 'alert' }, props.error) : null,
          createElement('div', { className: 'kt-rewind-modal-actions' },
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn',
              'data-kt-rewind-dialog-cancel': '',
              disabled: props.pending,
              autoFocus: true,
              onClick: props.onCancel,
            }, '取消'),
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn ' + (meta.danger ? 'kt-rewind-btn-danger' : 'kt-rewind-btn-primary'),
              'data-kt-rewind-dialog-confirm': '',
              disabled: props.pending,
              onClick: props.onConfirm,
            }, props.pending ? '处理中…' : meta.confirm)))
      }

      function FallbackCopyDialog(props) {
        var copiedPair = useState(false)
        var copied = copiedPair[0]
        var setCopied = copiedPair[1]
        var textareaRef = useRef(null)

        function copy() {
          var text = props.text
          function fallbackCopy() {
            try {
              var area = textareaRef.current
              if (area) {
                area.focus()
                area.select()
                var ok = document.execCommand && document.execCommand('copy')
                if (ok) { setCopied(true); showToast('ok', '原文已复制到剪贴板') }
                else showToast('warn', '复制失败，请手动全选复制')
              }
            } catch {
              showToast('warn', '复制失败，请手动全选复制')
            }
          }
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text).then(function () {
              setCopied(true)
              showToast('ok', '原文已复制到剪贴板')
            }, fallbackCopy)
          } else fallbackCopy()
        }

        return createElement(DialogShell, {
          kind: 'copy',
          title: '请手动复制原文',
          pending: false,
          onCancel: props.onClose,
        },
          createElement('h3', { className: 'kt-rewind-modal-title' }, '请手动复制原文'),
          createElement('p', { className: 'kt-rewind-modal-text' }, '消息已撤回，但未能自动回填输入框' + (props.reason ? '：' + props.reason : '。') + ' 请复制下面的原文，粘贴回输入框后自行编辑发送。'),
          createElement('textarea', {
            ref: textareaRef,
            className: 'kt-rewind-modal-textarea',
            'data-kt-rewind-fallback-text': '',
            readOnly: true,
            rows: 6,
            value: props.text,
            onFocus: function (event) { event.target.select() },
          }),
          createElement('div', { className: 'kt-rewind-modal-actions' },
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn kt-rewind-btn-primary',
              'data-kt-rewind-fallback-copy': '',
              onClick: copy,
            }, copied ? '已复制' : '复制原文'),
            createElement('button', {
              type: 'button',
              className: 'kt-rewind-btn',
              'data-kt-rewind-fallback-close': '',
              autoFocus: true,
              onClick: props.onClose,
            }, '关闭')))
      }
