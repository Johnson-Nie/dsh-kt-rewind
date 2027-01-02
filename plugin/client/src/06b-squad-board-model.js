      // ============================================================================
      // client/src/06b-squad-board-model.js — 小队 Live board 只读视图模型（纯函数，无 DOM）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================

      var SQUAD_EMPTY_TITLE = '当前没有小队'
      var SQUAD_EMPTY_DESC = '启用 squad 预设后，成员、任务和台账会显示在这里。'
      var SQUAD_DIRECT_MAX_CHARS = 4000

      /** 成员行监控徽标：只认 monitor 的 paused / stalled；无状态返回 null（不显示异常）。 */
      function squadMonitorBadgeOf(status) {
        if (status === 'paused') return { status: 'paused', label: '配额暂停', tone: 'danger' }
        if (status === 'stalled') return { status: 'stalled', label: '无响应', tone: 'warn' }
        return null
      }

      function squadDirectIdleState(notice) {
        return { targetId: '', targetName: '', draft: '', sending: false, error: '', notice: typeof notice === 'string' ? notice : '' }
      }

      function squadDirectOpen(member) {
        var id = member && typeof member.id === 'string' ? member.id : ''
        var name = member && typeof member.name === 'string' && member.name !== '' ? member.name : '成员'
        return id === '' ? squadDirectIdleState('') : { targetId: id, targetName: name, draft: '', sending: false, error: '', notice: '' }
      }

      function squadDirectDraft(state, draft) {
        return Object.assign({}, state, { draft: String(draft === undefined || draft === null ? '' : draft), error: '' })
      }

      function squadDirectSending(state) {
        return Object.assign({}, state, { sending: true, error: '' })
      }

      function squadDirectFailure(state, error) {
        return Object.assign({}, state, { sending: false, error: String(error === undefined || error === null || error === '' ? '发送失败' : error) })
      }

      function squadDirectSuccess(state, data) {
        var name = state && state.targetName ? state.targetName : '成员'
        var trace = data && data.trace && typeof data.trace === 'object' ? data.trace : null
        var notice = '已发送给 ' + name
        if (trace) {
          notice += trace.recorded
            ? ' · 已写入任务留痕'
            : ' · 留痕未写入' + (trace.error ? '：' + formatRemoteError(trace.error) : '')
        }
        return squadDirectIdleState(notice)
      }

      /** 校验并归一化直连文本（与 Host squad-direct 同口径：trim、非空、上限 4000 字）。 */
      function normalizeSquadDirectText(text) {
        var value = String(text === undefined || text === null ? '' : text).trim()
        if (value === '') return { ok: false, error: '消息不能为空' }
        if (value.length > SQUAD_DIRECT_MAX_CHARS) {
          return { ok: false, error: '消息过长（' + value.length + ' 字），上限 ' + SQUAD_DIRECT_MAX_CHARS + ' 字' }
        }
        return { ok: true, text: value }
      }

      /** 生成 squadDirectSend tidyCall 入参；目标或会话缺失时安全拒绝。 */
      function buildSquadDirectSendPayload(rootSessionId, targetAgentId, text) {
        var rootId = typeof rootSessionId === 'string' ? rootSessionId.trim() : ''
        var targetId = typeof targetAgentId === 'string' ? targetAgentId.trim() : ''
        if (rootId === '') return { ok: false, error: '缺少小队会话标识' }
        if (targetId === '') return { ok: false, error: '缺少成员目标' }
        var normalized = normalizeSquadDirectText(text)
        if (!normalized.ok) return normalized
        return { ok: true, payload: { op: 'squadDirectSend', rootSessionId: rootId, targetAgentId: targetId, text: normalized.text } }
      }

      /** 解析 tidyCall 外层 RemoteResult 与内层 {ok,json}；失败保留具体错误。 */
      function parseSquadDirectSendResult(raw) {
        var outcome = normalizeRemoteOutcome(raw)
        if (!outcome.ok) return { ok: false, error: outcome.error }
        var value = outcome.value || {}
        if (value.ok === false) return { ok: false, error: value.error || '发送失败' }
        var data = {}
        if (typeof value.json === 'string') {
          if (value.json !== '') {
            try { data = JSON.parse(value.json) } catch { return { ok: false, error: '响应 JSON 解析失败' } }
          }
        } else if (value.json && typeof value.json === 'object') {
          data = value.json
        }
        return { ok: true, data: data }
      }

      /**
       * 提交直连消息：校验 → sending → 调用发送函数 → 成功清输入并留 notice / 失败保留草稿与具体错误。
       * @returns {Promise<{ ok: boolean, sent: boolean, error: string, state: any }>}
       */
      function submitSquadDirectMessage(state, rootSessionId, sendFn) {
        var current = state && typeof state === 'object' ? state : squadDirectIdleState('')
        var built = buildSquadDirectSendPayload(rootSessionId, current.targetId, current.draft)
        if (!built.ok) {
          return Promise.resolve({ ok: false, sent: false, error: built.error, state: squadDirectFailure(current, built.error) })
        }
        if (typeof sendFn !== 'function') {
          return Promise.resolve({ ok: false, sent: false, error: '发送服务不可用', state: squadDirectFailure(current, '发送服务不可用') })
        }
        var sending = squadDirectSending(current)
        var pending
        try { pending = Promise.resolve(sendFn(built.payload)) } catch (caught) { pending = Promise.reject(caught) }
        return pending.then(function (result) {
          if (result && result.ok) {
            return { ok: true, sent: true, error: '', state: squadDirectSuccess(sending, result.data) }
          }
          var error = result && typeof result.error === 'string' && result.error !== '' ? result.error : '发送失败'
          return { ok: false, sent: false, error: error, state: squadDirectFailure(sending, error) }
        }, function (caught) {
          var error = formatRemoteError(caught)
          return { ok: false, sent: false, error: error, state: squadDirectFailure(sending, error) }
        })
      }

      function squadToneOf(status) {
        if (status === 'running' || status === 'in_progress') return 'accent'
        if (status === 'waiting') return 'warn'
        if (status === 'done' || status === 'completed') return 'good'
        if (status === 'pending') return 'neutral'
        return 'neutral'
      }

      function squadMemberStatusLabel(status) {
        if (status === 'running') return '进行中'
        if (status === 'waiting') return '停在中途'
        if (status === 'done') return '已完成'
        return '待命'
      }

      function squadTaskStatusLabel(status) {
        if (status === 'in_progress') return '进行中'
        if (status === 'completed') return '已完成'
        if (status === 'pending') return '待认领'
        return '状态未知'
      }

      function squadPad2(value) {
        return value < 10 ? '0' + value : String(value)
      }

      function squadDateTimeText(at) {
        if (typeof at !== 'number' || !isFinite(at) || at <= 0) return '时间未记录'
        var date = new Date(at)
        if (isNaN(date.getTime())) return '时间未记录'
        return date.getFullYear() + '-' + squadPad2(date.getMonth() + 1) + '-' + squadPad2(date.getDate()) + ' ' + squadPad2(date.getHours()) + ':' + squadPad2(date.getMinutes())
      }

      function formatSquadRelativeTime(at, now) {
        if (typeof at !== 'number' || !isFinite(at) || at <= 0) return '暂无活动'
        var current = typeof now === 'number' && isFinite(now) ? now : Date.now()
        var diff = Math.max(0, current - at)
        if (diff < 10000) return '刚刚'
        if (diff < 60000) return Math.floor(diff / 1000) + ' 秒前'
        if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前'
        if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前'
        if (diff < 2592000000) return Math.floor(diff / 86400000) + ' 天前'
        return squadDateTimeText(at)
      }

      function squadShortId(id) {
        var text = String(id === undefined || id === null ? '' : id)
        return text.length > 14 ? text.slice(0, 12) + '…' : text
      }

      function squadText(value, max) {
        var text = String(value === undefined || value === null ? '' : value).replace(/\s+/gu, ' ').trim()
        return text.length > max ? text.slice(0, max) + '…' : text
      }

      function squadArray(value) {
        return Array.isArray(value) ? value : []
      }

      function squadIsEmptySnapshot(snapshot) {
        return !snapshot || typeof snapshot !== 'object' || snapshot.version !== 1 || !Array.isArray(snapshot.members) || !snapshot.board || typeof snapshot.board !== 'object' || !Array.isArray(snapshot.board.tasks) || !Array.isArray(snapshot.ledger)
      }

      /** 投影/主动查询返回的快照是否可安全渲染（version 1 + 三栏数组齐全）。 */
      function squadSnapshotUsable(snapshot) {
        return !squadIsEmptySnapshot(snapshot)
      }

      /**
       * 从 client sessions 列表状态中选出带 squad 投影的会话。
       * 优先当前会话（preferredSessionId 命中且有 squad），否则取最近更新的一份快照。
       * @param {any} listState - ctx.sessions.list.getSnapshot()。
       * @param {string} [preferredSessionId]
       * @returns {{ sessionId: string, title: string, updatedAt: number, snapshot: any } | null}
       */
      function pickSquadSession(listState, preferredSessionId) {
        if (!listState || typeof listState !== 'object') return null
        var byId = listState.byId && typeof listState.byId === 'object' ? listState.byId : {}
        var projections = listState.projectionsBySession && typeof listState.projectionsBySession === 'object' ? listState.projectionsBySession : {}
        var seen = {}
        var ids = []
        function pushId(id) {
          var key = String(id)
          if (key === '' || seen[key]) return
          seen[key] = true
          ids.push(key)
        }
        squadArray(listState.ids).forEach(pushId)
        Object.keys(byId).forEach(pushId)
        Object.keys(projections).forEach(pushId)
        var candidates = []
        ids.forEach(function (id) {
          var projection = projections[id]
          if (!projection) return
          var values = projection.values && typeof projection.values === 'object' ? projection.values : projection
          var rewind = values && values[PROJECTION_KEY]
          var snapshot = rewind && rewind.squad
          if (squadIsEmptySnapshot(snapshot)) return
          var summary = byId[id] || {}
          var title = summary.title || summary.displayTitle || snapshot.rootTitle || squadShortId(id)
          var updatedAt = typeof summary.updatedAt === 'number' ? summary.updatedAt : (typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : 0)
          candidates.push({
            sessionId: id,
            title: String(title),
            updatedAt: updatedAt,
            snapshot: snapshot,
            preferred: preferredSessionId !== undefined && preferredSessionId !== null && String(preferredSessionId) === id,
          })
        })
        if (candidates.length === 0) return null
        var preferred = candidates.filter(function (item) { return item.preferred })[0]
        var chosen = preferred
        if (!chosen) {
          candidates.sort(function (a, b) { return b.updatedAt - a.updatedAt })
          chosen = candidates[0]
        }
        return { sessionId: chosen.sessionId, title: chosen.title, updatedAt: chosen.updatedAt, snapshot: chosen.snapshot }
      }

      function squadRootRunningMembers(root) {
        return Boolean(root && typeof root.runningMembers === 'number' && isFinite(root.runningMembers) && root.runningMembers > 0)
      }

      /** 小队根是否处于活跃态：队长在跑或有成员在跑（只读旧根不算活跃）。 */
      function squadRootIsActive(root) {
        return Boolean(root && (root.running === true || root.hasRunningMembers === true || squadRootRunningMembers(root)))
      }

      /** 小队根读写态：true 只读 / false 可操作 / undefined 宿主未提供（旧宿主）。 */
      function squadRootReadOnly(root) {
        if (!root || typeof root !== 'object') return undefined
        if (root.readOnly === true || root.readOnly === false) return root.readOnly
        if (root.operable === true || root.operable === false) return !root.operable
        return undefined
      }

      /** 归一化按「有成员/队长在跑优先、最近活动其次」排序（与宿主 listRoots 同口径）。 */
      function sortSquadRoots(roots) {
        var list = squadArray(roots).filter(function (root) {
          return root && typeof root === 'object' && typeof root.sessionId === 'string' && root.sessionId !== ''
        }).slice()
        list.sort(function (a, b) {
          var activeA = squadRootIsActive(a) ? 1 : 0
          var activeB = squadRootIsActive(b) ? 1 : 0
          if (activeA !== activeB) return activeB - activeA
          var atA = typeof a.lastActivityAt === 'number' && isFinite(a.lastActivityAt) ? a.lastActivityAt : 0
          var atB = typeof b.lastActivityAt === 'number' && isFinite(b.lastActivityAt) ? b.lastActivityAt : 0
          if (atA !== atB) return atB - atA
          if (a.sessionId === b.sessionId) return 0
          return a.sessionId < b.sessionId ? -1 : 1
        })
        return list
      }

      /**
       * 选出面板应展示的小队根（#54）。
       * - 手动选择且该根仍在列表 → 保持手动选择；
       * - roots 不是数组（旧宿主不返回 roots）→ 回退 fallbackSessionId（保持旧行为）；
       * - 当前 activeSessionId 本身是小队根：可操作则用它；只读/已关闭且另有可操作根 → 切到最优可操作根；
       * - active 不是小队根/缺失 → 选最优根（有成员在跑优先、其次最近活动）。
       */
      function selectSquadRoot(roots, options) {
        var opts = options && typeof options === 'object' ? options : {}
        var fallback = typeof opts.fallbackSessionId === 'string' ? opts.fallbackSessionId : ''
        if (!Array.isArray(roots)) return fallback
        var list = sortSquadRoots(roots)
        if (list.length === 0) return ''
        var manual = typeof opts.manualSessionId === 'string' ? opts.manualSessionId : ''
        if (manual !== '' && list.some(function (root) { return root.sessionId === manual })) return manual
        var activeId = typeof opts.activeSessionId === 'string' ? opts.activeSessionId : ''
        var activeRoot = null
        if (activeId !== '') activeRoot = list.filter(function (root) { return root.sessionId === activeId })[0] || null
        if (activeRoot) {
          if (squadRootReadOnly(activeRoot) !== true) return activeRoot.sessionId
          var better = list.filter(function (root) {
            return root.sessionId !== activeRoot.sessionId && squadRootReadOnly(root) !== true
          })[0]
          if (better) return better.sessionId
          return activeRoot.sessionId
        }
        return list[0].sessionId
      }

      function squadEmptyViewModel() {
        return {
          hasSquad: false,
          readOnly: false,
          operable: false,
          emptyTitle: SQUAD_EMPTY_TITLE,
          emptyDesc: SQUAD_EMPTY_DESC,
          header: { sessionId: '', title: '', updatedLabel: '', readOnlyLabel: '只读' },
          summary: { members: 0, tasks: 0, ledger: 0, green: 0, red: 0 },
          board: { total: 0, pending: 0, inProgress: 0, completed: 0, ready: 0, blocked: 0 },
          columns: { members: [], tasks: [], ledger: [] },
        }
      }

      function renderSquadMembersColumn(createElement, vm, ui) {
        var handlers = ui && typeof ui === 'object' ? ui : {}
        var message = handlers.message && typeof handlers.message === 'object' ? handlers.message : squadDirectIdleState('')
        var rows = vm.columns.members.map(function (member) {
          var badges = [
            createElement('span', { key: 'role', className: 'kt-r-badge kt-r-badge-' + (member.role === 'lead' ? 'cyan' : 'neutral') }, member.roleLabel),
            createElement('span', { key: 'status', className: 'kt-r-badge kt-r-badge-' + member.statusTone }, member.statusLabel),
          ]
          if (member.monitorBadge) {
            badges.push(createElement('span', {
              key: 'monitor',
              className: 'kt-r-badge kt-r-badge-' + member.monitorBadge.tone,
              'data-squad-monitor': member.monitorBadge.status,
              'aria-label': '监控状态：' + member.monitorBadge.label,
            }, member.monitorBadge.label))
          }
          var messageNode = null
          if (member.canMessage && message.targetId === member.id) {
            var sending = message.sending === true
            messageNode = createElement('div', { className: 'kt-r-squad-msg', 'data-squad-msg-form': member.id },
              createElement('input', {
                type: 'text',
                className: 'kt-r-squad-msg-input kt-r-input',
                'aria-label': '发给 ' + member.name + ' 的消息',
                placeholder: '输入消息',
                value: typeof message.draft === 'string' ? message.draft : '',
                disabled: sending,
                onChange: function (event) {
                  if (typeof handlers.onDraft === 'function') handlers.onDraft(event && event.target ? event.target.value : '')
                },
                onKeyDown: function (event) {
                  if (event && event.key === 'Enter' && !event.shiftKey) {
                    if (event.preventDefault) event.preventDefault()
                    if (!sending && typeof handlers.onSubmit === 'function') handlers.onSubmit()
                  }
                },
              }),
              createElement('div', { className: 'kt-r-squad-msg-actions' },
                createElement('button', {
                  type: 'button',
                  className: 'kt-r-squad-msg-send kt-r-btn kt-r-btn-primary',
                  disabled: sending,
                  onClick: function () { if (!sending && typeof handlers.onSubmit === 'function') handlers.onSubmit() },
                }, sending ? '发送中…' : '发送'),
                createElement('button', {
                  type: 'button',
                  className: 'kt-r-squad-msg-cancel kt-r-btn',
                  disabled: sending,
                  onClick: function () { if (typeof handlers.onCancel === 'function') handlers.onCancel() },
                }, '取消')),
              message.error ? createElement('div', { className: 'kt-r-squad-msg-error', role: 'alert' }, message.error) : null)
          } else if (member.canMessage) {
            messageNode = createElement('button', {
              type: 'button',
              className: 'kt-r-squad-msg-open kt-r-btn kt-r-btn-sm',
              'aria-label': member.messageAriaLabel,
              title: member.messageAriaLabel,
              onClick: function () { if (typeof handlers.onOpen === 'function') handlers.onOpen(member) },
            }, '发消息')
          }
          return createElement('div', { key: 'squad-member-' + member.id, className: 'kt-r-squad-row', 'data-squad-member': member.id },
            createElement('div', { className: 'kt-r-squad-rowtop' },
              createElement('span', { className: 'kt-r-squad-name', title: member.id }, member.name),
              badges),
            createElement('div', { className: 'kt-r-squad-meta' }, member.presetLabel + ' · ' + member.modelLabel),
            createElement('div', { className: 'kt-r-squad-task' }, (member.taskId ? '认领：' : '') + member.taskLabel),
            createElement('div', { className: 'kt-r-squad-activity' }, '最近活动 ' + member.activityLabel),
            messageNode ? createElement('div', { className: 'kt-r-squad-msgwrap' }, messageNode) : null)
        })
        var notice = message.notice ? createElement('div', { className: 'kt-r-squad-msg-notice', role: 'status' }, message.notice) : null
        var readOnlyHint = vm.readOnly === true
          ? createElement('div', { className: 'kt-r-squad-none', 'data-squad-readonly-hint': 'true' }, '只读会话：切换到可操作的小队后可给成员发消息')
          : null
        return createElement('section', { key: 'squad-col-members', className: 'kt-r-card kt-r-squad-col', 'aria-label': '成员' },
          createElement('div', { className: 'kt-r-card-head' },
            createElement('div', { className: 'kt-r-card-title' }, '成员'),
            createElement('span', { className: 'kt-r-squad-count' }, String(vm.summary.members))),
          notice,
          readOnlyHint,
          rows.length > 0
            ? createElement('div', { className: 'kt-r-squad-list' }, rows)
            : createElement('div', { className: 'kt-r-squad-none' }, '暂无成员'))
      }


      /**
       * projection.squad → 三栏只读 view-model。
       * @param {any} snapshot
       * @param {{ now?: number, sessionTitle?: string, readOnly?: boolean }} [options]
       *   readOnly：true 只读（禁发直连）/ false 可操作（可发直连）/ 省略 旧宿主兼容态（徽标只读、行为不变）。
       */
      function buildSquadBoardViewModel(snapshot, options) {
        if (squadIsEmptySnapshot(snapshot)) return squadEmptyViewModel()
        var opts = options || {}
        var access = opts.readOnly === true || opts.readOnly === false ? opts.readOnly : null
        var readOnlyMode = access === true
        var operableMode = access === false
        var now = typeof opts.now === 'number' && isFinite(opts.now) ? opts.now : Date.now()
        var rawMembers = squadArray(snapshot.members).filter(function (member) { return member && typeof member === 'object' })
        var rawTasks = squadArray(snapshot.board.tasks).filter(function (task) { return task && typeof task === 'object' && typeof task.id === 'string' })
        var rawLedger = squadArray(snapshot.ledger).filter(function (entry) { return entry && typeof entry === 'object' })
        var memberNames = {}
        rawMembers.forEach(function (member) {
          if (typeof member.id === 'string' && member.id !== '') memberNames[member.id] = member.name || squadShortId(member.id)
        })
        var members = rawMembers.map(function (member) {
          var id = String(member.id || '')
          var name = squadText(member.name || squadShortId(id), 48) || '成员'
          var role = member.role === 'lead' ? 'lead' : 'member'
          var status = member.status || 'idle'
          var taskId = typeof member.taskId === 'string' && member.taskId !== '' ? member.taskId : ''
          var taskSubject = typeof member.taskSubject === 'string' ? member.taskSubject : ''
          var hasTask = taskId !== ''
          var monitorStatus = member.monitorStatus === 'paused' || member.monitorStatus === 'stalled' ? member.monitorStatus : ''
          return {
            id: id,
            name: name,
            role: role,
            roleLabel: role === 'lead' ? '队长' : '成员',
            presetLabel: squadText(member.preset || '未记录预设', 40),
            modelLabel: squadText(member.model || '未记录模型', 64),
            status: status,
            statusLabel: squadMemberStatusLabel(status),
            statusTone: squadToneOf(status),
            taskId: taskId,
            taskLabel: hasTask ? taskId + (taskSubject ? ' · ' + squadText(taskSubject, 64) : '') : '未认领任务',
            activityLabel: formatSquadRelativeTime(member.recentAt, now),
            monitorStatus: monitorStatus,
            monitorBadge: squadMonitorBadgeOf(monitorStatus),
            canMessage: role !== 'lead' && id !== '' && access !== true,
            messageAriaLabel: '给成员 ' + name + ' 发消息',
          }
        })

        function blockerLabelOf(task) {
          var incomplete = squadArray(task.blockers).filter(function (blocker) { return blocker && blocker.status !== 'completed' })
          if (incomplete.length === 0) return ''
          return incomplete.map(function (blocker) {
            var statusLabel = blocker.status ? squadTaskStatusLabel(blocker.status) : '无记录'
            var subject = blocker.subject ? ' · ' + squadText(blocker.subject, 48) : ''
            return String(blocker.id) + subject + '（' + statusLabel + '）'
          }).join('、')
        }

        var tasks = rawTasks.map(function (task) {
          var status = task.status === 'in_progress' || task.status === 'completed' ? task.status : 'pending'
          var ownerId = typeof task.ownerId === 'string' && task.ownerId !== '' ? task.ownerId : ''
          var ownerLabel = task.ownerName ? squadText(task.ownerName, 48) : (ownerId ? (memberNames[ownerId] || squadShortId(ownerId)) : '未认领')
          var blockers = squadArray(task.blockers).map(function (blocker) {
            return {
              id: String(blocker.id || ''),
              subject: squadText(blocker.subject || '', 80),
              status: blocker.status || null,
              statusLabel: blocker.status ? squadTaskStatusLabel(blocker.status) : '无记录',
              done: blocker.status === 'completed',
            }
          })
          var incomplete = blockers.filter(function (blocker) { return !blocker.done })
          var blocked = status !== 'completed' && incomplete.length > 0
          var ready = status === 'pending' && !blocked
          var blockerText = blockers.length > 0 ? blockerLabelOf(task) : ''
          var locationLabel
          if (status === 'completed') locationLabel = '已完成，无阻塞'
          else if (status === 'in_progress') locationLabel = '执行中：' + ownerLabel + (blocked ? '；仍等待 ' + blockerText : '')
          else if (blocked) locationLabel = '卡在等待 ' + blockerText
          else locationLabel = '可认领（无阻塞）'
          var warnings = squadArray(task.writeScopeWarnings).map(function (warning) { return squadText(warning, 120) }).filter(Boolean)
          return {
            id: String(task.id),
            subject: squadText(task.subject || task.id, 120),
            description: squadText(task.description || '', 200),
            status: status,
            statusLabel: squadTaskStatusLabel(status),
            statusTone: status === 'pending' && blocked ? 'warn' : squadToneOf(status),
            ownerId: ownerId,
            ownerLabel: ownerLabel,
            ready: ready,
            blocked: blocked,
            blockedBy: squadArray(task.blockedBy).map(String),
            blockers: blockers,
            locationLabel: locationLabel,
            warnings: warnings,
            warningLabel: warnings.length > 0 ? '写范围提醒：' + warnings.join('；') : '',
            writeScopes: squadArray(task.writeScopes).map(String),
          }
        })

        var ledger = rawLedger.map(function (entry, index) {
          var exitCode = typeof entry.exitCode === 'number' && isFinite(entry.exitCode) ? entry.exitCode : 1
          var passed = exitCode === 0 && entry.passed !== false
          var parsedTime = typeof entry.ts === 'string' && entry.ts !== '' ? Date.parse(entry.ts) : NaN
          var timeLabel = isFinite(parsedTime) && parsedTime > 0 ? formatSquadRelativeTime(parsedTime, now) : (entry.ts ? squadText(entry.ts, 32) : '时间未记录')
          var fingerprint = typeof entry.fingerprint === 'string' ? entry.fingerprint : ''
          return {
            id: String(entry.id || ('ledger-' + (index + 1))),
            passed: passed,
            verdictLabel: passed ? '通过' : '失败',
            verdictTone: passed ? 'good' : 'danger',
            exitLabel: 'exit ' + exitCode,
            command: squadText(entry.command || '(未记录命令)', 140),
            taskId: typeof entry.task === 'string' ? entry.task : '',
            taskLabel: entry.task ? squadText(entry.task, 40) : '未关联任务',
            actorLabel: entry.actor ? squadText(entry.actor, 48) : '未记录执行者',
            timeLabel: timeLabel,
            cwdLabel: squadText(entry.cwd || '未记录工作目录', 96),
            fingerprintShort: fingerprint ? fingerprint.slice(0, 12) : '无指纹',
            fingerprintFull: fingerprint,
            scopeLabel: squadArray(entry.scope).length > 0 ? squadArray(entry.scope).map(String).join(', ') : '全工作区',
          }
        })

        var greenCount = ledger.filter(function (entry) { return entry.passed }).length
        var redCount = ledger.length - greenCount
        var board = snapshot.board || {}
        var updatedAt = typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : 0
        return {
          hasSquad: true,
          readOnly: readOnlyMode,
          operable: operableMode,
          emptyTitle: '',
          emptyDesc: '',
          header: {
            sessionId: String(snapshot.rootSessionId || ''),
            title: squadText(opts.sessionTitle || snapshot.rootTitle || squadShortId(snapshot.rootSessionId || ''), 60) || '小队',
            updatedLabel: updatedAt > 0 ? '更新于 ' + formatSquadRelativeTime(updatedAt, now) : '',
            readOnlyLabel: operableMode ? '可操作' : '只读',
          },
          summary: { members: members.length, tasks: tasks.length, ledger: ledger.length, green: greenCount, red: redCount },
          board: {
            total: typeof board.total === 'number' ? board.total : tasks.length,
            pending: typeof board.pending === 'number' ? board.pending : 0,
            inProgress: typeof board.inProgress === 'number' ? board.inProgress : 0,
            completed: typeof board.completed === 'number' ? board.completed : 0,
            ready: typeof board.ready === 'number' ? board.ready : 0,
            blocked: typeof board.blocked === 'number' ? board.blocked : 0,
          },
          columns: {
            members: members,
            tasks: tasks,
            ledger: ledger,
          },
        }
      }
