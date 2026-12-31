      // ============================================================================
      // client/src/26-context-guard-settings.js — 上下文守护设置面板（服务器卡片与阈值表单）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      function ContextGuardServerCard(props) {
        var s = props.server
        var triggers = Array.isArray(s.triggers) ? s.triggers : []
        var triggersKey = triggers.join(',')
        var draftPair = useState(triggersKey)
        var triggersDraft = draftPair[0]
        var setTriggersDraft = draftPair[1]
        useEffect(function () { setTriggersDraft(triggersKey) }, [triggersKey])

        var mode = s.mode === 'keep' || s.mode === 'auto' ? s.mode : 'ask'
        var modeLabel = mode === 'keep' ? '全局每次加载' : mode === 'auto' ? '按需自动加载' : '待确认'
        var badgeTone = mode === 'auto' ? 'accent' : mode === 'keep' ? 'good' : 'warn'
        var disabled = props.anyBusy === true
        var unloadedAuto = s.mode === 'auto' && !s.activeForSession
        var toolText = (Number(s.toolCount) || 0) + ' 个工具 · 约 ' + formatTokenCount(s.estimatedTokens) + ' token'
        if (unloadedAuto) {
          toolText = '当前未加载（不占上下文）'
          if (Number(s.knownToolCount) > 0) {
            toolText += ' · 挂载后约 ' + Number(s.knownToolCount) + ' 个工具'
          } else if (Number(s.estimatedTokens) > 0) {
            toolText += ' · 约 ' + formatTokenCount(s.estimatedTokens) + ' token'
          }
        }
        var subText = toolText
          + (s.source ? ' · 来源：' + s.source : '')
          + (s.managedInPatch === true && !unloadedAuto ? ' · 已从全局撤下托管' : '')
        var mountedCount = Number(s.mountedSessionsCount)
        var subtitle = isFinite(mountedCount) && mountedCount > 0
          ? [subText + ' ', createElement('span', { key: 'mounted-badge', className: 'kt-r-badge kt-r-badge-accent' }, Math.floor(mountedCount) + ' 个对话挂载中')]
          : subText
        var runtimeOnly = s.canManage === false || (!s.hasStoredConfig && s.source === '运行时挂载')

        function saveTriggers() {
          var next = parseContextGuardTriggers(triggersDraft)
          var cur = triggers.map(function (t) { return String(t).toLowerCase() })
          if (next.join(',') !== cur.join(',')) {
            props.onAction(s.serverName + ':triggers', { action: 'setTriggers', server: s.serverName, triggers: next })
          }
        }

        return createElement(KtCard, {
          title: s.displayName || s.serverName,
          subtitle: subtitle,
          icon: 'layers',
          iconTone: mode === 'auto' ? 'accent' : mode === 'ask' ? 'warn' : 'neutral',
          right: createElement(KtBadge, { tone: badgeTone }, modeLabel),
        },
          createElement('div', { className: 'kt-r-chip-row', role: 'group', 'aria-label': (s.displayName || s.serverName) + ' 加载方式', style: { flexWrap: 'wrap' } },
            createElement(KtBtn, {
              size: 'sm', variant: mode === 'keep' ? 'primary' : 'outline', disabled: disabled,
              'data-kt-cg-mode': 'keep',
              onClick: function () { if (mode !== 'keep') props.onAction(s.serverName + ':keep', { action: 'setMode', server: s.serverName, mode: 'keep' }) },
            }, '全局每次加载'),
            createElement(KtBtn, {
              size: 'sm', variant: mode === 'auto' ? 'primary' : 'outline', disabled: disabled || s.canManage === false,
              'data-kt-cg-mode': 'auto',
              onClick: function () { if (mode !== 'auto' && s.canManage !== false) props.onAction(s.serverName + ':auto', { action: 'setMode', server: s.serverName, mode: 'auto' }) },
            }, '按需自动加载（推荐）'),
            createElement(KtBtn, {
              size: 'sm', variant: mode === 'ask' ? 'primary' : 'outline', disabled: disabled,
              'data-kt-cg-mode': 'ask',
              onClick: function () { if (mode !== 'ask') props.onAction(s.serverName + ':ask', { action: 'setMode', server: s.serverName, mode: 'ask' }) },
            }, '待确认')),
          runtimeOnly
            ? createElement('div', { className: 'kt-r-switch-desc' }, '由其它插件运行时挂载，需在来源插件中管理')
            : null,
          mode === 'auto' ? createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 } },
            createElement('label', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '触发关键词（逗号分隔）'),
            createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              createElement('input', {
                type: 'text',
                className: 'kt-r-input',
                style: { flex: '1 1 200px', minWidth: 0 },
                value: triggersDraft,
                disabled: disabled,
                placeholder: '如 figma, figma.com',
                'aria-label': (s.displayName || s.serverName) + ' 触发关键词',
                onChange: function (e) { setTriggersDraft(e && e.target ? String(e.target.value) : '') },
                onBlur: saveTriggers,
                onKeyDown: function (e) {
                  if (e.key === 'Enter' && e.target && typeof e.target.blur === 'function') e.target.blur()
                },
              }),
              createElement(KtBtn, { size: 'sm', variant: 'outline', disabled: disabled, onClick: saveTriggers }, '保存触发词')),
            createElement('div', { className: 'kt-r-switch-desc' },
              '平时不启动连接、不注册工具；提到触发词或模型调用加载工具时，只挂进当前对话。对话结束或闲置超时自动断开。')) : null)
      }

      function ContextGuardSettingsPanel(props) {
        var data = props.data
        var busyPair = useState(null)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var errPair = useState(null)
        var err = errPair[0]
        var setErr = errPair[1]

        function applyGet() {
          return contextGuardGetSnapshot().then(function (out) {
            if (out.ok && out.data && typeof out.data === 'object') {
              props.onData(out.data)
              return true
            }
            setErr(out.error || '读取上下文守护配置失败')
            return false
          })
        }

        useEffect(function () {
          var cancelled = false
          void contextGuardGetSnapshot().then(function (out) {
            if (cancelled) return
            if (out.ok && out.data && typeof out.data === 'object') props.onData(out.data)
            else setErr(out.error || '读取上下文守护配置失败')
          })
          return function () { cancelled = true }
        }, [props.onData])

        function runGuardAction(key, body, okText) {
          if (busy) return
          setBusy(key)
          setErr(null)
          void contextGuardActionSnapshot(body).then(function (out) {
            setBusy(null)
            if (out.ok && out.data && typeof out.data === 'object') {
              props.onData(out.data)
              if (okText && typeof props.notify === 'function') props.notify(okText, { kind: 'ok' })
            } else {
              setErr(out.error || '保存失败，请稍后重试')
            }
          })
        }

        if (!data) {
          return createElement('div', { className: 'kt-r-panel', 'data-kt-cg-panel': '' },
            err ? createElement(KtNotice, { kind: 'error', text: err, onDismiss: function () { setErr(null) } }) : null,
            createElement(KtCard, { title: '上下文守护', icon: 'shield' },
              createElement('p', { className: 'kt-r-card-sub', style: { margin: 0 } }, err ? '暂时无法读取配置。' : '正在读取上下文守护配置…'),
              createElement('div', null,
                createElement(KtBtn, { size: 'sm', variant: 'outline', onClick: function () { setErr(null); void applyGet() } }, '重新加载'))))
        }

        var servers = Array.isArray(data.servers) ? data.servers : []
        var defaultMode = data.defaultMode === 'keep' || data.defaultMode === 'ask' ? data.defaultMode : 'auto'
        return createElement('div', { className: 'kt-r-panel', 'data-kt-cg-panel': '' },
          err ? createElement(KtNotice, { kind: 'error', text: err, onDismiss: function () { setErr(null) } }) : null,
          createElement(KtCard, {
            title: '上下文守护',
            subtitle: '把重型全局 MCP 撤下全局加载，平时不连接、不占工具列表；用到时才挂进当前对话',
            icon: 'shield',
            iconTone: data.enabled !== false ? 'accent' : 'neutral',
          },
            createElement(KtSwitchRow, {
              label: '上下文守护总开关',
              description: '关闭后不再自动收编全局 MCP 或挂载按需工具',
              checked: data.enabled !== false,
              disabled: busy !== null,
              fieldKey: 'cg-enabled',
              onChange: function (next) { runGuardAction('settings:enabled', { action: 'setSettings', enabled: next }, '已保存总开关') },
            }),
            createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' } },
              createElement('div', { style: { minWidth: 0 } },
                createElement('div', { className: 'kt-r-switch-title' }, '默认行为'),
                createElement('div', { className: 'kt-r-switch-desc' }, '未单独改过的 MCP 按此处理')),
              createElement('div', { role: 'group', 'aria-label': '默认行为', style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none', flexWrap: 'wrap' } },
                [
                  { value: 'auto', label: '按需自动加载（默认）' },
                  { value: 'keep', label: '每次全局加载' },
                  { value: 'ask', label: '询问后再定' },
                ].map(function (opt) {
                  var selected = defaultMode === opt.value
                  return createElement(KtBtn, {
                    key: opt.value,
                    size: 'sm',
                    variant: selected ? 'primary' : 'outline',
                    disabled: busy !== null || selected,
                    'aria-pressed': selected,
                    'data-kt-cg-default-mode': opt.value,
                    onClick: function () {
                      if (defaultMode !== opt.value) runGuardAction('settings:defaultMode', { action: 'setSettings', defaultMode: opt.value }, '已保存默认行为')
                    },
                  }, opt.label)
                }))),
            createElement(KtSwitchRow, {
              label: '在对话中询问全局挂载是否正常',
              description: '在输入框上方显示轻量确认条，不阻塞输入',
              checked: data.askOnSession !== false,
              disabled: busy !== null,
              fieldKey: 'cg-ask-on-session',
              onChange: function (next) { runGuardAction('settings:ask', { action: 'setSettings', askOnSession: next }, '已保存提示设置') },
            }),
            createElement(ContextGuardMinToolsRow, {
              value: data.minTools,
              disabled: busy !== null,
              onSave: function (n) { runGuardAction('settings:minTools', { action: 'setSettings', minTools: n }, '已保存工具数阈值') },
            }),
            createElement(ContextGuardIdleUnloadRow, {
              value: data.idleUnloadMinutes,
              disabled: busy !== null,
              onSave: function (n) { runGuardAction('settings:idleUnloadMinutes', { action: 'setSettings', idleUnloadMinutes: n }, '已保存闲置卸载设置') },
            })),
          servers.length === 0
            ? createElement(KtCard, { title: '未检测到全局 MCP 服务' },
                createElement('p', { className: 'kt-r-card-sub', style: { margin: 0 } }, '当前没有扫描到需要管理的全局挂载 MCP 服务。'))
            : servers.map(function (s) {
                return createElement(ContextGuardServerCard, {
                  key: s.serverName,
                  server: s,
                  anyBusy: busy !== null,
                  onAction: function (key, body) { runGuardAction(key, body, '已更新「' + (s.displayName || s.serverName) + '」配置') },
                })
              }))
      }
