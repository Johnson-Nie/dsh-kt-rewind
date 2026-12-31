        // ============================================================================
        // client/src/33-tidy-settings-modals.js — TidySettingsSection（七）：弹窗渲染与组件主返回
        // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
        // ============================================================================
        // ---------------- 弹窗渲染 ----------------
        function renderConfirmModal() {
          if (confirmState !== null) lastConfirmRef.current = confirmState
          var c = confirmState || lastConfirmRef.current
          if (!c) return null
          var modalOpen = confirmState !== null
          var confirmBusy = isPending('confirm') || isPending('preserve-doc')
          if (c.kind === 'archive') {
            return createElement(KtModal, {
              open: modalOpen, kind: 'archive', title: '归档这 ' + c.count + ' 个对话？', subtitle: '共 ' + formatBytesText(c.bytes) + ' · 调用 DSH 官方归档',
              icon: 'archive', tone: 'accent', busy: confirmBusy, onClose: function () { setConfirm(null) },
              footer: createElement('div', { style: { display: 'contents' } },
                createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: confirmBusy, onClick: function () { setConfirm(null) } }, '取消'),
                createElement(KtBtn, { variant: 'primary', minWidth: 96, loading: confirmBusy, 'data-kt-rewind-tidy-confirm-yes': 'archive', onClick: executeConfirmedAction }, confirmBusy ? '归档中…' : '确认归档')),
            },
              createElement('ul', { className: 'kt-r-bullet-list' },
                ['归档后侧栏默认隐藏，日志与文件原样保留，不删除任何数据。', '执行后底部会弹出「撤销」按钮；平时也可随时取消归档找回。'].map(function (t, i) {
                  return createElement('li', { key: i, className: 'kt-r-bullet' }, createElement('span', { className: 'kt-r-bullet-ico' }, ktIcon('checkCircle', 14)), createElement('span', null, t))
                })),
              candidateListView(data && data.plan ? data.plan.archive : []),
              confirmErr ? createElement(KtNotice, { kind: 'error', text: confirmErr }) : null)
          }
          if (c.kind === 'trash') {
            var retention = data && data.state && data.state.global ? data.state.global.trashRetentionDays : 7
            return createElement(KtModal, {
              open: modalOpen, kind: 'trash', title: '移入回收站这 ' + c.count + ' 个对话？', subtitle: '已归档且超过删除阈值的对话 · 共 ' + formatBytesText(c.bytes),
              icon: 'trash', tone: 'warn', busy: confirmBusy, onClose: function () { setConfirm(null) },
              footer: createElement('div', { style: { display: 'contents' } },
                createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: confirmBusy, onClick: function () { setConfirm(null) } }, '取消'),
                createElement(KtBtn, { variant: 'primary', minWidth: 110, loading: confirmBusy, 'data-kt-rewind-tidy-confirm-yes': 'trash', onClick: executeConfirmedAction }, confirmBusy ? '处理中…' : '移入回收站')),
            },
              createElement('ul', { className: 'kt-r-bullet-list' },
                ['会话文件从会话列表移出，转入插件回收站目录，不占侧栏视线。', '默认保留 ' + retention + ' 天，期间可一键恢复原路径；若开启「自动移入回收站并清理到期项」，到期会被物理删除。', '确认后底部会出现「撤销」按钮，可立即整批恢复。'].map(function (t, i) {
                  return createElement('li', { key: i, className: 'kt-r-bullet' }, createElement('span', { className: 'kt-r-bullet-ico', style: { color: 'var(--kt-r-warn)' } }, ktIcon('info', 14)), createElement('span', null, t))
                })),
              candidateListView(data && data.plan ? data.plan.delete : []),
              confirmErr ? createElement(KtNotice, { kind: 'error', text: confirmErr }) : null)
          }
          if (c.kind === 'clearPreserve') {
            return createElement(KtModal, {
              open: modalOpen, kind: 'clearPreserve', title: '清空并停用自定义保留要求？', subtitle: '只移除你自己的附加规则，不影响内置交接指南',
              icon: 'trash', tone: 'warn', busy: confirmBusy, onClose: function () { setConfirm(null) },
              footer: createElement('div', { style: { display: 'contents' } },
                createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: confirmBusy, onClick: function () { setConfirm(null) } }, '取消'),
                createElement(KtBtn, { variant: 'primary', minWidth: 96, loading: isPending('preserve-doc'), onClick: function () { void savePreserveDoc('') } }, '清空停用')),
            },
              createElement('p', { style: { margin: 0, fontSize: '12.5px', lineHeight: '20px', color: 'var(--kt-r-text)' } }, '将删除 ' + (compactCfg ? compactCfg.preservePath : '保留要求文档') + '，之后压缩只使用内置交接指南。此操作不可撤销（可先复制内容备份）。'))
          }
          // purgeExpired / purgeAll / purgeOne：不可恢复的物理删除
          var purgeTitle = c.kind === 'purgeOne' ? '永久删除这个对话？' : (c.kind === 'purgeExpired' ? '永久清理 ' + c.count + ' 个已到期条目？' : '清空回收站全部 ' + c.count + ' 个条目？')
          return createElement(KtModal, {
            open: modalOpen, kind: c.kind, title: purgeTitle, subtitle: c.title ? c.title : undefined,
            icon: 'alert', tone: 'danger', busy: confirmBusy, onClose: function () { setConfirm(null) },
            footer: createElement('div', { style: { display: 'contents' } },
              createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: confirmBusy, onClick: function () { setConfirm(null) } }, '取消'),
              createElement(KtBtn, { variant: 'dangerSolid', minWidth: 100, loading: confirmBusy, 'data-kt-rewind-tidy-confirm-yes': c.kind, onClick: executeConfirmedAction }, confirmBusy ? '删除中…' : '永久删除')),
          },
            createElement('div', { className: 'kt-r-effect-bar', 'data-tone': 'warn', style: { background: 'var(--kt-r-danger-bg)', borderColor: 'var(--kt-r-danger-border)' } },
              createElement('span', { className: 'kt-r-effect-icon', style: { color: 'var(--kt-r-danger)' } }, ktIcon('alert', 15)),
              createElement('span', { style: { color: 'var(--kt-r-danger)' } }, '将物理删除会话文件与日志（共 ' + formatBytesText(c.bytes || 0) + '），不经过系统废纸篓，删除后无法恢复。')),
            confirmErr ? createElement(KtNotice, { kind: 'error', text: confirmErr }) : null)
        }

        function renderWsModal() {
          if (wsEdit !== null) lastWsRef.current = wsEdit
          var shownWs = wsEdit || lastWsRef.current
          if (!shownWs || !data || !data.state) return null
          var modalOpen = wsEdit !== null
          var globalPolicy = data.state.global || {}
          var validation = validateTidyPolicyDraft(shownWs.raw)
          var diffs = validation.ok ? diffPolicyFields(validation.policy, globalPolicy) : []
          var busySave = isPending('ws-save')
          function updateWsRaw(key, value) {
            setWsEdit(function (cur) {
              if (!cur) return cur
              var raw = Object.assign({}, cur.raw)
              raw[key] = value
              return { workspaceId: cur.workspaceId, title: cur.title, raw: raw, wasOverridden: cur.wasOverridden }
            })
            setWsErrors(function (cur) { var next = Object.assign({}, cur || {}); delete next[key]; return next })
          }
          var wsPresetId = matchTidyPreset(validation.ok ? validation.policy : {})
          return createElement(KtModal, {
            open: modalOpen, kind: 'wsEdit', title: '「' + shownWs.title + '」的整理规则',
            subtitle: '只保存与全局不同的项；与全局一致的项会继续自动跟随全局',
            icon: 'folder', tone: 'cyan', busy: busySave, onClose: function () { setWsEdit(null) },
            footer: createElement('div', { style: { display: 'contents' } },
              shownWs.wasOverridden
                ? createElement('div', { className: 'kt-r-modal-foot-left' },
                    createElement(KtBtn, { variant: 'ghost', disabled: busySave, onClick: function () { void saveWorkspacePolicy(shownWs.workspaceId, null) } }, '移除独立规则'))
                : null,
              createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: busySave, onClick: function () { setWsEdit(null) } }, '取消'),
              createElement(KtBtn, {
                variant: 'primary', minWidth: 92, loading: busySave,
                onClick: function () {
                  if (!wsEdit) return
                  var res = validateTidyPolicyDraft(shownWs.raw)
                  if (!res.ok) { setWsErrors(res.errors); return }
                  setWsErrors({})
                  void saveWorkspacePolicy(shownWs.workspaceId, res.policy)
                },
              }, busySave ? '保存中…' : '保存规则')),
          },
            createElement('div', { className: 'kt-r-chip-row', role: 'group', 'aria-label': '套用预设到此工作区' },
              TIDY_PRESETS.map(function (preset) {
                return createElement('button', {
                  key: preset.id, type: 'button', className: 'kt-r-chip', 'aria-pressed': wsPresetId === preset.id ? 'true' : 'false',
                  onClick: function () { setWsEdit(function (cur) { return cur ? Object.assign({}, cur, { raw: policyToRaw(preset.policy) }) : cur }); setWsErrors({}) },
                }, preset.label)
              })),
            createElement('div', { className: 'kt-r-switch-list' },
              createElement(KtSwitchRow, {
                label: '自动归档（当前工作区）', description: '闲置满 ' + (shownWs.raw.archiveAfterDays || '?') + ' 天的未归档对话自动归档',
                checked: shownWs.raw.autoArchive === true, onChange: function (next) { updateWsRaw('autoArchive', next) },
              }),
              createElement(KtSwitchRow, {
                label: '自动移入回收站与清理', description: shownWs.raw.autoDelete ? '开启后到期回收站条目也会自动物理删除！' : '移入回收站与清空保持手动',
                tone: shownWs.raw.autoDelete ? 'warn' : undefined,
                checked: shownWs.raw.autoDelete === true, onChange: function (next) { updateWsRaw('autoDelete', next) },
              })),
            createElement(KtPolicyGrid, { values: shownWs.raw, errors: wsErrors, namePrefix: 'kt-ws', disabled: busySave, onChange: updateWsRaw }),
            createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } },
              diffs.length === 0 ? '当前设置与全局策略完全一致，保存后不产生独立覆盖。' : '将覆盖全局的 ' + diffs.length + ' 项：' + diffs.map(function (d) { return d.text }).join(' · ')),
            wsSaveErr ? createElement(KtNotice, { kind: 'error', text: wsSaveErr, onDismiss: function () { setWsSaveErr(null) } }) : null)
        }

        var trashCount = data && Array.isArray(data.trash) ? data.trash.length : 0
        var tidyPendingCount = data && data.plan ? ((Array.isArray(data.plan.archive) ? data.plan.archive.length : 0) + (Array.isArray(data.plan.delete) ? data.plan.delete.length : 0)) : 0
        var contextPendingCount = contextGuardPendingCount(contextGuardData)

        function renderContextTab() {
          return createElement(ContextGuardSettingsPanel, {
            data: contextGuardData,
            onData: setContextGuardData,
            notify: notify,
          })
        }

        function onTabsKeyDown(event) {
          if (!event) return
          var next = null
          if (event.key === 'ArrowRight') next = (selectedIndex + 1) % tabs.length
          else if (event.key === 'ArrowLeft') next = (selectedIndex - 1 + tabs.length) % tabs.length
          else if (event.key === 'Home') next = 0
          else if (event.key === 'End') next = tabs.length - 1
          if (next !== null) {
            event.preventDefault()
            event.stopPropagation()
            var nextId = tabs[next].id
            viaKeyboardRef.current = true
            setTab(nextId)
            if (rootRef.current) {
              var btn = rootRef.current.querySelector('#kt-r-tab-' + nextId)
              if (btn && typeof btn.focus === 'function') btn.focus()
            }
          }
        }

        var autoStatus = (function () {
          if (!data || !data.state || !data.state.global) return { text: '加载中…', dot: 'kt-r-dot-accent' }
          var g = data.state.global
          if (g.autoDelete) return { text: '全自动托管中', dot: 'kt-r-dot-warn' }
          if (g.autoArchive) return { text: '自动归档已开启', dot: 'kt-r-dot-good' }
          return { text: '纯手动模式', dot: 'kt-r-dot-accent' }
        })()

        var rootChildren = [
          createElement('div', { key: 'topbar', className: 'kt-r-topbar' },
            createElement('div', { className: 'kt-r-brand' },
              createElement('span', { className: 'kt-r-brand-mark', 'aria-hidden': 'true' }, ktIcon('compress', 16)),
              createElement('h2', { className: 'kt-r-title' }, '对话整理')),
            createElement('span', { className: 'kt-r-status-pill', title: '当前自动整理状态' },
              createElement('span', { className: 'kt-r-dot ' + autoStatus.dot, 'aria-hidden': 'true' }), autoStatus.text)),
          createElement('div', {
            key: 'tabs', ref: tabsBarRef, className: 'kt-r-tabs', role: 'tablist', 'aria-label': '对话整理分区', onKeyDown: onTabsKeyDown,
            style: tidyTabBarStyle(tabs.length),
            'data-kt-tabs-count': String(tabs.length),
          },
            createElement('span', { ref: tabsIndRef, className: 'kt-r-tabs-ind', 'aria-hidden': 'true' }),
            tabs.map(function (t) {
              var selected = tab === t.id
              var badgeNode = null
              if (t.id === 'tidy' && tidyPendingCount > 0) badgeNode = createElement(KtCountPop, { value: tidyPendingCount, className: 'kt-r-tab-count', title: tidyPendingCount + ' 个候选待整理' }, tidyPendingCount > 999 ? '999+' : tidyPendingCount)
              if (t.id === 'trash' && trashCount > 0) badgeNode = createElement(KtCountPop, { value: trashCount, className: 'kt-r-tab-count kt-r-tab-count-neutral', title: '回收站有 ' + trashCount + ' 个条目' }, trashCount > 999 ? '999+' : trashCount)
              if (t.id === 'context' && contextPendingCount > 0) badgeNode = createElement(KtCountPop, { value: contextPendingCount, className: 'kt-r-tab-count', title: contextPendingCount + ' 项上下文守护配置待确认' }, contextPendingCount > 999 ? '999+' : contextPendingCount)
              return createElement('button', {
                key: t.id,
                id: 'kt-r-tab-' + t.id,
                type: 'button',
                role: 'tab',
                className: 'kt-r-tab',
                'aria-selected': selected ? 'true' : 'false',
                'aria-controls': 'kt-r-panel-' + t.id,
                tabIndex: selected ? 0 : -1,
                'data-kt-r-tab': t.id,
                onClick: function () { setTab(t.id) },
              }, ktIcon(t.icon, 14), createElement('span', null, t.label), badgeNode)
            })),
          loadError && !data ? createElement('div', { key: 'load-err', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            createElement(KtNotice, { kind: 'error', text: '读取整理数据失败：' + loadError }),
            createElement('div', null, createElement(KtBtn, { size: 'sm', variant: 'outline', onClick: function () { void refresh(); void refreshCompact() } }, '重试'))) : null,
          error ? createElement(KtNotice, { key: 'err', kind: 'error', text: error, onDismiss: function () { setError(null) } }) : null,
          message ? createElement(KtNotice, { key: 'msg', kind: 'info', text: message.text, onDismiss: function () { setMessage(null) } }) : null,
          createElement(KtTabStage, {
            key: 'tab-stage',
            activeKey: tab,
            order: tabs.map(function (t) { return t.id }),
            viaKeyboardRef: viaKeyboardRef,
            renderPanel: function (keyName) {
              if (keyName === 'tidy') return renderTidyTab()
              if (keyName === 'trash') return renderTrashTab()
              if (keyName === 'context') return renderContextTab()
              if (keyName === 'squad') return createElement(SquadBoardPanel)
              return renderCompactTab()
            },
          }),
          ktGithubLinksRow(createElement),
          createElement('div', { key: 'modals', style: { display: 'contents' } }, renderConfirmModal(), renderWsModal()),
          toast && uiPrimitives && typeof uiPrimitives.Toast === 'function'
            ? createElement(uiPrimitives.Toast, {
                key: 'toast-' + toast.id,
                text: toast.text,
                tone: toast.kind === 'ok' ? 'success' : undefined,
                icon: toast.kind === 'error' || toast.kind === 'warn' ? ktIcon('alert', 15) : undefined,
                holdMs: toast.holdMs,
                actions: toast.actionLabel ? [{
                  label: toast.actionLabel,
                  onClick: function () {
                    var fn = toast.onAction
                    setToast(null)
                    if (typeof fn === 'function') void fn()
                  },
                }] : undefined,
                onDone: function () {
                  var id = toast.id
                  setToast(function (cur) { return cur && cur.id === id ? null : cur })
                },
              })
            : null,
        ]

        return createElement(react.Fragment, null,
          createElement('div', { ref: rootRef, className: 'kt-rewind-tidy', 'data-kt-rewind-tidy': '' }, rootChildren),
          createElement(GlobalDialogsHost, { onClose: closeGlobalDialog, onOpenSession: function (id) { runtime.openSession(id) } }))
      }
