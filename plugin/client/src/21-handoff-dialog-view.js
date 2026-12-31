        // ============================================================================
        // client/src/21-handoff-dialog-view.js — HandoffDialog（下）：渲染
        // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
        // ============================================================================

        var loading = !options && !optionsError
        var teamAvailable = options ? options.teamAvailable !== false : true
        var currentGroups = options ? groupsOf(options) : []
        var currentMeta = options ? findModel(currentGroups, provider, model) : null
        var efforts = currentMeta && currentMeta.reasoning && Array.isArray(currentMeta.reasoning.efforts) ? currentMeta.reasoning.efforts : []
        if (options && effort !== '' && !efforts.some(function (entry) { return entry && entry.id === effort })) {
          efforts = efforts.concat([{ id: effort, name: effort }])
        }

        // 预设选项数据
        var presetGroups = []
        var presetItems = []
        if (preset === '') presetItems.push({ value: '', label: '默认预设', sub: '' })
        ;(options ? options.presets : []).forEach(function (entry) {
          var parts = presetOptionParts(entry)
          presetItems.push({
            value: entry.id,
            label: parts.label,
            sub: parts.sub,
            disabled: entry.broken === true,
            badge: entry.id === (options.current && options.current.agentPreset) ? '当前' : (entry.isDefault ? '默认' : undefined),
          })
        })
        presetGroups.push({ id: 'presets', label: '', items: presetItems })

        // 模型按 provider 分组
        var modelGroups = currentGroups.map(function (group) {
          var items = (Array.isArray(group.models) ? group.models : []).map(function (entry) {
            var parts = modelOptionParts(entry, group.id)
            var isCur = !!(options.current && options.current.provider === group.id && options.current.model === entry.id)
            return {
              value: JSON.stringify([group.id, entry.id]),
              label: parts.label,
              sub: '',
              badge: isCur ? '当前' : undefined,
            }
          })
          return { id: group.id, label: group.name || group.id, items: items }
        })

        // 当前已选预设的说明文字
        var selectedPresetMeta = null
        if (options) {
          for (var pi = 0; pi < options.presets.length; pi++) {
            if (options.presets[pi] && options.presets[pi].id === preset) selectedPresetMeta = options.presets[pi]
          }
        }
        var selectedModelParts = currentMeta ? modelOptionParts(currentMeta) : null
        var selectedModelLabel = selectedModelParts ? selectedModelParts.label : (model || '默认模型')
        var cur = options && options.current ? options.current : {}
        var sourceTitle = state.displayTitle || shortIdText(state.sessionId)
        var suggestions = ['继续完成当前未做完的工作', '先跑测试并修复报错', '整理改动并提交 PR']

        selRef.current = { preset: preset, provider: provider, model: model, effort: effort, teamEnabled: teamEnabled, focus: focus }
        var footer = createElement('div', { style: { display: 'contents' } },
          createElement('span', { className: 'kt-h-shortcut-hint' }, '⌘ / Ctrl + Enter 生成'),
          createElement(KtBtn, { variant: 'outline', disabled: pending || closing, modalAutofocus: true, onClick: requestClose, 'data-kt-rewind-handoff-cancel': '' }, '取消'),
          createElement(KtBtn, {
            variant: 'primary', minWidth: 112, icon: 'handoff', loading: pending,
            disabled: closing,
            onClick: submit, 'data-kt-rewind-handoff-confirm': '',
          }, pending ? '生成交接中…' : '生成并打开'))

        return createElement(KtModal, {
          open: !closing,
          kind: 'handoff',
          title: '交接为新对话',
          subtitle: '提炼当前对话上下文，在同工作区开启新会话并自动发送第一条消息',
          icon: 'handoff',
          tone: 'accent',
          busy: pending || closing,
          onClose: requestClose,
          footer: footer,
        },
          // 来源对话摘要条
          createElement('div', { className: 'kt-h-source-card' },
            createElement('div', { className: 'kt-h-source-text' },
              createElement('div', { className: 'kt-h-source-kicker' }, '来源对话'),
              createElement('div', { className: 'kt-h-source-title', title: sourceTitle }, sourceTitle)),
            createElement(KtBadge, { tone: 'info' }, '同工作区')),

          // 选项加载/失败状态条（不阻塞填写重点）
          loading ? createElement('div', { className: 'kt-r-effect-bar', 'data-tone': 'info' },
            createElement('span', { className: 'kt-r-effect-icon' }, ktSpin()),
            createElement('span', { style: { fontSize: '12px' } }, '正在读取预设与模型选项…')) : null,
          optionsError ? createElement(KtNotice, {
            kind: 'info',
            text: '预设/模型列表暂时读不到（' + optionsError + '），可直接按来源会话默认配置交接。',
          }) : null,

          // Agent 预设
          createElement('div', { className: 'kt-h-field' },
            createElement('div', { className: 'kt-h-label-row' },
              createElement('label', { htmlFor: 'kt-h-preset-combo', style: { fontSize: '12.5px', fontWeight: 600, color: 'var(--kt-r-text-strong)' } }, 'Agent 预设'),
              createElement('span', { className: 'kt-h-label-meta' }, '角色与工作规则')),
            createElement(KtSelect, {
              inputId: 'kt-h-preset-combo',
              listId: 'kt-h-preset-list',
              ariaLabel: '新对话的 Agent 预设',
              groups: presetGroups,
              value: preset,
              onSelect: function (v) { setPreset(v) },
              disabled: pending || loading,
              dataAttr: 'data-kt-rewind-handoff-preset',
              placeholder: loading ? '加载中…' : '默认预设',
            }),
            selectedPresetMeta && selectedPresetMeta.description
              ? createElement('div', { className: 'kt-h-helper' }, selectedPresetMeta.description)
              : null),

          // 模型
          createElement('div', { className: 'kt-h-field' },
            createElement('div', { className: 'kt-h-label-row' },
              createElement('label', { htmlFor: 'kt-h-model-combo', style: { fontSize: '12.5px', fontWeight: 600, color: 'var(--kt-r-text-strong)' } }, '模型'),
              (cur.model && (cur.model !== model || cur.provider !== provider)) ? createElement('span', { className: 'kt-h-label-meta' }, '来源：' + cur.model) : null),
            createElement(KtSelect, {
              inputId: 'kt-h-model-combo',
              listId: 'kt-h-model-list',
              ariaLabel: '新对话使用的模型',
              groups: modelGroups,
              value: JSON.stringify([provider, model]),
              onSelect: chooseModel,
              disabled: pending || loading,
              dataAttr: 'data-kt-rewind-handoff-model',
              placeholder: loading ? '加载中…' : selectedModelLabel,
            })),

          // 推理等级（chips 一次点击直达）
          createElement('div', { className: 'kt-h-field', 'data-kt-rewind-handoff-effort': '' },
            createElement('div', { className: 'kt-h-label-row' },
              createElement('span', { style: { fontSize: '12.5px', fontWeight: 600, color: 'var(--kt-r-text-strong)' } }, '推理等级'),
              (cur.reasoningEffort && cur.reasoningEffort !== effort) ? createElement('span', { className: 'kt-h-label-meta' }, '来源：' + cur.reasoningEffort) : null),
            efforts.length > 0 && efforts.length <= 8
              ? createElement('div', { className: 'kt-h-efforts', role: 'group', 'aria-label': '推理等级' },
                  efforts.map(function (entry) {
                    var label = effortLabelText(entry)
                    var active = effort === entry.id
                    return createElement('button', {
                      key: 'eff-' + entry.id,
                      type: 'button',
                      className: 'kt-r-chip kt-h-eff-chip',
                      'aria-pressed': active ? 'true' : 'false',
                      disabled: pending || loading,
                      'data-kt-rewind-effort-value': entry.id,
                      onClick: function () { setEffort(entry.id) },
                    }, active ? ktIcon('check', 12) : null, label)
                  }))
              : efforts.length > 8
                ? createElement(KtSelect, {
                    listId: 'kt-h-effort-list',
                    ariaLabel: '推理等级',
                    groups: [{ id: 'eff', label: '', items: efforts.map(function (entry) { return { value: entry.id, label: effortLabelText(entry), sub: '' } }) }],
                    value: effort,
                    onSelect: function (v) { setEffort(v) },
                    disabled: pending || loading,
                  })
                : createElement('div', { className: 'kt-h-helper' }, options ? '当前模型不支持单独设置推理等级' : '加载推理等级…')),

          // 团队协作开关（KtSwitchRow，固定标签+开关同行）
          createElement(KtSwitchRow, {
            label: '为新对话开启团队协作',
            description: teamAvailable
              ? (teamEnabled ? '已开启 Agent Teams：新对话可组建子代理团队分工推进' : '关闭时使用单 Agent 常规模式创建新对话')
              : '当前部署未启用团队协作服务，将按普通模式创建',
            checked: teamEnabled,
            disabled: pending || loading || !teamAvailable,
            onChange: function (next) { setTeamEnabled(next) },
            'data-kt-rewind-handoff-team': '',
          }),

          // 自动发送首条消息开关（关闭则只填入输入框，不锁定预设）
          createElement('div', { className: 'kt-h-field' },
            createElement(KtSwitchRow, {
              label: '自动发送首条消息',
              description: autoSendFirst ? '立即开始回答，首条消息发出后当前预设即锁定' : '只填入输入框不发送，可先在会话里换好 agent 预设再发送',
              checked: autoSendFirst,
              disabled: pending || closing,
              onChange: function (next) { setAutoSendFirst(next) },
            })),

          // 下一段重点
          createElement('div', { className: 'kt-h-field' },
            createElement('div', { className: 'kt-h-label-row' },
              createElement('label', { htmlFor: 'kt-h-focus-textarea', style: { fontSize: '12.5px', fontWeight: 600, color: 'var(--kt-r-text-strong)' } }, '下一段重点（可选）'),
              createElement('span', { className: 'kt-h-label-meta' }, focus.length > 0 ? (focus.length + ' 字' + (draftStatus === 'ready' ? ' · 摘要可复用' : '')) : (draftStatus === 'ready' ? '摘要已就绪 · 直接复用' : draftStatus === 'preparing' ? '正在生成摘要…' : '不填则由摘要自动接续'))),
            createElement('div', { className: 'kt-h-suggest-row' },
              suggestions.map(function (s) {
                return createElement('button', {
                  key: s, type: 'button', className: 'kt-r-chip kt-h-suggest-chip', disabled: pending,
                  onClick: function () { setFocus(function (curFocus) { return curFocus.indexOf(s) !== -1 ? curFocus : (curFocus.trim() ? curFocus.replace(/\s+$/u, '') + '；' + s : s) }) },
                }, s)
              })),
            createElement('div', {
              className: dragActive ? 'kt-h-image-drop-active' : '',
              onDragOver: function (event) {
                event.preventDefault()
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                if (!pending && !dragActive) setDragActive(true)
              },
              onDragLeave: function () { setDragActive(false) },
              onDrop: function (event) {
                event.preventDefault()
                event.stopPropagation()
                setDragActive(false)
                if (!pending && event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length > 0) {
                  addImageFiles(event.dataTransfer.files)
                }
              },
            },
              createElement('textarea', {
                id: 'kt-h-focus-textarea',
                ref: focusRef,
                className: 'kt-h-focus-textarea',
                rows: 3,
                'data-kt-rewind-handoff-focus': '',
                placeholder: '例如：继续完成对话框清理并跑测试…',
                value: focus,
                disabled: pending,
                onChange: function (event) { setFocus(event.target.value) },
                onPaste: function (event) {
                  var items = event.clipboardData && event.clipboardData.items ? Array.prototype.slice.call(event.clipboardData.items) : []
                  var files = items.filter(function (it) { return it && it.kind === 'file' && /^image\//i.test(it.type || '') }).map(function (it) { return it.getAsFile() }).filter(Boolean)
                  if (files.length > 0) {
                    event.preventDefault()
                    if (!pending) addImageFiles(files)
                  }
                },
                onKeyDown: function (event) {
                  if (event && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault()
                    event.stopPropagation()
                    submit()
                  }
                },
              })),
            createElement('div', { className: 'kt-h-image-row' },
              createElement('input', {
                type: 'file',
                accept: 'image/png,image/jpeg,image/webp,image/gif',
                multiple: true,
                style: { display: 'none' },
                ref: fileInputRef,
                'aria-label': '选择交接图片',
                onChange: function (event) {
                  if (event.target.files) addImageFiles(event.target.files)
                  event.target.value = ''
                },
              }),
              createElement('button', {
                type: 'button',
                className: 'kt-r-chip kt-h-suggest-chip',
                disabled: pending || readingImages,
                onClick: function () { if (fileInputRef.current) fileInputRef.current.click() },
                title: '支持 PNG / JPEG / WebP / GIF，可直接粘贴或拖入',
              }, ktIcon('image', 13), images.length > 0 ? ('图片 ' + images.length + '/6') : '添加图片'),
              readingImages ? createElement('span', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '处理图片中…') : null),
            images.length > 0
              ? createElement('div', { className: 'kt-h-image-list' },
                  images.map(function (item) {
                    return createElement('div', { key: item.id, className: 'kt-h-image-thumb' },
                      createElement('img', { src: item.preview, alt: item.name, title: item.name }),
                      createElement('button', {
                        type: 'button',
                        className: 'kt-h-image-remove',
                        'aria-label': '移除图片 ' + item.name,
                        disabled: pending,
                        onClick: function () {
                          var next = imagesRef.current.filter(function (entry) { return entry.id !== item.id })
                          imagesRef.current = next
                          setImages(next)
                        },
                      }, '×'))
                  }))
              : null),

          error ? createElement(KtNotice, { kind: 'error', text: error, onDismiss: function () { setError(null) } }) : null
        )
      }
