        // ============================================================================
        // client/src/30-tidy-settings-compact-tab.js — TidySettingsSection（四）：候选列表与紧凑阈值 Tab 渲染
        // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
        // ============================================================================
        function candidateListView(items) {
          var list = Array.isArray(items) ? items : []
          if (list.length === 0) return null
          var shown = list.slice(0, 100)
          var titles = data && data.titles ? data.titles : {}
          return createElement('div', { className: 'kt-r-preview-list' },
            createElement('div', { className: 'kt-r-row-list' },
              shown.map(function (item) {
                var idle = Number(item.idleDays || 0)
                var idleText = idle >= 1 ? (Math.round(idle * 10) / 10) + ' 天' : '不足 1 天'
                return createElement('div', { key: item.sessionId, className: 'kt-r-item-row' },
                  createElement('div', { className: 'kt-r-item-main' },
                    createElement('span', { className: 'kt-r-icon-tile kt-r-icon-tile-neutral', style: { width: '26px', height: '26px' } }, ktIcon(item.title || titles[item.sessionId] ? 'folder' : 'clock', 13)),
                    createElement('div', { className: 'kt-r-item-text' },
                      createElement('div', { className: 'kt-r-item-title', title: sessionDisplayTitle(item, titles) }, sessionDisplayTitle(item, titles)),
                      createElement('div', { className: 'kt-r-item-meta' }, (item.workspaceId ? wsTitle(item.workspaceId) + ' · ' : '') + '闲置 ' + idleText))),
                  createElement('span', { style: { fontSize: '11.5px', color: 'var(--kt-r-text-muted)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', flex: 'none' } }, formatBytesText(item.bytes)))
              })),
            list.length > shown.length ? createElement('div', { className: 'kt-r-item-meta', style: { padding: '6px 0' } }, '… 其余 ' + (list.length - shown.length) + ' 个将一并处理') : null)
        }

        // ---------------- Tab 1：智能压缩 ----------------
        function renderCompactTab() {
          if (!compactCfg) {
            return createElement('div', { className: 'kt-r-card' }, createElement('div', { className: 'kt-r-loading' }, ktSpin(), '正在读取压缩设置…'))
          }
          var replaceOn = compactCfg.replaceNative === true
          var modeBusy = isPending('compact-mode')
          var view = compactThresholdView({
            thresholdPercent: compactCfg.thresholdPercent,
            thresholdTokens: compactCfg.thresholdTokens,
            usage: compactCfg.usage,
            sliderPreview: sliderPreview,
            busy: isPending('threshold') || isPending('threshold-tokens'),
            saved: thresholdSaved,
          })
          var preserveText = typeof compactCfg.preserveContent === 'string' ? compactCfg.preserveContent : ''
          var preserveActive = compactCfg.preserveExists === true && (typeof compactCfg.preserveContent !== 'string' || preserveText.trim() !== '')
          var hasPreserveFile = compactCfg.preserveExists === true
          var thresholdStatus = view.statusKind === 'saving'
            ? createElement('span', { className: 'kt-r-badge kt-r-badge-neutral' }, ktSpin(), view.statusText)
            : view.statusKind === 'saved'
              ? createElement('span', { className: 'kt-r-badge kt-r-badge-good' }, ktIcon('check', 12), view.statusText)
              : createElement('span', { className: 'kt-r-badge ' + badgeToneClass(view.badgeTone) }, view.statusText)

          return createElement('div', { className: 'kt-r-panel', role: 'tabpanel', id: 'kt-r-panel-compact', 'aria-labelledby': 'kt-r-tab-compact', 'data-kt-r-tabpanel': 'compact' },
            renderContextPanelCard(),
            // 卡片 1：压缩引擎
            createElement(KtCard, {
              title: '压缩引擎',
              icon: 'layers',
              iconTone: replaceOn ? 'accent' : 'neutral',
              right: replaceOn ? createElement(KtBadge, { tone: 'accent' }, ktIcon('check', 11), 'KT 接管中') : createElement(KtBadge, { tone: 'neutral' }, 'DSH 原生'),
            },
              createElement('div', { className: 'kt-r-mode-grid', role: 'radiogroup', 'aria-label': '压缩引擎' },
                createElement('button', {
                  type: 'button', role: 'radio', className: 'kt-r-mode-card', 'aria-checked': replaceOn ? 'false' : 'true', 'data-active': replaceOn ? 'false' : 'true',
                  'data-kt-r-engine': 'native', disabled: modeBusy, onClick: function () { selectCompactMode(false) },
                },
                  createElement('div', { className: 'kt-r-mode-top' },
                    createElement('div', { className: 'kt-r-mode-name' }, '原生摘要'),
                    createElement('span', { className: 'kt-r-radio', 'aria-hidden': 'true' })),
                  createElement('div', { className: 'kt-r-mode-desc' }, '使用 DSH 自带摘要提示词，逻辑不变')),
                createElement('button', {
                  type: 'button', role: 'radio', className: 'kt-r-mode-card', 'aria-checked': replaceOn ? 'true' : 'false', 'data-active': replaceOn ? 'true' : 'false',
                  'data-kt-r-engine': 'kt', disabled: modeBusy, onClick: function () { selectCompactMode(true) },
                },
                  createElement('div', { className: 'kt-r-mode-top' },
                    createElement('div', { className: 'kt-r-mode-name' }, 'KT 交接压缩', createElement('span', { className: 'kt-r-badge kt-r-badge-accent', style: { minHeight: '18px', lineHeight: '16px', fontSize: '10.5px' } }, '推荐')),
                    createElement('span', { className: 'kt-r-radio', 'aria-hidden': 'true' })),
                  createElement('div', { className: 'kt-r-mode-desc' }, '按交接指南整理记忆，细节可用 kt_recall 取回'))),
              createElement('div', { className: 'kt-r-fact-row' },
                createElement('span', { style: { color: 'var(--kt-r-text)' } }, replaceOn ? 'KT 摘要已接管以下入口：' : '开启 KT 交接后将接管：'),
                ['自动压缩', '上下文溢出恢复', '/compact'].map(function (t) {
                  return createElement('span', { key: t, className: 'kt-r-fact' }, ktIcon(replaceOn ? 'checkCircle' : 'clock', 12), t)
                }),
                isFiniteNumber(compactCfg.activeEngines) ? createElement('span', { style: { marginLeft: 'auto', fontSize: '11px', color: 'var(--kt-r-text-dim)' }, title: '当前已挂载压缩钩子的引擎实例数' }, '已挂载 ' + compactCfg.activeEngines + ' 个引擎') : null)),

            // 卡片 2：触发时机
            createElement(KtCard, {
              title: '触发时机',
              icon: 'zap',
              iconTone: 'accent',
              right: thresholdStatus,
            },
              createElement('div', { className: 'kt-r-threshold-hero' },
                createElement('div', { style: { minWidth: 0 } },
                  createElement('div', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--kt-r-text-strong)', textWrap: 'balance' } }, view.headline),
                  createElement('div', { style: { fontSize: '11.5px', color: 'var(--kt-r-text-muted)', marginTop: '3px', lineHeight: '17px' } }, view.detail)),
                createElement('div', { className: 'kt-r-big-num' }, view.hero)),
              createElement('div', { className: 'kt-r-gauge-box' },
                createElement('input', {
                  type: 'range',
                  className: 'kt-r-range',
                  min: 20,
                  max: 95,
                  step: 1,
                  'aria-label': '触发压缩的上下文占比滑块（20%–95%）',
                  'data-kt-rewind-compact-slider': '',
                  'data-native': view.sliderIsNative ? 'true' : 'false',
                  'aria-valuetext': view.sliderAriaValueText,
                  value: view.sliderValue,
                  style: { '--kt-r-pct': view.sliderFill },
                  disabled: view.sliderDisabled,
                  onChange: function (event) { onSliderInput(event && event.target ? event.target.value : 50) },
                  onPointerUp: commitSliderNow,
                  onKeyUp: commitSliderNow,
                }),
                createElement('div', { className: 'kt-r-scale', 'aria-hidden': 'true' },
                  ['20%', '40%', '50%', '67%', '80%', '95%'].map(function (t, i) { return createElement('span', { key: i }, t) }))),
              createElement('div', { className: 'kt-r-chip-row', role: 'group', 'aria-label': '快捷触发档位' },
                view.chips.map(function (chip) {
                  return createElement('button', {
                    key: chip.key,
                    type: 'button',
                    className: 'kt-r-chip',
                    'aria-pressed': chip.selected ? 'true' : 'false',
                    disabled: chip.disabled,
                    'data-kt-r-threshold-chip': String(chip.value),
                    onClick: function () {
                      if (chip.action.kind === 'clearTokens') {
                        setThresholdDraft('')
                        void commitThresholdTokens('0')
                        return
                      }
                      var nextPercent = Number(chip.action.percent) || 0
                      setThresholdDraft(nextPercent > 0 ? String(nextPercent) : '')
                      void commitThreshold(String(nextPercent))
                    },
                  }, chip.label)
                })),
              createElement('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
                createElement('div', { className: 'kt-r-num-inline' },
                  createElement('label', { htmlFor: 'kt-r-threshold-input', style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '精确设置'),
                  createElement('input', {
                    id: 'kt-r-threshold-input',
                    type: 'number',
                    inputMode: 'numeric',
                    min: 0,
                    max: 99,
                    step: 1,
                    autoComplete: 'off',
                    name: 'kt-compact-threshold',
                    placeholder: view.percentPlaceholder,
                    className: 'kt-r-input kt-r-input-num',
                    'data-kt-rewind-compact-threshold': '',
                    'aria-invalid': thresholdFieldErr ? 'true' : 'false',
                    disabled: view.disabled,
                    value: thresholdDraft,
                    onFocus: function () { thresholdInputFocusedRef.current = true },
                    onBlur: function () {
                      thresholdInputFocusedRef.current = false
                      var parsed = parseCompactThreshold(thresholdDraft)
                      if (parsed.ok && parsed.percent !== (compactCfg.thresholdPercent || 0)) void commitThreshold(thresholdDraft)
                      else if (!parsed.ok && thresholdDraft.trim() !== '') { /* 保留输入并提示，不覆盖 */ }
                      else setThresholdDraft(compactCfg.thresholdPercent > 0 ? String(compactCfg.thresholdPercent) : '')
                    },
                    onChange: function (event) { setThresholdDraft(event && event.target ? String(event.target.value) : ''); if (thresholdFieldErr) setThresholdFieldErr(null) },
                    onKeyDown: function (event) {
                      if (event && event.key === 'Enter') { event.preventDefault(); void commitThreshold(thresholdDraft) }
                    },
                  }),
                  createElement('span', { className: 'kt-r-input-suffix' }, '%'),
                  createElement(KtBtn, { size: 'sm', variant: 'outline', minWidth: 56, loading: isPending('threshold'), disabled: view.disabled, onClick: function () { void commitThreshold(thresholdDraft) } }, isPending('threshold') ? '…' : '应用')),
                createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-text-dim)' } }, view.percentHint)),
              thresholdFieldErr ? createElement('div', { className: 'kt-r-field-err', role: 'alert', style: { marginTop: '-4px' } }, thresholdFieldErr) : null,
              createElement('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: '6px', paddingTop: '8px', borderTop: '1px solid var(--kt-r-border)' } },
                createElement('div', { className: 'kt-r-num-inline' },
                  createElement('label', { htmlFor: 'kt-r-threshold-tokens-input', style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '绝对阈值（token）'),
                  createElement('input', {
                    id: 'kt-r-threshold-tokens-input',
                    type: 'number', inputMode: 'numeric', min: 0, step: 1000,
                    autoComplete: 'off', name: 'kt-compact-threshold-tokens', placeholder: view.tokensPlaceholder,
                    className: 'kt-r-input kt-r-input-num', 'data-kt-rewind-compact-threshold-tokens': '',
                    'aria-invalid': thresholdTokensErr ? 'true' : 'false',
                    disabled: view.disabled,
                    value: thresholdTokensDraft,
                    onFocus: function () { thresholdTokensFocusedRef.current = true },
                    onBlur: function () {
                      thresholdTokensFocusedRef.current = false
                      var raw = thresholdTokensDraft.trim()
                      var n = raw === '' ? 0 : Number(raw)
                      if (Number.isInteger(n) && n !== (compactCfg.thresholdTokens || 0)) void commitThresholdTokens(thresholdTokensDraft)
                      else if (raw === '') setThresholdTokensDraft(compactCfg.thresholdTokens > 0 ? String(compactCfg.thresholdTokens) : '')
                    },
                    onChange: function (event) { setThresholdTokensDraft(event && event.target ? String(event.target.value) : ''); if (thresholdTokensErr) setThresholdTokensErr(null) },
                    onKeyDown: function (event) { if (event && event.key === 'Enter') { event.preventDefault(); void commitThresholdTokens(thresholdTokensDraft) } },
                  }),
                  createElement(KtBtn, { size: 'sm', variant: 'outline', minWidth: 56, loading: isPending('threshold-tokens'), disabled: view.disabled, onClick: function () { void commitThresholdTokens(thresholdTokensDraft) } }, isPending('threshold-tokens') ? '…' : '应用')),
                view.truncationNotice
                  ? createElement('span', { className: 'kt-r-badge kt-r-badge-warn', role: 'status' }, view.truncationNotice)
                  : null),
              thresholdTokensErr ? createElement('div', { className: 'kt-r-field-err', role: 'alert', style: { marginTop: '-4px' } }, thresholdTokensErr) : null,
              compactCfg.usage ? (function () {
                var u = compactCfg.usage
                var used = isFiniteNumber(u.projectedTokens) ? u.projectedTokens : u.pressureTokens
                var pct = isFiniteNumber(used) && isFiniteNumber(u.contextWindow) && u.contextWindow > 0 ? Math.round(used / u.contextWindow * 100) : null
                return createElement('div', {
                  'data-kt-rewind-context-usage': '',
                  style: { fontSize: '11px', lineHeight: '16px', color: 'var(--kt-r-text-dim)' },
                },
                  pct !== null
                    ? '用量 ' + used + ' / ' + u.contextWindow + ' token（' + pct + '%）'
                    : '用量：等待 provider 上报',
                  u.contextBreakdown
                    ? ' · 系统 ' + u.contextBreakdown.systemTokens + ' / 工具 ' + u.contextBreakdown.toolsTokens + ' / 消息 ' + u.contextBreakdown.messageTokens
                    : '',
                  ' · 已卸载图片 ' + (u.offloadedImages || 0))
              })() : null,
              createElement('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--kt-r-text-dim)' } }, '提示：自定义触发占比独立生效（即使选「原生摘要」也会调整自动压缩时机）；手动 /compact 立即执行，不受占比限制。')),

            // 卡片：观测预警（C′ 三路机械计量，各自可独立关闭；只写日志，不参与压缩决策）
            createElement(KtCard, {
              title: '观测预警',
              icon: 'zap',
              subtitle: '只写日志、不参与压缩决策，也不额外调用模型',
            },
              createElement('div', { className: 'kt-r-switch-list' },
                createElement(KtSwitchRow, {
                  fieldKey: 'pressureWarnSteps',
                  label: '步数预警',
                  description: '距上次压缩的步数达到阈值时在日志提示',
                  checked: compactCfg.pressureWarnSteps !== false,
                  disabled: isPending('pressureWarnSteps'),
                  onChange: function (next) { toggleCompactFlag('pressureWarnSteps', next) },
                }),
                createElement(KtSwitchRow, {
                  fieldKey: 'pressureWarnImages',
                  label: '图片字节预警',
                  description: '上下文内未卸载图片媒体总字节达到阈值时在日志提示',
                  checked: compactCfg.pressureWarnImages !== false,
                  disabled: isPending('pressureWarnImages'),
                  onChange: function (next) { toggleCompactFlag('pressureWarnImages', next) },
                }),
                createElement(KtSwitchRow, {
                  fieldKey: 'pressureWarnTokens',
                  label: 'token 占比预警',
                  description: '上下文用量接近窗口上限时在日志提示',
                  checked: compactCfg.pressureWarnTokens !== false,
                  disabled: isPending('pressureWarnTokens'),
                  onChange: function (next) { toggleCompactFlag('pressureWarnTokens', next) },
                }))),

            // 卡片 3：保留要求文档
            createElement(KtCard, {
              title: '必须保留的内容',
              icon: 'lock',
              iconTone: preserveActive ? 'good' : 'neutral',
              subtitle: '可选补充；对话里用户强调要保留的内容会自动保留',
              right: createElement(KtBadge, { tone: preserveActive ? 'good' : (hasPreserveFile ? 'warn' : 'neutral') },
                preserveActive ? '已启用' : (hasPreserveFile ? '空文件（未生效）' : '未设置')),
            },
              !preserveEditing
                ? createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                    preserveActive
                      ? (preserveText.trim() !== ''
                          ? createElement('div', { className: 'kt-r-preview-box' }, preserveText, preserveText.length > 120 ? createElement('div', { className: 'kt-r-preview-fade' }) : null)
                          : createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '保留要求文件已存在；重启 DSH 后可直接在页面内预览与编辑全文。'))
                      : createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)', lineHeight: '18px' } }, '把长期有效的规则写在这里；对话里临时强调的内容压缩时会自动保留。点下面模板一键起步，或自己写。'),
                    createElement('div', { className: 'kt-r-chip-row' },
                      PRESERVE_TEMPLATES.map(function (tpl) {
                        return createElement('button', {
                          key: tpl.id, type: 'button', className: 'kt-r-chip', style: { fontSize: '11.5px', height: '26px' },
                          onClick: function () { openPreserveEditor(tpl.content) },
                        }, ktIcon('plus', 11), tpl.label)
                      })),
                    createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' } },
                      createElement('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' } },
                        createElement(KtBtn, { variant: 'primary', size: 'sm', icon: preserveActive ? 'edit' : 'plus', onClick: function () { openPreserveEditor() } }, preserveActive ? '编辑保留要求' : '添加保留要求'),
                        createElement(KtBtn, { variant: 'outline', size: 'sm', icon: 'handoff', onClick: startPreserveAgent }, '让 Agent 帮我写')),
                      createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                        preserveActive ? createElement(KtBtn, { variant: 'ghost', size: 'sm', onClick: function () { setConfirmErr(null); setConfirm({ kind: 'clearPreserve' }) } }, '清空停用') : null,
                        createElement('button', { type: 'button', className: 'kt-r-icon-btn', 'aria-label': '复制保留文档路径', title: '复制文件路径，用外部编辑器修改', onClick: copyPreservePath }, ktIcon(copied ? 'check' : 'copy', 14)))))
                : createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                    createElement('label', { htmlFor: 'kt-r-preserve-textarea', style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '每行一条规则，保存后立即写入保留要求文档'),
                    createElement('textarea', {
                      id: 'kt-r-preserve-textarea',
                      ref: preserveTextareaRef,
                      className: 'kt-r-textarea',
                      value: preserveDraft,
                      placeholder: '- 必须逐字保留…',
                      'data-kt-rewind-preserve-input': '',
                      onChange: function (event) { setPreserveDraft(event && event.target ? event.target.value : ''); if (preserveErr) setPreserveErr(null) },
                    }),
                    createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '11px', color: 'var(--kt-r-text-dim)' } },
                      createElement('span', null, preserveDraft.length + ' 字（上限 128 KB）'),
                      preserveDraft.trim() === '' ? createElement('span', null, '清空保存即停用') : null),
                    preserveErr ? createElement('div', { className: 'kt-r-field-err', role: 'alert' }, preserveErr) : null,
                    createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
                      createElement(KtBtn, { size: 'sm', variant: 'ghost', disabled: isPending('preserve-doc'), onClick: function () { setPreserveEditing(false); setPreserveErr(null) } }, '取消'),
                      createElement(KtBtn, { size: 'sm', variant: 'primary', minWidth: 96, loading: isPending('preserve-doc'), onClick: function () { savePreserveDoc(preserveDraft) } }, isPending('preserve-doc') ? '保存中…' : '保存保留要求'))),
              createElement('div', { className: 'kt-r-path-bar' },
                createElement('span', { className: 'kt-r-path-text', title: compactCfg.preservePath }, compactCfg.preservePath),
                copied ? createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-success)', flex: 'none' } }, '已复制') : null)),

            // 卡片 4：交接偏好（原来只能改 JSON 的配置）
            createElement(KtCard, {
              title: '对话交接偏好',
              icon: 'undo',
              iconTone: 'info',
              subtitle: '对应 /kt-handoff、kt_handoff 工具与侧栏右键「交接…」',
            },
              createElement('div', { className: 'kt-r-switch-list' },
                createElement(KtSwitchRow, {
                  fieldKey: 'handoffEnabled',
                  label: '启用对话交接',
                  description: '允许把当前对话整理成新会话的第一条消息（需要宿主支持）',
                  checked: compactCfg.handoffEnabled !== false,
                  disabled: isPending('handoffEnabled'),
                  onChange: function (next) { toggleCompactFlag('handoffEnabled', next) },
                }),
                createElement(KtSwitchRow, {
                  fieldKey: 'handoffAutoOpen',
                  label: '交接后自动跳转到新会话',
                  description: '开启时创建交接会话后自动切换界面；关闭则留在原会话',
                  checked: compactCfg.handoffAutoOpen !== false,
                  disabled: isPending('handoffAutoOpen'),
                  onChange: function (next) { toggleCompactFlag('handoffAutoOpen', next) },
                }),
                createElement(KtSwitchRow, {
                  fieldKey: 'handoffDialogPrebuild',
                  label: '打开交接弹窗时预写摘要',
                  description: '开启后一打开弹窗就在后台算摘要，取消交接也会花掉这次预写的 token；关闭则只在点「生成并打开」时写一次',
                  checked: compactCfg.handoffDialogPrebuild === true,
                  disabled: isPending('handoffDialogPrebuild'),
                  onChange: function (next) { toggleCompactFlag('handoffDialogPrebuild', next) },
                }))),

            renderSubagentModelSyncCard()
          )
        }
