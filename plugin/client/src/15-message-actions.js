      // ============================================================================
      // client/src/15-message-actions.js — 消息级动作（撤回重发 / 删除单条 / 回退到此）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      var ACTION_META = {
        withdraw: {
          title: '撤回并重发',
          desc: '将移除这条用户消息及其后续回复，并把原文回填到输入框，由你编辑后自行发送（不会自动发送）。',
          confirm: '确认撤回',
          danger: false,
        },
        delete: {
          title: '删除单条消息',
          desc: '将把这条消息（连同它的工具调用/结果组）从模型可见上下文中移除，后续消息保留。',
          confirm: '确认删除',
          danger: true,
        },
        'delete-turn': {
          title: '删除整轮',
          desc: '删除本条消息所属整轮（对应用户提问 + 本轮全部 AI 回复、工具过程与报错卡片），后续轮次保留；内容先归档可撤销。',
          confirm: '确认删除整轮',
          danger: true,
        },
        'retry-turn': {
          title: '重试本轮回答',
          desc: '将移除这条用户消息及其后的模型回复、思考过程与工具调用记录（若其后还有其它对话轮次也会一并移除），并用原问题重新让模型回答。被移除内容会先归档，可撤销恢复。',
          confirm: '确认重试',
          danger: false,
        },
        rewind: {
          title: '回退到此',
          desc: '保留这条消息及其之前的对话，只移除它之后的对话（从模型可见上下文与界面隐藏）。',
          confirm: '确认回退',
          danger: true,
        },
      }

      var ACTION_ICON_PATHS = {
        withdraw: ['M3.2 6.4h6.4a3.4 3.4 0 0 1 0 6.8H6.2', 'M6 3.4 3 6.4l3 3'],
        'delete-turn': ['M4.67 14 1.8 11.13c-.67-.67-.67-1.67 0-2.27l6.4-6.4c.67-.67 1.67-.67 2.27 0l3.73 3.73c.67.67.67 1.67 0 2.27L8.67 14', 'M14.67 14H4.67', 'M3.33 7.33l6 6'],
        delete: ['M2.8 4.4h10.4', 'M6.1 4.4V3.1h3.8v1.3', 'M4.5 4.4l.5 8.2h6l.5-8.2', 'M6.7 6.8v3.7', 'M9.3 6.8v3.7'],
        rewind: ['M3.6 3.2v9.6', 'M13 4.1 7.2 8l5.8 3.9z'],
        'retry-turn': ['M13.7 5.4A5.4 5.4 0 1 0 13.7 10.6', 'M14.2 2.4v3.4h-3.4'],
      }

      function renderActionIcon(action) {
        var paths = ACTION_ICON_PATHS[action] || []
        return createElement('svg', {
          className: 'kt-rewind-action-icon',
          viewBox: '0 0 16 16',
          width: 16,
          height: 16,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        }, paths.map(function (d, index) { return createElement('path', { key: index, d: d }) }))
      }

      // --- 消息级动作（user-actions / assistant-actions 共用）。 ---
      function MessageActions(props) {
        var messageId = props.messageId
        var variant = props.variant === 'assistant' ? 'assistant' : 'user'
        var useChat = props.useChat
        var useSession = props.useSession
        var useProjection = props.useProjection

        var chatInfo = useChat(function (snapshot) {
          if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.values !== 'function') return null
          var list = snapshot.nodes.values()
          var found = resolveNodeByMessageId(list, messageId)
          var userSeqs = []
          for (var i = 0; i < list.length; i++) {
            var candidate = list[i]
            if (candidate && candidate.kind === 'user' && candidate.data && isFiniteNumber(candidate.data.seq)) userSeqs.push(candidate.data.seq)
          }
          return { node: found, userSeqs: userSeqs }
        })
        var node = chatInfo ? chatInfo.node : undefined
        var seq = seqOfNode(node)
        var busy = useSession(function (snapshot) {
          return sessionBusyOf(snapshot)
        })
        var projection = useProjection(PROJECTION_KEY)
        var ranges = useMemo(function () { return extractHiddenRanges(projection) }, [projection])
        var lastUserSeq = useMemo(function () {
          return chatInfo && Array.isArray(chatInfo.userSeqs) ? lastVisibleUserSeqOf(chatInfo.userSeqs, ranges) : undefined
        }, [chatInfo, ranges])
        var isLastUserMessage = seq !== undefined && lastUserSeq === seq
        var support = useDomSupport()

        var dialogPair = useState(null)
        var dialog = dialogPair[0]
        var setDialog = dialogPair[1]
        var fallbackPair = useState(null)
        var fallback = fallbackPair[0]
        var setFallback = fallbackPair[1]
        var aliveRef = useRef(true)

        useEffect(function () {
          aliveRef.current = true
          return function () { aliveRef.current = false }
        }, [])

        var hidden = seq !== undefined && isSeqHidden(ranges, seq)

        function openDialog(action) {
          if (seq === undefined || busy) return
          setDialog({
            action: action,
            seq: seq,
            preview: previewOfNode(node, 160),
            localText: extractNodeText(node),
            pending: false,
            error: null,
          })
        }

        function closeDialog() {
          if (dialog && dialog.pending) return
          setDialog(null)
        }

        function confirmDialog() {
          if (!dialog || dialog.pending) return
          var action = dialog.action
          var targetSeq = dialog.seq
          var localText = dialog.localText
          setDialog(function (current) {
            return current ? { action: current.action, seq: current.seq, preview: current.preview, localText: current.localText, pending: true, error: null } : current
          })
          Promise.resolve().then(function () {
            if (action === 'retry-turn') return props.retryTurn(targetSeq)
            if (action === 'withdraw') return props.withdrawMessage(targetSeq)
            if (action === 'delete') return props.deleteMessage(targetSeq)
            if (action === 'delete-turn') return props.deleteTurn(targetSeq)
            return props.rewindTo(targetSeq)
          }).then(function (raw) {
            if (!aliveRef.current) return
            var outcome = normalizeRemoteOutcome(raw)
            if (!outcome.ok) {
              setDialog(function (current) {
                return current ? { action: current.action, seq: current.seq, preview: current.preview, localText: current.localText, pending: false, error: outcome.error } : current
              })
              return
            }
            var value = outcome.value || {}
            var affected = isFiniteNumber(value.affected) ? value.affected : undefined
            setDialog(null)
            if (action === 'retry-turn') {
              showToast('ok', '已重试本轮回答，正在重新生成…')
              return
            }
            if (action === 'withdraw') {
              var text = typeof value.text === 'string' ? value.text : localText
              var refill = props.refillDraft(text)
              if (refill && refill.ok) {
                showToast('ok', '已撤回，原文已回填到输入框（未发送）')
              } else {
                setFallback({ text: text, reason: refill && refill.error ? refill.error : '输入框不可用' })
                showToast('warn', '已撤回，但未能自动回填输入框，请手动复制原文')
              }
              return
            }
            if (action === 'delete') {
              showToast('ok', '已删除该消息' + (affected !== undefined ? '（影响 ' + affected + ' 条）' : ''))
            } else if (action === 'delete-turn') {
              showToast('ok', '已删除整轮' + (affected !== undefined ? '（影响 ' + affected + ' 条）' : ''))
            } else {
              showToast('ok', '已回退到此消息' + (affected !== undefined ? '（移除其后 ' + affected + ' 条）' : ''))
            }
          }, function (error) {
            if (!aliveRef.current) return
            setDialog(function (current) {
              return current ? { action: current.action, seq: current.seq, preview: current.preview, localText: current.localText, pending: false, error: formatRemoteError(error) } : current
            })
          })
        }

        var actions = variant === 'assistant'
          ? [['delete-turn', '删除整轮'], ['delete', '删除单条'], ['rewind', '回退到此']]
          : isLastUserMessage
            ? [['retry-turn', '重试本轮回答'], ['withdraw', '撤回重发'], ['delete-turn', '删除整轮'], ['delete', '删除单条'], ['rewind', '回退到此']]
            : [['retry-turn', '重试本轮回答'], ['delete-turn', '删除整轮'], ['delete', '删除单条'], ['rewind', '回退到此']]

        var actionRow = createElement('span', { className: 'kt-rewind-actions', 'data-kt-rewind-actions': variant },
          actions.map(function (entry) {
            var action = entry[0]
            var label = entry[1]
            var pendingHere = !!(dialog && dialog.pending)
            var disabled = busy || seq === undefined || pendingHere
            var tip = seq === undefined
              ? label + '（未找到该消息在会话日志中的位置）'
              : busy ? label + '（会话正在生成或执行工具，空闲后才能操作）' : label
            return createElement('span', {
              key: action,
              className: 'kt-rewind-action-wrap',
              'data-tip': tip,
            }, createElement('button', {
              type: 'button',
              className: 'kt-rewind-action',
              'data-kt-rewind-action': action,
              'data-danger': action === 'rewind' || action === 'delete' || action === 'delete-turn' ? '1' : undefined,
              'aria-label': label,
              disabled: disabled,
              onClick: function () { openDialog(action) },
            }, pendingHere && dialog && dialog.action === action ? createElement('span', { 'aria-hidden': 'true' }, '…') : renderActionIcon(action)))
          }))

        var degradedBadge = hidden && support === 'missing'
          ? createElement('span', {
            className: 'kt-rewind-degraded',
            'data-kt-rewind-degraded': '',
            title: '该消息已从模型可见上下文移除；当前界面未能隐藏旧行',
          }, '已从上下文移除')
          : null

        var children = []
        if (degradedBadge) children.push(degradedBadge)
        else if (hidden && support === 'ok') children.push(null)
        else children.push(actionRow)

        if (dialog) {
          children.push(createElement(ConfirmDialog, {
            key: 'confirm',
            meta: ACTION_META[dialog.action],
            preview: dialog.preview,
            seq: dialog.seq,
            pending: dialog.pending,
            error: dialog.error,
            onCancel: closeDialog,
            onConfirm: confirmDialog,
          }))
        }
        if (fallback) {
          children.push(createElement(FallbackCopyDialog, {
            key: 'fallback',
            text: fallback.text,
            reason: fallback.reason,
            onClose: function () { setFallback(null) },
          }))
        }
        return createElement(react.Fragment, null, children)
      }
