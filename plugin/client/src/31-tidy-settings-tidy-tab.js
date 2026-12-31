        // ============================================================================
        // client/src/31-tidy-settings-tidy-tab.js — TidySettingsSection（五）：Tab 2 会话整理渲染
        // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
        // ============================================================================
        // ---------------- Tab 2：会话整理 ----------------
        function renderTidyTab() {
          if (!data || !data.state || !policyRaw) {
            return createElement('div', { className: 'kt-r-card' }, createElement('div', { className: 'kt-r-loading' }, loadError ? '加载失败' : ktSpin(), loadError ? '点击下方重试' : '正在扫描对话…'))
          }
          var globalPolicy = data.state.global || {}
          var validation = validateTidyPolicyDraft(policyRaw)
          var effectivePreview = Object.assign({}, globalPolicy, validation.policy)
          var dirty = !validation.ok || !isSamePolicy(validation.policy, globalPolicy)
          var presetId = matchTidyPreset(globalPolicy)
          var archivePlan = data.plan && Array.isArray(data.plan.archive) ? data.plan.archive : []
          var deletePlan = data.plan && Array.isArray(data.plan.delete) ? data.plan.delete : []
          var trashItems = Array.isArray(data.trash) ? data.trash : []
          var stats = data.stats || {}
          var skipped = data.plan && data.plan.skipped ? data.plan.skipped : {}
          var skippedSummary = []
          if (skipped.live > 0) skippedSummary.push(skipped.live + ' 个使用中')
          if (skipped.pinned > 0) skippedSummary.push(skipped.pinned + ' 个置顶')
          if (skipped.protected > 0) skippedSummary.push(skipped.protected + ' 个受保护')

          // 生命周期流水线节点
          function pipeNode(name, icon, countText, modeTag, modeTone) {
            return createElement('div', { className: 'kt-r-pipe-node' },
              createElement('span', { style: { color: 'var(--kt-r-text-muted)', display: 'inline-flex' }, 'aria-hidden': 'true' }, ktIcon(icon, 14)),
              createElement('span', { className: 'kt-r-pipe-node-name' }, name),
              createElement('span', { className: 'kt-r-pipe-node-count' }, countText),
              modeTag ? createElement('span', { className: 'kt-r-pipe-mode kt-r-pipe-mode-' + modeTone }, modeTag) : null)
          }
          function pipeLink(valText, label) {
            return createElement('div', { className: 'kt-r-pipe-link', title: label },
              createElement(KtPipePill, null, valText),
              createElement('div', { className: 'kt-r-pipe-line', 'aria-hidden': 'true' }))
          }

          var effectTone = effectivePreview.autoDelete ? 'warn' : (effectivePreview.autoArchive ? 'info' : 'neutral')

          return createElement('div', { className: 'kt-r-panel', role: 'tabpanel', id: 'kt-r-panel-tidy', 'aria-labelledby': 'kt-r-tab-tidy', 'data-kt-r-tabpanel': 'tidy' },
            // 一键整理 Hero
            createElement(KtCard, {
              hero: true,
              heroPending: archivePlan.length + deletePlan.length > 0,
              title: archivePlan.length + deletePlan.length > 0 ? '有对话等待整理' : '会话库很干净',
              icon: archivePlan.length + deletePlan.length > 0 ? 'sparkle' : 'checkCircle',
              iconTone: archivePlan.length + deletePlan.length > 0 ? 'accent' : 'good',
              subtitle: archivePlan.length + deletePlan.length > 0
                ? '按当前策略测算的候选（已排除使用中、置顶与受保护对话）'
                : '当前没有达到整理条件的候选对话',
              right: createElement('button', {
                type: 'button', className: 'kt-r-icon-btn', 'aria-label': '刷新整理状态', title: '重新扫描对话与回收站',
                disabled: isPending('refresh'), 'data-kt-rewind-tidy-refresh': '',
                onClick: function () { void runWithPending('refresh', function () { return refresh().then(function () { void refreshCompact() }) }) },
              }, isPending('refresh') ? ktSpin() : ktIcon('refresh', 15)),
            },
              createElement('div', { className: 'kt-r-hero-stats' },
                createElement('div', { className: 'kt-r-stat-tile' },
                  createElement('div', { className: 'kt-r-stat-label' }, '待归档'),
                  createElement('div', { className: 'kt-r-stat-value' }, archivePlan.length + ' 个'),
                  createElement('div', { className: 'kt-r-stat-sub' }, archivePlan.length ? formatBytesText(data.plan.archiveBytes) : '无候选')),
                createElement('div', { className: 'kt-r-stat-tile' },
                  createElement('div', { className: 'kt-r-stat-label' }, '待移入回收站'),
                  createElement('div', { className: 'kt-r-stat-value' }, deletePlan.length + ' 个'),
                  createElement('div', { className: 'kt-r-stat-sub' }, deletePlan.length ? formatBytesText(data.plan.deleteBytes) : '无候选')),
                createElement('div', { className: 'kt-r-stat-tile' },
                  createElement('div', { className: 'kt-r-stat-label' }, '回收站现存'),
                  createElement('div', { className: 'kt-r-stat-value' }, trashItems.length + ' 个'),
                  createElement('div', { className: 'kt-r-stat-sub' }, trashItems.length ? formatBytesText(trashItems.reduce(function (s, t) { return s + (isFiniteNumber(t.bytes) ? t.bytes : 0) }, 0)) : '空的'))),
              (archivePlan.length > 0 || deletePlan.length > 0)
                ? createElement('div', { className: 'kt-r-hero-actions' },
                    archivePlan.length > 0 ? createElement(KtBtn, {
                      variant: 'primary', icon: 'archive', minWidth: 104,
                      'data-kt-rewind-tidy-archive': '',
                      onClick: function () {
                        setConfirmErr(null)
                        setConfirm({ kind: 'archive', ids: archivePlan.map(function (i) { return i.sessionId }), count: archivePlan.length, bytes: data.plan.archiveBytes || 0 })
                      },
                    }, '归档 ' + archivePlan.length + ' 个…') : null,
                    deletePlan.length > 0 ? createElement(KtBtn, {
                      variant: archivePlan.length > 0 ? 'outline' : 'warnOutline', icon: 'trash', minWidth: 120,
                      'data-kt-rewind-tidy-trash': '',
                      onClick: function () {
                        setConfirmErr(null)
                        setConfirm({ kind: 'trash', ids: deletePlan.map(function (i) { return i.sessionId }), count: deletePlan.length, bytes: data.plan.deleteBytes || 0 })
                      },
                    }, '移入回收站 ' + deletePlan.length + ' 个…') : null,
                    skippedSummary.length ? createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-text-muted)' }, title: '这些对话已被安全护栏排除，不会被自动处理' }, '已安全跳过：' + skippedSummary.join(' · ')) : null)
                : createElement('div', { className: 'kt-r-fact-row', style: { borderTop: 0, paddingTop: '2px' } },
                    createElement('span', { className: 'kt-r-fact' }, ktIcon('shield', 12), '护栏生效：使用中、置顶、受保护的对话不会被自动处理'),
                    skippedSummary.length ? createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-text-dim)' } }, '本次已跳过 ' + skippedSummary.join('、')) : null,
                    createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-text-dim)' } }, '单条对话可在左侧列表右键操作'))),

            // 策略卡：预设 + 生命周期流水线 + 开关 + 精细参数
            createElement(KtCard, {
              title: '自动整理策略',
              icon: 'sliders',
              iconTone: 'accent',
              right: presetId === 'custom' ? createElement(KtBadge, { tone: 'info' }, '自定义参数') : null,
            },
              createElement('div', { className: 'kt-r-preset-grid', role: 'group', 'aria-label': '智能策略预设' },
                TIDY_PRESETS.map(function (preset) {
                  var active = presetId === preset.id
                  var busyThis = isPending('preset-' + preset.id)
                  return createElement('button', {
                    key: preset.id,
                    type: 'button',
                    className: 'kt-r-preset-card',
                    'data-active': active ? 'true' : 'false',
                    'aria-pressed': active ? 'true' : 'false',
                    disabled: isPending('global-save') || busyThis,
                    'data-kt-r-preset': preset.id,
                    onClick: function () { applyPreset(preset) },
                  },
                    busyThis ? createElement('span', { className: 'kt-r-preset-check' }, ktSpin()) : (active ? createElement('span', { className: 'kt-r-preset-check' }, ktIcon('checkCircle', 13)) : (preset.badge ? createElement('span', { className: 'kt-r-preset-tag' }, preset.badge) : null)),
                    createElement('span', { className: 'kt-r-preset-name', style: { paddingRight: active || preset.badge ? '20px' : 0 } }, preset.label),
                    createElement('span', { className: 'kt-r-preset-tagline' }, preset.tagline))
                })),
              createElement('div', { className: 'kt-r-effect-bar', 'data-tone': effectTone },
                createElement('span', { className: 'kt-r-effect-icon', 'aria-hidden': 'true' }, ktIcon(effectTone === 'warn' ? 'alert' : 'info', 14)),
                createElement(KtFadeText, null, describeTidyEffect(validation.ok ? validation.policy : effectivePreview))),

              // 生命周期流水线（随输入实时联动）
              createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                createElement('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--kt-r-text-muted)' } },
                  createElement('span', null, '对话生命周期流向'),
                  isFiniteNumber(stats.total) ? createElement('span', { style: { fontVariantNumeric: 'tabular-nums' } }, '共管理 ' + stats.total + ' 个会话') : null),
                createElement('div', { className: 'kt-r-pipe', 'data-kt-r-pipeline': '' },
                  pipeNode('活跃', 'folder', isFiniteNumber(stats.active) ? stats.active + ' 个' : '—', null, ''),
                  pipeLink((validation.errors.archiveAfterDays ? globalPolicy.archiveAfterDays : (validation.policy.archiveAfterDays || '?')) + '天', '未归档且闲置满该天数后归档'),
                  pipeNode('已归档', 'archive', isFiniteNumber(stats.archived) ? stats.archived + ' 个' : '—', effectivePreview.autoArchive ? '自动' : '手动', effectivePreview.autoArchive ? 'auto' : 'manual'),
                  pipeLink((validation.errors.deleteAfterDays ? globalPolicy.deleteAfterDays : (validation.policy.deleteAfterDays || '?')) + '天', '已归档且闲置满该天数后移入回收站'),
                  pipeNode('回收站', 'trash', trashItems.length + ' 个', effectivePreview.autoDelete ? '自动' : '手动', effectivePreview.autoDelete ? 'warn' : 'manual'),
                  pipeLink((validation.errors.trashRetentionDays ? globalPolicy.trashRetentionDays : (validation.policy.trashRetentionDays || '?')) + '天', '回收站保留满该天数后物理删除'),
                  pipeNode('已清理', 'eraser', '释放磁盘', '不可恢复', 'warn'))),

              // 两个核心开关
              createElement('div', { className: 'kt-r-switch-list' },
                createElement(KtSwitchRow, {
                  fieldKey: 'autoArchive',
                  label: '自动归档闲置对话',
                  description: '未归档且闲置满 ' + (policyRaw.archiveAfterDays || '?') + ' 天自动收起（不删数据，可随时找回）',
                  checked: policyRaw.autoArchive === true,
                  onChange: function (next) { updatePolicyRaw('autoArchive', next) },
                }),
                createElement(KtSwitchRow, {
                  fieldKey: 'autoDelete',
                  label: '自动移入回收站并清理到期项',
                  description: policyRaw.autoDelete
                    ? '注意：已归档满 ' + (policyRaw.deleteAfterDays || '?') + ' 天自动入站，且回收站满 ' + (policyRaw.trashRetentionDays || '?') + ' 天的条目会自动物理删除，不可恢复！'
                    : '关闭后，移入回收站与清空回收站都必须由你手动确认',
                  tone: policyRaw.autoDelete ? 'warn' : undefined,
                  checked: policyRaw.autoDelete === true,
                  onChange: function (next) { updatePolicyRaw('autoDelete', next) },
                })),

              // 精细参数折叠区
              createElement('div', { style: { borderTop: '0.5px solid var(--kt-r-border)', paddingTop: '4px' } },
                createElement('button', {
                  type: 'button', className: 'kt-r-disclosure', 'aria-expanded': advancedOpen ? 'true' : 'false', onClick: function () { setAdvancedOpen(!advancedOpen) },
                },
                  createElement('span', { className: 'kt-r-disclosure-left' },
                    createElement('span', { className: 'kt-r-chev', 'data-open': advancedOpen ? 'true' : 'false' }, ktIcon('chevronRight', 14)),
                    createElement('span', null, '自定义天数与检查间隔')),
                  Object.keys(policyErrors).length > 0 ? createElement(KtBadge, { tone: 'danger' }, '有参数待修正') : (isSamePolicy(validation.policy, globalPolicy) ? createElement('span', { style: { fontSize: '11.5px', color: 'var(--kt-r-text-muted)' } }, '跟随当前策略') : createElement(KtBadge, { tone: 'accent' }, '已修改'))),
                createElement(KtCollapse, { open: advancedOpen },
                  createElement('div', { className: 'kt-r-collapse-body' },
                    createElement(KtPolicyGrid, {
                      values: policyRaw, errors: policyErrors, namePrefix: 'kt-global',
                      disabled: isPending('global-save'), onChange: updatePolicyRaw,
                    })))),

              // 固定高度保存栏（Clean / Dirty 同构不跳动）
              createElement('div', { className: 'kt-r-savebar', 'data-dirty': dirty ? 'true' : 'false' },
                createElement('div', { className: 'kt-r-savebar-status' },
                  createElement('span', { className: 'kt-r-dot ' + (dirty ? 'kt-r-dot-accent' : 'kt-r-dot-good'), 'aria-hidden': 'true' }),
                  createElement('span', null, dirty ? (validation.ok ? '有未保存的修改' : '参数有误（未改动已保存策略）') : '策略已生效')),
                createElement('div', { className: 'kt-r-savebar-actions' },
                  dirty
                    ? createElement(KtBtn, {
                        size: 'sm', variant: 'ghost', disabled: isPending('global-save'),
                        onClick: function () { setPolicyRaw(policyToRaw(globalPolicy)); setPolicyErrors({}); setError(null) },
                      }, '放弃')
                    : createElement(KtBtn, {
                        size: 'sm', variant: 'ghost', disabled: isPending('global-save') || presetId === 'balanced',
                        onClick: function () { void saveGlobalPolicy(Object.assign({}, TIDY_PRESETS[0].policy), { toastText: '已恢复默认策略' }) },
                      }, '恢复默认'),
                  createElement(KtBtn, {
                    variant: 'primary', size: 'sm', minWidth: 88, loading: isPending('global-save'), dataSave: true,
                    onClick: function () { void saveGlobalPolicy() },
                  }, isPending('global-save') ? '保存中…' : '保存策略')))),

            // 工作区覆盖
            (function () {
              var workspaces = Array.isArray(data.workspaces) ? data.workspaces : []
              var overrides = data.state.workspaces || {}
              var overrideCount = Object.keys(overrides).length
              var shownWs = wsExpand ? workspaces : workspaces.slice(0, 5)
              return createElement(KtCard, {
                title: '工作区独立规则',
                icon: 'folder',
                iconTone: 'cyan',
                subtitle: overrideCount > 0 ? overrideCount + ' 个工作区正在使用独立规则，其余跟随全局' : '所有工作区当前跟随全局策略',
              },
                workspaces.length === 0
                  ? createElement('div', { className: 'kt-r-empty' },
                      createElement('div', { className: 'kt-r-empty-title' }, '暂未读取到工作区'),
                      createElement('div', { className: 'kt-r-empty-desc' }, '在 DSH 中添加工作区并产生对话后，可为单个项目设置不同的整理周期。'))
                  : createElement('div', { className: 'kt-r-row-list' },
                      shownWs.map(function (workspace) {
                        var patch = overrides[workspace.id]
                        var overridden = !!patch
                        var diffs = overridden ? diffPolicyFields(patch, globalPolicy) : []
                        var effective = effectivePolicyFor(data.state, workspace.id)
                        return createElement('div', { key: workspace.id, className: 'kt-r-item-row' },
                          createElement('div', { className: 'kt-r-item-main' },
                            createElement('span', { className: 'kt-r-icon-tile kt-r-icon-tile-neutral', style: { width: '26px', height: '26px' } }, ktIcon('folder', 13)),
                            createElement('div', { className: 'kt-r-item-text' },
                              createElement('div', { className: 'kt-r-item-title', title: workspace.path || workspace.title || workspace.id }, workspace.title || workspace.path || shortIdText(workspace.id)),
                              createElement('div', { className: 'kt-r-item-meta' },
                                overridden
                                  ? (diffs.length ? diffs.slice(0, 2).map(function (d) { return d.text }).join(' · ') + (diffs.length > 2 ? ' 等' : '') : '已覆盖')
                                  : '跟随全局 · 闲置 ' + effective.archiveAfterDays + ' 天归档'))),
                          createElement('div', { className: 'kt-r-item-actions' },
                            overridden ? createElement(KtBadge, { tone: 'accent' }, '独立') : null,
                            createElement(KtBtn, {
                              size: 'sm', variant: 'outline', disabled: isPending('ws-save'),
                              'data-kt-rewind-tidy-ws-edit': workspace.id,
                              onClick: function () { openWorkspaceEditor(workspace) },
                            }, overridden ? '调整' : '覆盖')))
                      }),
                workspaces.length > 5
                  ? createElement(KtBtn, { variant: 'ghost', size: 'sm', className: 'kt-r-more-btn', onClick: function () { setWsExpand(!wsExpand) } }, wsExpand ? '收起列表' : '展开其余 ' + (workspaces.length - 5) + ' 个工作区')
                  : null))
          })())
        }
