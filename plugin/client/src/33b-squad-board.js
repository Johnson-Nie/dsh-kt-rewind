      // ============================================================================
      // client/src/33b-squad-board.js — 设置页「小队」三栏面板（成员 / 任务 / 台账证据）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // 打开时主动查询根会话 squad 状态（每 3s，仅面板存活期间），同时订阅 sessions 列表投影兜底；
      // 唯一写操作是成员行直连消息（#10），不提供 pause/kill/改派等 steering。
      // ============================================================================

      var SQUAD_BOARD_POLL_MS = 3000

      function sendSquadDirectMessage(payload) {
        return callTidy('tidyCall', [JSON.stringify(payload)]).then(function (raw) {
          return parseSquadDirectSendResult(raw)
        }, function (caught) {
          return { ok: false, error: formatRemoteError(caught) }
        })
      }

      function useSquadBoardListState() {
        var list = runtime._sessions && runtime._sessions.list ? runtime._sessions.list : null
        var subscribe = useMemo(function () {
          return function (callback) {
            return list && typeof list.subscribe === 'function' ? list.subscribe(callback) : function () {}
          }
        }, [list])
        var getSnapshot = useMemo(function () {
          return function () {
            return list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null
          }
        }, [list])
        return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      }

      function squadBadgeNode(key, label, tone) {
        return createElement('span', { key: key, className: 'kt-r-badge kt-r-badge-' + tone }, label)
      }

      function renderSquadTasksColumn(vm) {
        var rows = vm.columns.tasks.map(function (task) {
          return createElement('div', { key: 'squad-task-' + task.id, className: 'kt-r-squad-row', 'data-squad-task': task.id, 'data-squad-task-status': task.status },
            createElement('div', { className: 'kt-r-squad-rowtop' },
              createElement('span', { className: 'kt-r-squad-id' }, task.id),
              createElement('span', { className: 'kt-r-badge kt-r-badge-' + task.statusTone }, task.statusLabel)),
            createElement('div', { className: 'kt-r-squad-subject', title: task.description || undefined }, task.subject),
            createElement('div', {
              className: 'kt-r-squad-location' + (task.blocked ? ' is-blocked' : (task.ready ? ' is-ready' : '')),
            }, task.locationLabel),
            task.warningLabel
              ? createElement('div', { className: 'kt-r-squad-warning' }, task.warningLabel)
              : null)
        })
        var summary = '共 ' + vm.board.total + ' · 可认领 ' + vm.board.ready + ' · 受阻 ' + vm.board.blocked
        var split = '待认领 ' + vm.board.pending + ' · 进行中 ' + vm.board.inProgress + ' · 已完成 ' + vm.board.completed
        return createElement('section', { key: 'squad-col-tasks', className: 'kt-r-card kt-r-squad-col', 'aria-label': '任务' },
          createElement('div', { className: 'kt-r-card-head' },
            createElement('div', { className: 'kt-r-card-title' }, '任务'),
            createElement('span', { className: 'kt-r-squad-count' }, String(vm.summary.tasks))),
          createElement('div', { className: 'kt-r-squad-summary' }, summary),
          createElement('div', { className: 'kt-r-squad-summary' }, split),
          rows.length > 0
            ? createElement('div', { className: 'kt-r-squad-list' }, rows)
            : createElement('div', { className: 'kt-r-squad-none' }, '任务板还是空的'))
      }

      function renderSquadLedgerColumn(vm) {
        var rows = vm.columns.ledger.map(function (entry) {
          return createElement('div', { key: 'squad-ledger-' + entry.id, className: 'kt-r-squad-row', 'data-squad-ledger': entry.id, 'data-squad-ledger-passed': entry.passed ? 'true' : 'false' },
            createElement('div', { className: 'kt-r-squad-rowtop' },
              squadBadgeNode('verdict', entry.verdictLabel, entry.verdictTone),
              createElement('span', { className: 'kt-r-squad-exit' }, entry.exitLabel)),
            createElement('code', { className: 'kt-r-squad-command', title: entry.command }, entry.command),
            createElement('div', { className: 'kt-r-squad-meta' }, entry.taskLabel + ' · ' + entry.actorLabel),
            createElement('div', { className: 'kt-r-squad-meta' }, entry.timeLabel + ' · ' + entry.cwdLabel),
            createElement('div', { className: 'kt-r-squad-meta', title: (entry.fingerprintFull || '无指纹') + ' · 范围 ' + entry.scopeLabel }, '指纹 ' + entry.fingerprintShort))
        })
        var summary = '通过 ' + vm.summary.green + ' · 失败 ' + vm.summary.red
        return createElement('section', { key: 'squad-col-ledger', className: 'kt-r-card kt-r-squad-col', 'aria-label': '台账证据' },
          createElement('div', { className: 'kt-r-card-head' },
            createElement('div', { className: 'kt-r-card-title' }, '台账证据'),
            createElement('span', { className: 'kt-r-squad-count' }, String(vm.summary.ledger))),
          createElement('div', { className: 'kt-r-squad-summary' }, summary),
          rows.length > 0
            ? createElement('div', { className: 'kt-r-squad-list' }, rows)
            : createElement('div', { className: 'kt-r-squad-none' }, '暂无验证记录'))
      }

      function squadRootOptionLabel(root) {
        var title = squadText(root.title || squadShortId(root.sessionId), 40) || squadShortId(root.sessionId)
        var runLabel = typeof root.runningMembers === 'number' && root.runningMembers > 0
          ? root.runningMembers + ' 人运行中'
          : (root.running === true ? '队长运行中' : '无成员运行')
        var taskLabel = (typeof root.taskCount === 'number' ? root.taskCount : 0) + ' 任务'
        var accessLabel = squadRootReadOnly(root) === true ? '只读' : '可操作'
        return title + ' · ' + runLabel + ' · ' + taskLabel + ' · ' + accessLabel
      }

      /** 小队根会话切换器（#54）：列出可切换的小队根，标注运行中成员数/任务数/读写态。 */
      function renderSquadRootSwitcher(roots, selectedId, onSelect) {
        var list = sortSquadRoots(roots)
        if (list.length === 0) return null
        return createElement('select', {
          className: 'kt-r-input kt-r-squad-switch',
          'aria-label': '切换小队会话',
          title: '切换小队会话',
          'data-squad-switcher': 'true',
          value: selectedId || '',
          style: { marginLeft: 'auto', maxWidth: '240px', minWidth: '120px', height: '28px', fontSize: '12px', padding: '0 8px' },
          onChange: function (event) {
            var value = event && event.target ? String(event.target.value || '') : ''
            if (value !== '' && typeof onSelect === 'function') onSelect(value)
          },
        }, list.map(function (root) {
          return createElement('option', { key: 'squad-root-' + root.sessionId, value: root.sessionId, 'data-squad-root-option': root.sessionId }, squadRootOptionLabel(root))
        }))
      }

      function SquadBoardPanel() {
        var listState = useSquadBoardListState()
        var activeId = runtime._activeSessionId ? String(runtime._activeSessionId) : ''
        var picked = pickSquadSession(listState, runtime._activeSessionId)
        var queryPair = useState({ status: 'loading', snapshot: null, error: '' })
        var query = queryPair[0]
        var setQuery = queryPair[1]
        var rootsPair = useState(null)
        var hostRoots = rootsPair[0]
        var setHostRoots = rootsPair[1]
        var manualPair = useState('')
        var manualId = manualPair[0]
        var setManualId = manualPair[1]
        var pollRef = useRef(null)
        var messagePair = useState(squadDirectIdleState(''))
        var messageState = messagePair[0]
        var setMessageState = messagePair[1]
        // #54：默认选当前活跃小队根；手动选择优先，所选根消失后回退默认。
        var selectedId = selectSquadRoot(hostRoots, {
          manualSessionId: manualId,
          activeSessionId: activeId,
          fallbackSessionId: activeId,
        })
        var selectedRef = useRef('')
        selectedRef.current = selectedId
        var requestedRef = useRef(null)
        var inFlightRef = useRef(false)
        var dirtyRef = useRef(false)
        var querySnapshot = squadSnapshotUsable(query && query.snapshot) ? query.snapshot : null
        var selectedRoot = null
        if (Array.isArray(hostRoots) && selectedId !== '') {
          selectedRoot = hostRoots.filter(function (root) { return root && root.sessionId === selectedId })[0] || null
        }
        var matchedSnapshot = null
        if (querySnapshot) {
          if (hostRoots === null || selectedId === '' || String(querySnapshot.rootSessionId || '') === selectedId) matchedSnapshot = querySnapshot
        }
        var pickedSnapshot = picked && squadSnapshotUsable(picked.snapshot) && (hostRoots === null || picked.sessionId === selectedId)
          ? picked.snapshot
          : null
        var displaySnapshot = matchedSnapshot || pickedSnapshot
        var rootAccess = selectedRoot ? squadRootReadOnly(selectedRoot) : undefined
        var vm = buildSquadBoardViewModel(displaySnapshot, {
          now: Date.now(),
          sessionTitle: selectedRoot && selectedRoot.title
            ? selectedRoot.title
            : (matchedSnapshot ? (matchedSnapshot.rootTitle || '') : (picked ? picked.title : '')),
          readOnly: rootAccess,
        })
        var sessionId = vm.header.sessionId
        var effectiveStatus = query.status
        if (Array.isArray(hostRoots) && selectedId !== '' && !vm.hasSquad && query.status !== 'error') effectiveStatus = 'loading'
        useEffect(function () {
          var cancelled = false
          function pollNow() {
            if (cancelled) return
            if (inFlightRef.current) { dirtyRef.current = true; return }
            inFlightRef.current = true
            dirtyRef.current = false
            var targetId = selectedRef.current || ''
            requestedRef.current = targetId
            var payload = { op: 'squadBoardGet' }
            if (targetId) payload.sessionId = targetId
            var request
            try {
              request = callTidy('tidyCall', [JSON.stringify(payload)])
            } catch (caught) {
              request = Promise.reject(caught)
            }
            Promise.resolve(request).then(function (raw) {
              if (cancelled) return
              var parsed = parseTidyInner(raw)
              if (!parsed.ok) {
                var reason = parsed.error || '读取失败'
                setQuery(function (previous) {
                  return { status: 'error', snapshot: previous && squadSnapshotUsable(previous.snapshot) ? previous.snapshot : null, error: reason }
                })
                return
              }
              var data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {}
              var snapshot = data.snapshot && typeof data.snapshot === 'object' ? data.snapshot : null
              var roots = Array.isArray(data.roots) ? data.roots : null
              setHostRoots(roots)
              setQuery({ status: 'ok', snapshot: snapshot, error: '' })
            }, function (caught) {
              if (cancelled) return
              var reason = formatRemoteError(caught)
              setQuery(function (previous) {
                return { status: 'error', snapshot: previous && squadSnapshotUsable(previous.snapshot) ? previous.snapshot : null, error: reason }
              })
            }).then(function () {
              inFlightRef.current = false
              if (!cancelled && dirtyRef.current) {
                dirtyRef.current = false
                pollNow()
              }
            })
          }
          pollRef.current = pollNow
          pollNow()
          var timer = setInterval(pollNow, SQUAD_BOARD_POLL_MS)
          return function () {
            cancelled = true
            inFlightRef.current = false
            dirtyRef.current = false
            if (pollRef.current === pollNow) pollRef.current = null
            if (timer !== undefined && timer !== null) clearInterval(timer)
          }
        }, [])
        useEffect(function () {
          if (selectedId === '') return
          if (typeof pollRef.current !== 'function') return
          if (requestedRef.current === selectedId) return
          pollRef.current()
        }, [selectedId])
        useEffect(function () {
          if (manualId !== '' && Array.isArray(hostRoots) && !hostRoots.some(function (root) { return root && root.sessionId === manualId })) {
            setManualId('')
          }
        }, [hostRoots, manualId])
        useEffect(function () { setMessageState(squadDirectIdleState('')) }, [sessionId])
        if (!vm.hasSquad) {
          if (effectiveStatus === 'loading') {
            return createElement('div', { className: 'kt-r-panel kt-r-squad', 'data-squad-loading': 'true' },
              createElement('div', { className: 'kt-r-empty' },
                createElement('div', { className: 'kt-r-empty-desc' }, '正在读取小队状态…')))
          }
          if (effectiveStatus === 'error') {
            return createElement('div', { className: 'kt-r-panel kt-r-squad', 'data-squad-unavailable': 'true' },
              createElement('div', { className: 'kt-r-empty' },
                createElement('div', { className: 'kt-r-empty-title' }, '小队状态暂时不可用'),
                createElement('div', { className: 'kt-r-empty-desc' }, '正在自动重试')))
          }
          return createElement('div', { className: 'kt-r-panel kt-r-squad', 'data-squad-empty': 'true' },
            createElement('div', { className: 'kt-r-empty' },
              createElement('div', { className: 'kt-r-empty-title' }, vm.emptyTitle),
              createElement('div', { className: 'kt-r-empty-desc' }, vm.emptyDesc)))
        }
        var ui = {
          message: messageState,
          onOpen: function (member) { if (vm.readOnly !== true) setMessageState(squadDirectOpen(member)) },
          onDraft: function (value) { setMessageState(function (previous) { return squadDirectDraft(previous, value) }) },
          onCancel: function () { setMessageState(squadDirectIdleState('')) },
          onSubmit: function () {
            if (vm.readOnly === true) return
            if (messageState.sending === true) return
            setMessageState(squadDirectSending(messageState))
            submitSquadDirectMessage(messageState, vm.header.sessionId, sendSquadDirectMessage).then(function (outcome) {
              setMessageState(outcome.state)
              if (outcome && outcome.sent === true && typeof pollRef.current === 'function') pollRef.current()
            })
          },
        }
        return createElement('div', { className: 'kt-r-panel kt-r-squad', 'data-squad-session': vm.header.sessionId, 'data-squad-readonly': vm.readOnly ? 'true' : 'false' },
          createElement('div', { className: 'kt-r-squad-head' },
            createElement('div', { className: 'kt-r-squad-title', title: vm.header.sessionId }, vm.header.title),
            createElement('span', {
              className: 'kt-r-badge kt-r-badge-' + (vm.operable ? 'good' : 'neutral'),
              'data-squad-access': vm.operable ? 'operable' : (vm.readOnly ? 'readonly' : 'legacy'),
            }, vm.header.readOnlyLabel),
            vm.header.updatedLabel
              ? createElement('span', { className: 'kt-r-squad-updated' }, vm.header.updatedLabel)
              : null,
            renderSquadRootSwitcher(hostRoots, selectedId, function (nextId) {
              setManualId(nextId)
              setMessageState(squadDirectIdleState(''))
            })),
          createElement('div', { className: 'kt-r-squad-grid' },
            renderSquadMembersColumn(createElement, vm, ui),
            renderSquadTasksColumn(vm),
            renderSquadLedgerColumn(vm)))
      }

      // 测试接缝：client 测试用假 React Hooks 挂载真实面板组件，验证挂载查询/轮询/卸载清理；生产不读取。
      if (typeof globalScope !== 'undefined' && globalScope) {
        globalScope.__ktRewindUiInternals = globalScope.__ktRewindUiInternals || {}
        globalScope.__ktRewindUiInternals.SquadBoardPanel = SquadBoardPanel
      }
