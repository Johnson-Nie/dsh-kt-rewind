      // ============================================================================
      // client/src/33b-squad-board.js — 设置页「小队」三栏面板（成员 / 任务 / 台账证据）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // 仅订阅 sessions 列表里的 squad 投影；唯一写操作是成员行直连消息（#10），不提供 pause/kill/改派等 steering。
      // ============================================================================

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

      function SquadBoardPanel() {
        var listState = useSquadBoardListState()
        var picked = pickSquadSession(listState, runtime._activeSessionId)
        var messagePair = useState(squadDirectIdleState(''))
        var messageState = messagePair[0]
        var setMessageState = messagePair[1]
        var vm = buildSquadBoardViewModel(picked ? picked.snapshot : null, {
          now: Date.now(),
          sessionTitle: picked ? picked.title : '',
        })
        var sessionId = vm.header.sessionId
        useEffect(function () { setMessageState(squadDirectIdleState('')) }, [sessionId])
        if (!vm.hasSquad) {
          return createElement('div', { className: 'kt-r-panel kt-r-squad', 'data-squad-empty': 'true' },
            createElement('div', { className: 'kt-r-empty' },
              createElement('div', { className: 'kt-r-empty-title' }, vm.emptyTitle),
              createElement('div', { className: 'kt-r-empty-desc' }, vm.emptyDesc)))
        }
        var ui = {
          message: messageState,
          onOpen: function (member) { setMessageState(squadDirectOpen(member)) },
          onDraft: function (value) { setMessageState(function (previous) { return squadDirectDraft(previous, value) }) },
          onCancel: function () { setMessageState(squadDirectIdleState('')) },
          onSubmit: function () {
            if (messageState.sending === true) return
            setMessageState(squadDirectSending(messageState))
            submitSquadDirectMessage(messageState, vm.header.sessionId, sendSquadDirectMessage).then(function (outcome) {
              setMessageState(outcome.state)
            })
          },
        }
        return createElement('div', { className: 'kt-r-panel kt-r-squad', 'data-squad-session': vm.header.sessionId },
          createElement('div', { className: 'kt-r-squad-head' },
            createElement('div', { className: 'kt-r-squad-title', title: vm.header.sessionId }, vm.header.title),
            createElement('span', { className: 'kt-r-badge kt-r-badge-neutral' }, vm.header.readOnlyLabel),
            vm.header.updatedLabel
              ? createElement('span', { className: 'kt-r-squad-updated' }, vm.header.updatedLabel)
              : null),
          createElement('div', { className: 'kt-r-squad-grid' },
            renderSquadMembersColumn(createElement, vm, ui),
            renderSquadTasksColumn(vm),
            renderSquadLedgerColumn(vm)))
      }
