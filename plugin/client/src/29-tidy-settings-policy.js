        // ============================================================================
        // client/src/29-tidy-settings-policy.js — TidySettingsSection（三）：策略保存、预设/工作区编辑、整理执行与撤销
        // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
        // ============================================================================
        function updatePolicyRaw(key, value) {
          setPolicyRaw(function (cur) { var next = Object.assign({}, cur || {}); next[key] = value; return next })
          setPolicyErrors(function (cur) { if (!cur || !cur[key]) return cur || {}; var next = Object.assign({}, cur); delete next[key]; return next })
        }

        function saveGlobalPolicy(overridePolicy, opts) {
          var o = opts || {}
          var target = overridePolicy
          if (!target) {
            var res = validateTidyPolicyDraft(policyRaw || {})
            if (!res.ok) {
              setPolicyErrors(res.errors)
              setAdvancedOpen(true)
              setError('策略参数有误，请检查标红的输入框（当前输入已保留）')
              setTimeout(function () {
                if (!rootRef.current || typeof rootRef.current.querySelector !== 'function') return
                var firstKey = Object.keys(res.errors)[0]
                var el = rootRef.current.querySelector('[data-kt-rewind-tidy-field="' + firstKey + '"]')
                if (el && typeof el.focus === 'function') el.focus()
              }, 30)
              return Promise.resolve(false)
            }
            setPolicyErrors({})
            target = res.policy
            if (data && data.state && data.state.global && isSamePolicy(target, data.state.global)) {
              notify('当前策略已是最新，无需重复保存', { kind: 'ok' })
              return Promise.resolve(true)
            }
          }
          setError(null)
          setMessage(null)
          return runWithPending(o.pendingKey || 'global-save', function () {
            return callTidy('tidySavePolicy', [JSON.stringify({ global: target })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setError(out.error); notify(out.error, { kind: 'error' }); return false }
              return refresh().then(function () {
                if (!target || !overridePolicy) {
                  // refresh 已把服务端策略写回 policyRaw
                } else {
                  setPolicyRaw(policyToRaw(target))
                }
                setMessage(null)
                if (o.toastText) {
                  notify(o.toastText, o.undoPolicy ? {
                    kind: 'ok',
                    actionLabel: '撤销',
                    holdMs: 8000,
                    onAction: function () {
                      return callTidy('tidySavePolicy', [JSON.stringify({ global: o.undoPolicy })]).then(function (r2) {
                        var out2 = parseTidyInner(r2)
                        if (!out2.ok) { notify(out2.error, { kind: 'error' }); return }
                        return refresh().then(function () { notify('已恢复之前的整理策略', { kind: 'ok' }) })
                      }, function (caught) { notify(formatRemoteError(caught), { kind: 'error' }) })
                    },
                  } : { kind: 'ok' })
                } else {
                  notify('整理策略已保存并生效', { kind: 'ok' })
                }
                return true
              })
            }, function (caught) { setError(formatRemoteError(caught)); notify(formatRemoteError(caught), { kind: 'error' }); return false })
          })
        }

        function applyPreset(preset) {
          if (!data || !data.state || !data.state.global) return
          var previous = Object.assign({}, data.state.global)
          if (matchTidyPreset(data.state.global) === preset.id && policyRaw && isSamePolicy(validateTidyPolicyDraft(policyRaw).policy, preset.policy)) {
            notify('当前已是「' + preset.label + '」策略', { kind: 'ok' })
            return
          }
          void saveGlobalPolicy(Object.assign({}, preset.policy), {
            pendingKey: 'preset-' + preset.id,
            toastText: '已应用「' + preset.label + '」策略',
            undoPolicy: previous,
          })
        }

        function openWorkspaceEditor(workspace) {
          if (!data || !data.state) return
          var effective = effectivePolicyFor(data.state, workspace.id)
          setWsErrors({})
          setWsSaveErr(null)
          setError(null)
          setWsEdit({
            workspaceId: workspace.id,
            title: workspace.title || workspace.path || shortIdText(workspace.id),
            raw: policyToRaw(effective),
            wasOverridden: !!(data.state.workspaces && data.state.workspaces[workspace.id]),
          })
        }

        function saveWorkspacePolicy(workspaceId, policyObj) {
          if (!data || !data.state) return Promise.resolve(false)
          var toSave = policyObj
          if (policyObj !== null) {
            var globalPolicy = data.state.global || {}
            var diff = {}
            TIDY_POLICY_KEYS.forEach(function (k) {
              if (policyObj[k] !== globalPolicy[k]) diff[k] = policyObj[k]
            })
            toSave = Object.keys(diff).length > 0 ? diff : null
          }
          return runWithPending('ws-save', function () {
            var payload = { workspaces: {} }
            payload.workspaces[workspaceId] = toSave
            return callTidy('tidySavePolicy', [JSON.stringify(payload)]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { notify(out.error, { kind: 'error' }); setWsSaveErr(out.error); return false }
              setWsEdit(null)
              setWsSaveErr(null)
              return refresh().then(function () {
                notify(toSave === null ? '已恢复跟随全局规则' : '工作区独立规则已保存', { kind: 'ok' })
                return true
              })
            }, function (caught) { notify(formatRemoteError(caught), { kind: 'error' }); return false })
          })
        }

        function wsTitle(workspaceId) {
          if (!data || !Array.isArray(data.workspaces)) return shortIdText(workspaceId)
          for (var i = 0; i < data.workspaces.length; i++) {
            if (data.workspaces[i].id === workspaceId) return data.workspaces[i].title || data.workspaces[i].path || shortIdText(workspaceId)
          }
          return shortIdText(workspaceId)
        }

        function runTidyOp(body, pendingKey) {
          return runWithPending(pendingKey || ('op-' + body.op), function () {
            return callTidy('tidyCall', [JSON.stringify(body)]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) {
                if (pendingKey === 'confirm') setConfirmErr(out.error)
                setError(out.error)
                notify(out.error, { kind: 'error' })
                return null
              }
              return refresh().then(function () { return out.data || {} }, function () { return out.data || {} })
            }, function (caught) {
              var msg = formatRemoteError(caught)
              if (pendingKey === 'confirm') setConfirmErr(msg)
              setError(msg)
              notify(msg, { kind: 'error' })
              return null
            })
          })
        }

        function undoBatch(kind, items) {
          var ids = (items || []).map(function (x) { return kind === 'restore' ? x.trashId : x.sessionId }).filter(Boolean)
          if (ids.length === 0) return Promise.resolve()
          var errors = []
          var chain = Promise.resolve(0)
          ids.forEach(function (id) {
            chain = chain.then(function (acc) {
              var body = kind === 'restore' ? { op: 'restore', trashId: id } : { op: 'unarchive', sessionId: id }
              return callTidy('tidyCall', [JSON.stringify(body)]).then(function (raw) {
                var out = parseTidyInner(raw)
                if (out.ok) return acc + 1
                if (out.error) errors.push(out.error)
                return acc
              }, function (caught) {
                errors.push(formatRemoteError(caught))
                return acc
              })
            })
          })
          return chain.then(function (okCount) {
            var summary = summarizeBatchOutcome(kind, ids.length, okCount, errors)
            return refresh().then(function () {
              if (summary) notify(summary.message, { kind: summary.ok ? 'ok' : 'error' })
            })
          })
        }

        function forgetContextGuardClosedForTrashIds(trashIds, purgedEntries) {
          var ids = []
          if (Array.isArray(purgedEntries)) {
            purgedEntries.forEach(function (p) { if (p && p.sessionId) ids.push(p.sessionId) })
          }
          if (ids.length === 0) {
            var trash = data && Array.isArray(data.trash) ? data.trash : []
            ;(trashIds || []).forEach(function (tid) {
              for (var i = 0; i < trash.length; i++) {
                if (trash[i] && trash[i].id === tid && trash[i].sessionId) { ids.push(trash[i].sessionId); break }
              }
            })
          }
          ids.forEach(function (sid) { removeContextGuardClosed(sid) })
        }

        function executeConfirmedAction() {
          if (!confirmState) return
          var c = confirmState
          setConfirmErr(null)
          if (c.kind === 'archive') {
            void runTidyOp({ op: 'batchArchive', sessionIds: c.ids }, 'confirm').then(function (result) {
              if (!result) return
              setConfirm(null)
              var archivedList = Array.isArray(result.archived) ? result.archived : []
              var skipped = Array.isArray(result.skipped) ? result.skipped.length : 0
              var ok = isFiniteNumber(result.count) ? result.count : archivedList.length
              notify('已归档 ' + ok + ' 个对话' + (skipped ? '（跳过 ' + skipped + ' 个）' : ''), {
                kind: 'ok',
                actionLabel: archivedList.length > 0 ? '撤销' : undefined,
                onAction: archivedList.length > 0 ? function () { return undoBatch('unarchive', archivedList) } : undefined,
              })
            })
            return
          }
          if (c.kind === 'trash') {
            void runTidyOp({ op: 'batchTrash', sessionIds: c.ids }, 'confirm').then(function (result) {
              if (!result) return
              setConfirm(null)
              var trashedList = Array.isArray(result.trashed) ? result.trashed : []
              var skipped = Array.isArray(result.skipped) ? result.skipped.length : 0
              var ok = isFiniteNumber(result.count) ? result.count : trashedList.length
              notify('已移入回收站 ' + ok + ' 个对话' + (skipped ? '（跳过 ' + skipped + ' 个）' : ''), {
                kind: 'ok',
                actionLabel: trashedList.length > 0 ? '撤销' : undefined,
                onAction: trashedList.length > 0 ? function () { return undoBatch('restore', trashedList) } : undefined,
              })
            })
            return
          }
          if (c.kind === 'purgeExpired') {
            void runTidyOp({ op: 'purgeExpired' }, 'confirm').then(function (result) {
              if (!result) return
              setConfirm(null)
              var n = Array.isArray(result.purged) ? result.purged.length : 0
              forgetContextGuardClosedForTrashIds(c.ids || [], result.purged)
              if (n > 0) notify('已永久清理 ' + n + ' 个到期条目', { kind: 'ok' })
              else notify('未清理任何到期条目，请刷新后重试', { kind: 'error' })
            })
            return
          }
          if (c.kind === 'purgeAll') {
            var chain = Promise.resolve()
            var purged = 0
            var errors = []
            var purgedEntries = []
            c.ids.forEach(function (trashId) {
              chain = chain.then(function () {
                return callTidy('tidyCall', [JSON.stringify({ op: 'purge', trashId: trashId })]).then(function (raw) {
                  var out = parseTidyInner(raw)
                  if (out.ok) {
                    purged += 1
                    if (out.data && Array.isArray(out.data.purged)) purgedEntries = purgedEntries.concat(out.data.purged)
                  } else if (out.error) {
                    errors.push(out.error)
                  }
                }, function (caught) {
                  errors.push(formatRemoteError(caught))
                })
              })
            })
            void runWithPending('confirm', function () {
              return chain.then(function () { return refresh() }).then(function () {
                setConfirm(null)
                forgetContextGuardClosedForTrashIds(c.ids, purgedEntries)
                var summary = summarizeBatchOutcome('purge', c.ids.length, purged, errors)
                if (summary) notify(summary.message, { kind: summary.ok ? 'ok' : 'error' })
              })
            })
            return
          }
          if (c.kind === 'purgeOne') {
            void runTidyOp({ op: 'purge', trashId: c.trashId }, 'confirm').then(function (result) {
              if (!result) return
              setConfirm(null)
              var purgedEntries = Array.isArray(result.purged) ? result.purged : []
              forgetContextGuardClosedForTrashIds([c.trashId], purgedEntries)
              if (purgedEntries.length > 0) notify('已永久删除该条目', { kind: 'ok' })
              else notify('未能删除该条目，请刷新后重试', { kind: 'error' })
            })
          }
        }
