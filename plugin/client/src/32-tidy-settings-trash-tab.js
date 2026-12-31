        // ============================================================================
        // client/src/32-tidy-settings-trash-tab.js — TidySettingsSection（六）：Tab 3 回收站、保护与审计渲染
        // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
        // ============================================================================
        // ---------------- Tab 3：回收站、保护与审计 ----------------
        function renderTrashTab() {
          if (!data || !data.state) {
            return createElement('div', { className: 'kt-r-card' }, createElement('div', { className: 'kt-r-loading' }, ktSpin(), '正在加载回收站…'))
          }
          var trashItems = Array.isArray(data.trash) ? data.trash : []
          var now = isFiniteNumber(data.now) ? data.now : Date.now()
          var expiredItems = trashItems.filter(function (item) { return trashDaysLeft(item, data.state, now).expired })
          var trashBytes = trashItems.reduce(function (sum, item) { return sum + (isFiniteNumber(item.bytes) ? item.bytes : 0) }, 0)
          var protectedIds = Array.isArray(data.state.protectedSessionIds) ? data.state.protectedSessionIds : []
          var titles = data.titles || {}
          var shownTrash = trashExpand ? trashItems : trashItems.slice(0, 20)
          var shownProtected = protectedExpand ? protectedIds : protectedIds.slice(0, 10)
          var audit = Array.isArray(data.audit) ? data.audit : []
          var shownAudit = auditExpand ? audit : audit.slice(0, 6)

          var trashHeaderRight = createElement('div', { className: 'kt-r-card-right' },
            expiredItems.length ? createElement(KtBtn, {
              size: 'sm', variant: 'warnOutline', disabled: isPending('op-purgeExpired'),
              'data-kt-rewind-tidy-purge-expired': '',
              onClick: function () {
                setConfirmErr(null)
                setConfirm({ kind: 'purgeExpired', ids: expiredItems.map(function (i) { return i.id }), count: expiredItems.length, bytes: expiredItems.reduce(function (s, i) { return s + (i.bytes || 0) }, 0) })
              },
            }, '清理已到期') : null,
            trashItems.length ? createElement(KtBtn, {
              size: 'sm', variant: 'dangerGhost', disabled: isPending('confirm'),
              'data-kt-rewind-tidy-purge-all': '',
              onClick: function () {
                setConfirmErr(null)
                setConfirm({ kind: 'purgeAll', ids: trashItems.map(function (i) { return i.id }), count: trashItems.length, bytes: trashBytes })
              },
            }, '清空…') : null)

          var trashBody = trashItems.length === 0
            ? createElement('div', { className: 'kt-r-empty' },
                createElement('span', { className: 'kt-r-icon-tile kt-r-icon-tile-good' }, ktIcon('checkCircle', 15)),
                createElement('div', { className: 'kt-r-empty-title' }, '回收站是空的'),
                createElement('div', { className: 'kt-r-empty-desc' }, '移入回收站只是软删除，默认保留 ' + data.state.global.trashRetentionDays + ' 天，期间随时可以一键恢复原路径。'))
            : [
                createElement('div', { key: 'rows', className: 'kt-r-row-list' }, shownTrash.map(function (item) {
                  var left = trashDaysLeft(item, data.state, now)
                  var remainingText = left.expired ? '已到清理期' : ('约剩 ' + left.daysLeft + ' 天可恢复')
                  var opPending = isPending('restore-' + item.id)
                  return createElement('div', { key: item.id, className: 'kt-r-item-row' },
                    createElement('div', { className: 'kt-r-item-main' },
                      createElement('div', { className: 'kt-r-item-text' },
                        createElement('div', { className: 'kt-r-item-title', title: sessionDisplayTitle(item, titles) }, sessionDisplayTitle(item, titles)),
                        createElement('div', { className: 'kt-r-item-meta' }, formatBytesText(item.bytes) + ' · ' + formatRelativeTimeText(item.trashedAt, now) + '移入 · ' + remainingText))),
                    createElement('div', { className: 'kt-r-item-actions' },
                      left.expired ? createElement(KtBadge, { tone: 'danger' }, '已到期') : null,
                      createElement(KtBtn, {
                        size: 'sm', variant: 'outline', icon: 'undo', disabled: opPending,
                        'data-kt-rewind-tidy-restore': item.id,
                        onClick: function () {
                          setError(null)
                          void runWithPending('restore-' + item.id, function () {
                            return callTidy('tidyCall', [JSON.stringify({ op: 'restore', trashId: item.id })]).then(function (raw) {
                              var out = parseTidyInner(raw)
                              if (!out.ok) { notify(out.error, { kind: 'error' }); return }
                              return refresh().then(function () { notify('已恢复对话「' + truncateMiddleText(sessionDisplayTitle(item, titles), 38) + '」', { kind: 'ok' }) })
                            }, function (caught) { notify(formatRemoteError(caught), { kind: 'error' }) })
                          })
                        },
                      }, '恢复'),
                      createElement('button', {
                        type: 'button', className: 'kt-r-icon-btn', 'aria-label': '永久删除此对话', title: '永久删除（不可恢复）', disabled: isPending('confirm'),
                        'data-kt-rewind-tidy-purge-one': item.id, style: { color: 'var(--kt-r-danger)' },
                        onClick: function () { setConfirmErr(null); setConfirm({ kind: 'purgeOne', trashId: item.id, bytes: item.bytes || 0, title: sessionDisplayTitle(item, titles) }) },
                      }, ktIcon('trash', 14))))
                })),
                trashItems.length > 20
                  ? createElement(KtBtn, { key: 'more', variant: 'ghost', size: 'sm', className: 'kt-r-more-btn', onClick: function () { setTrashExpand(!trashExpand) } }, trashExpand ? '收起' : '展开其余 ' + (trashItems.length - 20) + ' 个条目')
                  : null,
              ]

          var protectedBody = protectedIds.length === 0
            ? createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)', lineHeight: '18px' } }, '还没有受保护的对话。在左侧会话上右键选「保护对话」，它就会进入这份白名单。')
            : [
                createElement('div', { key: 'rows', className: 'kt-r-row-list' }, shownProtected.map(function (sessionId) {
                  return createElement('div', { key: sessionId, className: 'kt-r-item-row' },
                    createElement('div', { className: 'kt-r-item-main' },
                      createElement('span', { className: 'kt-r-icon-tile kt-r-icon-tile-good', style: { width: '26px', height: '26px' } }, ktIcon('shield', 13)),
                      createElement('div', { className: 'kt-r-item-text' },
                        createElement('div', { className: 'kt-r-item-title', title: titles[sessionId] || sessionId }, titles[sessionId] || '受保护对话 · ' + shortIdText(sessionId)),
                        createElement('div', { className: 'kt-r-item-meta' }, sessionId))),
                    createElement('div', { className: 'kt-r-item-actions' },
                      createElement(KtBtn, {
                        size: 'sm', variant: 'ghost', disabled: isPending('unprotect-' + sessionId),
                        onClick: function () {
                          void runWithPending('unprotect-' + sessionId, function () {
                            return callTidy('tidyCall', [JSON.stringify({ op: 'unprotect', sessionId: sessionId })]).then(function (raw) {
                              var out = parseTidyInner(raw)
                              if (!out.ok) { notify(out.error, { kind: 'error' }); return }
                              return refresh().then(function () { notify('已取消保护（此后将按普通对话参与整理策略）', { kind: 'ok' }) })
                            }, function (caught) { notify(formatRemoteError(caught), { kind: 'error' }) })
                          })
                        },
                      }, '取消保护')))
                })),
                protectedIds.length > 10
                  ? createElement(KtBtn, { key: 'more', variant: 'ghost', size: 'sm', className: 'kt-r-more-btn', onClick: function () { setProtectedExpand(!protectedExpand) } }, protectedExpand ? '收起' : '展开其余 ' + (protectedIds.length - 10) + ' 个')
                  : null,
              ]

          var auditBody = audit.length === 0
            ? createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '暂无整理操作记录')
            : [
                createElement('div', { key: 'rows', className: 'kt-r-row-list' }, shownAudit.map(function (entry, index) {
                  var info = describeAuditEntry(entry, titles, Date.now())
                  var toneKey = info.tone === 'good' ? 'good' : info.tone === 'warn' ? 'warn' : info.tone === 'danger' ? 'danger' : info.tone === 'info' ? 'info' : info.tone === 'accent' ? 'accent' : 'neutral'
                  return createElement('div', { key: String(entry.at) + ':' + index, className: 'kt-r-item-row' },
                    createElement('div', { className: 'kt-r-item-main' },
                      createElement('span', { className: 'kt-r-audit-ico ' + tileToneClass(toneKey) }, ktIcon(info.icon, 14)),
                      createElement('div', { className: 'kt-r-item-text' },
                        createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                          createElement('span', { className: 'kt-r-item-title' }, info.title),
                          info.actorLabel ? createElement(KtBadge, { tone: entry.actor === 'auto' ? 'cyan' : 'neutral' }, info.actorLabel) : null),
                        info.preview ? createElement('div', { className: 'kt-r-item-meta', title: info.preview }, info.preview) : null)),
                    createElement('span', { className: 'kt-r-item-meta', style: { flex: 'none' }, title: info.fullTime }, info.timeText))
                })),
                audit.length > 6
                  ? createElement(KtBtn, { key: 'more', variant: 'ghost', size: 'sm', className: 'kt-r-more-btn', onClick: function () { setAuditExpand(!auditExpand) } }, auditExpand ? '收起记录' : '查看最近 ' + Math.min(audit.length, 30) + ' 条记录')
                  : null,
              ]

          return createElement('div', { className: 'kt-r-panel', role: 'tabpanel', id: 'kt-r-panel-trash', 'aria-labelledby': 'kt-r-tab-trash', 'data-kt-r-tabpanel': 'trash' },
            createElement(KtCard, {
              title: '回收站', icon: 'trash', iconTone: expiredItems.length > 0 ? 'warn' : 'neutral',
              subtitle: trashItems.length ? trashItems.length + ' 个对话 · 共 ' + formatBytesText(trashBytes) + (expiredItems.length ? ' · ' + expiredItems.length + ' 个已到期' : '') : '被移入回收站的对话会先在这里保留',
              right: trashHeaderRight,
            }, trashBody),
            createElement(KtCard, {
              title: '受保护的对话', icon: 'shield', iconTone: 'good', subtitle: '受保护的对话永不自动归档或移入回收站',
              right: createElement(KtBadge, { tone: protectedIds.length ? 'good' : 'neutral' }, protectedIds.length + ' 个'),
            }, protectedBody),
            createElement(KtCard, {
              title: '最近操作', icon: 'clock', iconTone: 'neutral',
              right: createElement('button', {
                type: 'button', className: 'kt-r-icon-btn', 'aria-label': '刷新记录', title: '刷新记录', disabled: isPending('refresh'),
                onClick: function () { void runWithPending('refresh', function () { return refresh() }) },
              }, ktIcon('refresh', 14)),
            }, auditBody))
        }
