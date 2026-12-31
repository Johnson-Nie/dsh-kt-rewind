      // ============================================================================
      // client/src/18-tool-status-pill.js — 底部 dock「工具现状」胶囊控制器
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 底部 dock「工具现状」胶囊控制器：查看本会话工具/MCP，收回误放行的 MCP。 ---
      function toolStatusCallOp(body, sessionId) {
        const op = Object.assign({}, body)
        if (sessionId !== undefined && sessionId !== null && sessionId !== '') op.sessionId = String(sessionId)
        return callTidy('tidyCall', [JSON.stringify(op)]).then(function (raw) {
          return parseTidyInner(raw)
        }, function (caught) {
          return { ok: false, error: formatRemoteError(caught) }
        })
      }

      function ToolStatusPill(props) {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
        const [open, setOpen] = useState(false)
        const [data, setData] = useState(null)
        const [busyKey, setBusyKey] = useState(null)
        const [err, setErr] = useState(null)
        const [pos, setPos] = useState(null)
        const [tab, setTab] = useState('mcp')
        const [toolQuery, setToolQuery] = useState('')
        const btnRef = useRef(null)
        const panelRef = useRef(null)
        const inflightRef = useRef(false)
        const sessionRef = useRef(sessionId)
        sessionRef.current = sessionId

        useEffect(function () {
          let cancelled = false
          let timer = null
          function scheduleNext() {
            if (cancelled) return
            timer = setTimeout(refresh, open ? 3500 : 8000)
          }
          function refresh() {
            if (cancelled || inflightRef.current) { scheduleNext(); return }
            inflightRef.current = true
            const reqSid = sessionId
            toolStatusCallOp({ op: 'toolStatusGet' }, reqSid).then(function (out) {
              inflightRef.current = false
              if (cancelled || reqSid !== sessionRef.current) return
              if (out.ok && out.data) setData(out.data)
              scheduleNext()
            }, function () {
              inflightRef.current = false
              scheduleNext()
            })
          }
          refresh()
          return function () {
            cancelled = true
            if (timer) clearTimeout(timer)
          }
        }, [sessionId, open])

        useEffect(function () {
          if (!open) return undefined
          function onDocDown(ev) {
            const t = ev.target
            if (btnRef.current && typeof btnRef.current.contains === 'function' && btnRef.current.contains(t)) return
            if (panelRef.current && typeof panelRef.current.contains === 'function' && panelRef.current.contains(t)) return
            setOpen(false)
          }
          function onKeyDown(ev) { if (ev.key === 'Escape') setOpen(false) }
          document.addEventListener('mousedown', onDocDown)
          document.addEventListener('keydown', onKeyDown)
          return function () {
            document.removeEventListener('mousedown', onDocDown)
            document.removeEventListener('keydown', onKeyDown)
          }
        }, [open])

        function runToolAction(toolName, enabled) {
          if (busyKey) return
          const key = 'tool:' + toolName
          setBusyKey(key)
          setErr(null)
          toolStatusCallOp({ op: 'toolStatusSetTool', tool: toolName, enabled: enabled }, sessionId).then(function (out) {
            setBusyKey(null)
            if (out.ok && out.data) { setData(out.data); setErr(null) }
            else setErr(out.error || '操作失败，请稍后重试')
          })
        }

        function toggleOpen() {
          if (open) { setOpen(false); return }
          try {
            const r = btnRef.current.getBoundingClientRect()
            const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
            const vh = typeof window !== 'undefined' ? window.innerHeight : 800
            const left = Math.max(12, Math.min(r.left, vw - 412))
            setPos({ left: left, bottom: Math.max(60, vh - r.top + 6) })
          } catch { setPos({ left: 12, bottom: 80 }) }
          setOpen(true)
          setErr(null)
          toolStatusCallOp({ op: 'toolStatusGet' }, sessionId).then(function (out) {
            if (out.ok && out.data) setData(out.data)
          })
        }

        function runAction(serverName, enabled) {
          if (busyKey) return
          const key = serverName + ':' + enabled
          setBusyKey(key)
          setErr(null)
          toolStatusCallOp({ op: 'toolStatusSetServer', server: serverName, enabled: enabled }, sessionId).then(function (out) {
            setBusyKey(null)
            if (out.ok && out.data) { setData(out.data); setErr(null) }
            else setErr(out.error || '操作失败，请稍后重试')
          })
        }

        // 正常态不占 dock 行（这一行归 ContextMeter），面板打开期间保持渲染。
        if (!open && !toolStatusPillVisible(data)) return null
        try {
          const info = toolStatusPillInfo(data)
          const dotColor = info.dotKind === 'error' ? 'var(--kt-r-danger, #d64545)' : info.dotKind === 'active' ? 'var(--kt-r-accent, #4c7ef3)' : 'var(--dsw-alias-label-quaternary, #9aa0a6)'
          const pillButton = createElement('button', {
            ref: btnRef,
            type: 'button',
            className: 'kt-tool-status-pill',
            'data-kt-tool-status': '',
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-label': info.title,
            title: info.title,
            onClick: toggleOpen,
            style: {
              // 固定单行 22px：与 DSH InputBar.module.css 给 dock 预留的读数行同高，
              // 出现异常时也不改变 composer 高度。
              boxSizing: 'border-box',
              height: '22px',
              lineHeight: '22px',
              borderRadius: 'var(--dsw-radius-sm, 6px)',
              color: 'var(--dsw-alias-label-tertiary, #8a8f98)',
              font: 'inherit',
              fontVariantNumeric: 'tabular-nums',
              whiteSpace: 'nowrap',
              background: open ? 'var(--dsw-alias-bg-hover, rgba(127,127,127,0.12))' : 'transparent',
              border: 'none',
              alignItems: 'center',
              gap: '5px',
              padding: '0 8px',
              display: 'inline-flex',
              cursor: 'pointer',
            },
          },
            createElement('span', { style: { display: 'inline-flex', alignItems: 'center' } }, ktIcon('sliders', 13)),
            createElement('span', null, info.label),
            createElement('span', { 'aria-hidden': 'true', style: { width: '6px', height: '6px', borderRadius: '50%', background: dotColor, display: 'inline-block', flex: 'none' } }),
          )

          if (!open || !pos) return pillButton

          const toneColor = function (tone) {
            if (tone === 'ok') return 'var(--kt-r-accent, #3aa76d)'
            if (tone === 'warn') return 'var(--kt-r-warn, #c98a1a)'
            if (tone === 'danger') return 'var(--kt-r-danger, #d64545)'
            return 'var(--dsw-alias-label-tertiary, #8a8f98)'
          }

          const rows = data && Array.isArray(data.servers) ? data.servers : []
          const listNodes = []
          rows.forEach(function (row) {
            const st = toolServerStatusText(row)
            const modeLabel = row.mode === 'auto' ? '按需' : row.mode === 'keep' ? '全局' : row.mode === 'ask' ? '确认' : row.mode === 'external' ? '外部' : ''
            const countText = row.activeForSession
              ? '可用 ' + (row.toolCount || 0) + ' / 共 ' + (row.knownToolCount || row.toolCount || 0) + ' 个工具'
              : (row.knownToolCount > 0 ? '共 ' + row.knownToolCount + ' 个工具' : '工具清单未加载')
            const meta = countText + (modeLabel ? ' · ' + modeLabel : '')
            const actions = []
            if (row.activeForSession || row.mountedStatus === 'mounting') {
              actions.push(createElement(KtBtn, {
                key: 'off', size: 'sm', variant: 'outline', disabled: busyKey !== null,
                title: '从当前对话收回该 MCP 的工具（可随时恢复）',
                onClick: function () { runAction(row.serverName, false) },
              }, busyKey === row.serverName + ':false' ? '处理中…' : '收回'))
            } else {
              actions.push(createElement(KtBtn, {
                key: 'on', size: 'sm', variant: 'ghost', disabled: busyKey !== null,
                title: '为当前对话开启该 MCP',
                onClick: function () { runAction(row.serverName, true) },
              }, busyKey === row.serverName + ':true' ? '处理中…' : '开启'))
            }
            listNodes.push(createElement('div', {
              key: row.serverName,
              'data-kt-tool-server': row.serverName,
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
                padding: '8px 0', borderBottom: '1px solid var(--kt-r-border, rgba(127,127,127,0.16))',
              },
            },
              createElement('div', { style: { minWidth: 0, flex: '1 1 auto' } },
                createElement('div', { style: { fontWeight: 500, color: 'var(--kt-r-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  row.displayName || row.serverName,
                  row.displayName && row.displayName !== row.serverName
                    ? createElement('span', { style: { fontWeight: 400, color: 'var(--dsw-alias-label-tertiary, #8a8f98)', marginLeft: '6px', fontSize: '11px' } }, row.serverName)
                    : null),
                createElement('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8a8f98)', marginTop: '2px' } }, meta),
                row.mountError
                  ? createElement('div', { style: { fontSize: '11px', color: 'var(--kt-r-danger, #d64545)', marginTop: '2px', wordBreak: 'break-all' } }, String(row.mountError).slice(0, 160))
                  : null),
              createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
                createElement('span', { style: { fontSize: '11px', color: toneColor(st.tone) } }, st.text),
                actions)))
          })

          const panel = createElement('div', {
            ref: panelRef,
            role: 'dialog',
            'aria-label': '对话工具现状',
            'data-kt-tool-status-panel': '',
            style: {
              position: 'fixed', left: pos.left + 'px', bottom: pos.bottom + 'px', width: '400px', maxWidth: 'calc(100vw - 24px)',
              maxHeight: 'min(520px, calc(100vh - 120px))', display: 'flex', flexDirection: 'column', zIndex: 1200,
              background: 'var(--kt-r-bg-card, #232326)', border: '1px solid var(--kt-r-border-strong, rgba(127,127,127,0.3))',
              borderRadius: '12px', boxShadow: 'var(--kt-r-pop-shadow, 0 10px 30px rgba(0,0,0,0.25))',
              padding: '12px', color: 'var(--kt-r-text)', fontSize: '12px', lineHeight: '18px',
            },
          },
            createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
              createElement('span', { style: { fontWeight: 600 } }, '对话工具现状'),
              createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                createElement('button', {
                  type: 'button', 'aria-label': '刷新工具状态', title: '刷新', onClick: function () {
                    toolStatusCallOp({ op: 'toolStatusGet' }, sessionId).then(function (out) { if (out.ok && out.data) setData(out.data) })
                  },
                  style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '3px 5px', borderRadius: '5px', display: 'inline-flex' },
                }, ktIcon('refresh', 13)),
                createElement('button', {
                  type: 'button', 'aria-label': '关闭工具现状面板', onClick: function () { setOpen(false) },
                  style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '3px 5px', borderRadius: '5px', fontSize: '14px', lineHeight: '14px' },
                }, '×'))),
            createElement('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8a8f98)', marginTop: '2px' } },
              data
                ? ('可见工具 ' + data.totalTools + ' 个 · MCP 可用 ' + data.mcpActiveCount + '/' + data.mcpTotalCount + ' 个 · 收回只影响当前对话')
                : '正在读取工具状态…'),
            err
              ? createElement('div', { role: 'alert', style: { marginTop: '8px', padding: '6px 8px', borderRadius: '7px', background: 'var(--kt-r-danger-bg, rgba(214,69,69,0.12))', color: 'var(--kt-r-danger, #d64545)', fontSize: '11px', display: 'flex', justifyContent: 'space-between', gap: '8px' } },
                  createElement('span', null, err),
                  createElement('button', { type: 'button', onClick: function () { setErr(null) }, style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '11px' } }, '知道了'))
              : null,
            createElement('div', {
              role: 'tablist', 'aria-label': '工具现状分类',
              style: { display: 'flex', gap: '4px', marginTop: '10px', padding: '2px', borderRadius: '8px', background: 'var(--kt-r-bg-well, rgba(127,127,127,0.1))' },
            },
              [['mcp', 'MCP' + (data ? ' (' + (data.mcpTotalCount || 0) + ')' : '')], ['tools', '工具' + (data ? ' (' + (data.nonMcpToolCount || 0) + ')' : '')]].map(function (pair) {
                const activeTab = tab === pair[0]
                return createElement('button', {
                  key: pair[0], type: 'button', role: 'tab', 'aria-selected': activeTab,
                  onClick: function () { setTab(pair[0]) },
                  style: {
                    flex: '1 1 0', border: 'none', cursor: 'pointer', padding: '4px 8px', borderRadius: '6px', fontSize: '12px', fontWeight: activeTab ? 600 : 400,
                    background: activeTab ? 'var(--kt-r-bg-card, #232326)' : 'transparent',
                    color: activeTab ? 'var(--kt-r-text)' : 'var(--dsw-alias-label-tertiary, #8a8f98)',
                    boxShadow: activeTab ? '0 1px 3px rgba(0,0,0,0.2)' : 'none',
                  },
                }, pair[1])
              })),
            tab === 'mcp'
              ? createElement('div', { style: { overflowY: 'auto', marginTop: '6px' } },
                  rows.length === 0 ? createElement('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8a8f98)', padding: '14px 0', textAlign: 'center' } }, data ? '当前配置中没有 MCP 服务器' : '加载中…') : listNodes)
              : createElement('div', { style: { display: 'flex', flexDirection: 'column', marginTop: '8px', minHeight: 0 } },
                  createElement('input', {
                    type: 'text', value: toolQuery, placeholder: '搜索工具名或描述', 'aria-label': '搜索工具',
                    onChange: function (ev) { setToolQuery(ev.target.value) },
                    style: {
                      boxSizing: 'border-box', width: '100%', padding: '5px 8px', fontSize: '12px', borderRadius: '7px',
                      border: '1px solid var(--kt-r-border-strong, rgba(127,127,127,0.3))', background: 'var(--kt-r-bg-well, rgba(127,127,127,0.08))',
                      color: 'var(--kt-r-text)', outline: 'none',
                    },
                  }),
                  createElement('div', { style: { overflowY: 'auto', marginTop: '4px' } },
                    (function () {
                      const allTools = data && Array.isArray(data.tools) ? data.tools : []
                      const filtered = filterToolList(allTools, toolQuery)
                      if (filtered.length === 0) {
                        return createElement('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8a8f98)', padding: '14px 0', textAlign: 'center' } }, data ? (allTools.length === 0 ? '未获取到工具列表' : '没有匹配的工具') : '加载中…')
                      }
                      return filtered.map(function (item) {
                        const itemKey = 'tool:' + item.name
                        return createElement('div', {
                          key: item.name,
                          'data-kt-tool-item': item.name,
                          style: {
                            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
                            padding: '7px 0', borderBottom: '1px solid var(--kt-r-border, rgba(127,127,127,0.14))',
                          },
                        },
                          createElement('div', { style: { minWidth: 0, flex: '1 1 auto' } },
                            createElement('div', { style: { fontWeight: 500, fontSize: '12px', color: item.enabled ? 'var(--kt-r-text)' : 'var(--dsw-alias-label-tertiary, #8a8f98)' } }, item.name),
                            item.description ? createElement('div', {
                              style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8a8f98)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '255px' },
                              title: item.description,
                            }, item.description) : null),
                          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
                            createElement('span', { style: { fontSize: '11px', color: item.enabled ? toneColor('ok') : toneColor('muted') } }, item.enabled ? '可用' : '已禁用'),
                            createElement(KtBtn, {
                              size: 'sm', variant: item.enabled ? 'outline' : 'ghost', disabled: busyKey !== null,
                              title: item.enabled ? '仅在本会话禁用该工具（可随时恢复）' : '恢复本会话使用此工具',
                              onClick: function () { runToolAction(item.name, !item.enabled) },
                            }, busyKey === itemKey ? '…' : (item.enabled ? '禁用' : '启用'))))
                      })
                    })())))

          return createElement('span', { style: { display: 'contents' } },
            pillButton,
            createPortal && typeof document !== 'undefined' && document.body ? createPortal(panel, document.body) : panel)
        } catch (error) {
          // 渲染异常时宁可不渲染：别把 DSH 的 dock 行（含上下文环形表）一起拖垮。
          try { console.warn('[kt-rewind] tool status pill render failed:', error) } catch { /* noop */ }
          return null
        }
      }
