      // ============================================================================
      // client/src/22-session-dialogs-menu.js — 移入回收站弹窗、全局弹框宿主、会话信息与侧栏菜单项
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 弹框：移入回收站（右键菜单危险操作二次确认）---
      function TidyTrashDialog(props) {
        var pendingPair = useState(false)
        var pending = pendingPair[0]
        var setPending = pendingPair[1]
        var closingPair = useState(false)
        var closing = closingPair[0]
        var setClosing = closingPair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var closeTimerRef = useRef(null)
        var state = props.state || {}
        useEffect(function () { return function () { if (closeTimerRef.current) clearTimeout(closeTimerRef.current) } }, [])

        function requestClose() {
          if (pending || closing) return
          setClosing(true)
          closeTimerRef.current = setTimeout(function () { props.onClose() }, 175)
        }

        function submit() {
          if (pending || closing) return
          setPending(true)
          setError(null)
          callTidy('tidyCall', [JSON.stringify({ op: 'trash', sessionId: state.sessionId, title: state.displayTitle || '' })]).then(function (raw) {
            var out = parseTidyInner(raw)
            setPending(false)
            if (!out.ok) { setError(out.error); return }
            props.onClose()
            showToast('ok', '已移入回收站')
            if (typeof props.onChanged === 'function') props.onChanged()
          }, function (caught) {
            setPending(false)
            setError(formatRemoteError(caught))
          })
        }

        var bytes = isFiniteNumber(state.bytes) ? state.bytes : 0
        return createElement(KtModal, {
          open: !closing,
          kind: 'tidy-trash',
          title: '移入回收站？',
          subtitle: state.displayTitle || shortIdText(state.sessionId),
          icon: 'trash',
          tone: 'warn',
          busy: pending || closing,
          onClose: requestClose,
          footer: createElement('div', { style: { display: 'contents' } },
            createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: pending || closing, onClick: requestClose, 'data-kt-rewind-trash-cancel': '' }, '取消'),
            createElement(KtBtn, { variant: 'dangerSolid', minWidth: 104, loading: pending, onClick: submit, 'data-kt-rewind-trash-confirm': '' }, pending ? '处理中…' : '移入回收站')),
        },
          createElement('div', { className: 'kt-r-effect-bar', 'data-tone': 'warn' },
            createElement('span', { className: 'kt-r-effect-icon' }, ktIcon('info', 15)),
            createElement('span', null, '将移入 1 个对话' + (bytes > 0 ? '（约 ' + formatBytesText(bytes) + '）' : '') + '。保留期内可从「设置 → 对话整理 → 回收站」一键恢复原路径。')),
          createElement('div', { className: 'kt-r-bullet-list' },
            ['运行中、置顶或已受保护的对话不会被移入回收站。', '保留期满后会被物理清理；如需立即找回请在到期前恢复。'].map(function (t, i) {
              return createElement('div', { key: i, className: 'kt-r-bullet' }, createElement('span', { className: 'kt-r-bullet-ico' }, ktIcon('checkCircle', 14)), createElement('span', null, t))
            })),
          error ? createElement(KtNotice, { kind: 'error', text: error, onDismiss: function () { setError(null) } }) : null)
      }

      function GlobalDialogsHost(props) {

        var state = useGlobalDialog()
        var hostRef = useRef(null)
        if (!hostRef.current) hostRef.current = {}
        useEffect(function () {
          var token = hostRef.current
          dialogHosts.push(token)
          return function () {
            var index = dialogHosts.indexOf(token)
            if (index >= 0) dialogHosts.splice(index, 1)
          }
        }, [])
        if (!state) return null
        if (dialogHosts.length > 0 && dialogHosts[0] !== hostRef.current) return null
        if (state.kind === 'handoff') {
          return createElement(HandoffDialog, { state: state, onClose: props.onClose, onOpenSession: props.onOpenSession })
        }
        if (state.kind === 'tidy-trash') {
          return createElement(TidyTrashDialog, { state: state, onClose: props.onClose, onChanged: props.onChanged })
        }
        return null
      }

      // --- 侧栏会话右键菜单条目（sidebar.workspaces.session.menu.item）---
      function useSessionExtraInfo(sessionId) {
        var pair = useState(null)
        var info = pair[0]
        var setInfo = pair[1]
        var errPair = useState(null)
        var error = errPair[0]
        var setError = errPair[1]
        var tickPair = useState(0)
        var tick = tickPair[0]
        var setTick = tickPair[1]
        useEffect(function () {
          var alive = true
          setInfo(null)
          setError(null)
          callTidy('tidyCall', [JSON.stringify({ op: 'sessionInfo', sessionId: sessionId })]).then(function (raw) {
            if (!alive) return
            var out = parseTidyInner(raw)
            if (out.ok && out.data && typeof out.data === 'object') {
              setInfo(out.data)
              setError(null)
            } else {
              setError(out.error || '读取会话信息失败')
            }
          }, function (caught) {
            if (!alive) return
            setError(formatRemoteError(caught) || '读取会话信息失败')
          })
          return function () { alive = false }
        }, [sessionId, tick])
        return {
          info: info,
          error: error,
          reload: function () { setTick(function (n) { return n + 1 }) },
        }
      }

      function SessionInfoErrorItem(props) {
        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': props.menu,
          title: props.error || '',
          onClick: function () {
            dismissMenu(props.menuPair)
            props.onRetry()
          },
        }, '会话信息读取失败，点击重试')
      }

      function HandoffMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var extra = useSessionExtraInfo(props.sessionId)
        var info = extra.info
        if (extra.error && !info) return createElement(SessionInfoErrorItem, { menu: 'handoff', menuPair: menuPair, error: extra.error, onRetry: extra.reload })
        if (info && isHandoffBlockedOrigin(info.origin)) return null
        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': 'handoff',
          onClick: function () {
            dismissMenu(menuPair)
            openGlobalDialog({ kind: 'handoff', sessionId: props.sessionId, displayTitle: props.displayTitle || '' })
          },
        }, '交接…')
      }

      function ProtectMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var extra = useSessionExtraInfo(props.sessionId)
        var info = extra.info
        var busyPair = useState(false)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var label = info && info.protected ? '取消保护' : '保护对话'
        if (extra.error && !info) return createElement(SessionInfoErrorItem, { menu: 'protect', menuPair: menuPair, error: extra.error, onRetry: extra.reload })

        function click() {
          if (!info || busy) return
          dismissMenu(menuPair)
          setBusy(true)
          var op = info.protected ? 'unprotect' : 'protect'
          callTidy('tidyCall', [JSON.stringify({ op: op, sessionId: props.sessionId })]).then(function (raw) {
            setBusy(false)
            var out = parseTidyInner(raw)
            if (!out.ok) { showToast('error', out.error); return }
            showToast('ok', info.protected ? '已取消保护' : '已保护该对话（不自动归档、永不删除）')
            extra.reload()
          }, function (caught) {
            setBusy(false)
            showToast('error', formatRemoteError(caught))
          })
        }

        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': 'protect',
          disabled: busy || !info,
          onClick: click,
        }, busy ? '处理中…' : label)
      }

      function ArchiveMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var extra = useSessionExtraInfo(props.sessionId)
        var info = extra.info
        var busyPair = useState(false)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var archived = !!(info && info.archived)
        var blocked = !!info && !archived && (info.live === true || info.pinned === true)
        var label = archived ? '取消归档' : '立即归档'
        var reason = !info ? '' : blocked ? (info.pinned ? '置顶对话不可归档（先取消置顶）' : '会话正在使用中') : ''
        if (extra.error && !info) return createElement(SessionInfoErrorItem, { menu: 'archive', menuPair: menuPair, error: extra.error, onRetry: extra.reload })

        function click() {
          if (!info || busy || blocked) return
          dismissMenu(menuPair)
          setBusy(true)
          var op = archived ? 'unarchive' : 'archive'
          callTidy('tidyCall', [JSON.stringify({ op: op, sessionId: props.sessionId })]).then(function (raw) {
            setBusy(false)
            var out = parseTidyInner(raw)
            if (!out.ok) { showToast('error', out.error); return }
            showToast('ok', archived ? '已取消归档' : '已归档该对话')
            extra.reload()
          }, function (caught) {
            setBusy(false)
            showToast('error', formatRemoteError(caught))
          })
        }

        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': 'archive',
          disabled: busy || !info || blocked,
          title: reason,
          onClick: click,
        }, busy ? '处理中…' : label)
      }

      function TrashMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var extra = useSessionExtraInfo(props.sessionId)
        var info = extra.info
        var blocked = !!info && (info.live === true || info.pinned === true || info.protected === true)
        var reason = !info ? '' : info.live ? '会话正在使用中' : info.pinned ? '置顶对话不可删除（先取消置顶）' : info.protected ? '受保护的对话永不删除（先取消保护）' : ''
        if (extra.error && !info) return createElement(SessionInfoErrorItem, { menu: 'trash', menuPair: menuPair, error: extra.error, onRetry: extra.reload })

        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': 'trash',
          disabled: !info || blocked,
          title: reason,
          onClick: function () {
            if (!info || blocked) return
            dismissMenu(menuPair)
            openGlobalDialog({
              kind: 'tidy-trash',
              sessionId: props.sessionId,
              displayTitle: props.displayTitle || '',
              bytes: isFiniteNumber(info.bytes) ? info.bytes : 0,
            })
          },
        }, '移入回收站')
      }
