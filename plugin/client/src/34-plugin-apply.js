      // ============================================================================
      // client/src/34-plugin-apply.js — 插件本体：Cordis apply、插槽注册与导出
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 插件本体。 ---
      var name = PACKAGE
      var inject = ['slots', 'remote', 'sessions', 'uiConversation', 'conversation', 'uiWorkspace']

      async function apply(ctx) {
        function openSessionById(id) {
          try {
            if (ctx.uiWorkspace && typeof ctx.uiWorkspace.openSession === 'function') {
              ctx.uiWorkspace.openSession(id)
              return true
            }
          } catch (error) {
            showToast('error', '打开新会话失败：' + formatRemoteError(error))
            return false
          }
          showToast('warn', '已创建新会话，请在侧栏打开')
          return false
        }
        runtime._openSession = openSessionById
        runtime._sessions = ctx.sessions || null
        runtime._activeSessionId = runtime._activeSessionId || ''

        runtime._startSessionWithDraft = function (prompt) {
          try {
            if (ctx.uiWorkspace && typeof ctx.uiWorkspace.startSession === 'function') {
              ctx.uiWorkspace.startSession(undefined, { prompt: prompt, whenDraftExists: 'replace' })
              return true
            }
          } catch (error) {
            showToast('error', '新建对话失败：' + formatRemoteError(error))
            return false
          }
          showToast('warn', '当前宿主不支持直接新建对话，请手动新建对话后粘贴规则说明')
          return false
        }

        ctx.effect(function () { return installStyles() }, 'kt-rewind: stylesheet')

        // 分隔条 + 压缩交接文档 Definition / keyed 渲染器（不依赖 remote，宿主缺失时仍可展示）。
        ctx.effect(function () {
          var disposeMarker = ctx.uiConversation.events.register(createMarkerDefinition())
          var disposeCompact = ctx.uiConversation.events.register(createCompactDocDefinition())
          return function () {
            try { disposeCompact() } catch { /* noop */ }
            try { disposeMarker() } catch { /* noop */ }
          }
        }, 'kt-rewind: conversation node definitions')
        ctx.slots.inject('conversation.chat.node', function () {
          var disposeMarkerView = ctx.slots.register({
            name: 'conversation.chat.node',
            key: MARKER_KIND,
          }, RewindMarkerNodeView)
          var disposeCompactView = ctx.slots.register({
            name: 'conversation.chat.node',
            key: COMPACT_KIND,
          }, CompactDocNodeView)
          return function () {
            try { disposeCompactView() } catch { /* noop */ }
            try { disposeMarkerView() } catch { /* noop */ }
          }
        })

        // 旧行隐藏宿主：常驻 composer overlay，负责注入 style 与 DOM 自检。
        ctx.slots.inject('conversation.input.overlay', function () {
          return ctx.slots.register({
            name: 'conversation.input.overlay',
            id: 'kt-rewind-visibility',
            order: 40,
            inject: function () { return { openSession: openSessionById } },
          }, VisibilityHost)
        })
        ctx.slots.inject('conversation.composer.dock', function () {
          var disposeCompactStatus = ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'kt-compact-status',
            order: 4,
            inject: function (sessionId) { return { sessionId: sessionId ? String(sessionId) : '' } },
          }, CompactStatusLine)
          var disposeToolStatus = ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'kt-tool-status',
            order: 5,
            inject: function (sessionId) { var sid = sessionId ? String(sessionId) : ''; if (sid) runtime._activeSessionId = sid; return { sessionId: sid } },
          }, ToolStatusPill)
          return function () {
            try { disposeToolStatus() } catch { /* noop */ }
            try { disposeCompactStatus() } catch { /* noop */ }
          }
        })

        var mounted = false
        try {
          await ctx.remote.$mount({ package: PACKAGE, descriptors: REWIND_INVOCATIONS })
          mounted = true
        } catch (error) {
          console.error('[kt-rewind] remote mount failed:', error)
        }
        if (!mounted) return

        ctx.inject(['remote.ktRewind'], function (scope) {
          function call(method, args) {
            return Promise.resolve().then(function () {
              var remote = scope.remote.ktRewind
              if (!remote || typeof remote[method] !== 'function') throw new Error('remote.ktRewind.' + method + ' 不可用')
              return remote[method].apply(remote, args)
            })
          }
          runtime.call = call
          try {
            if (scope && typeof scope.effect === 'function') {
              scope.effect(function () {
                return function () { if (runtime.call === call) runtime.call = null }
              }, 'kt-rewind.remote-call-cleanup')
            }
          } catch { /* noop */ }
          function makeInject(sessionId, variant) {
            return {
              variant: variant,
              rewindTo: function (seq) { return call('rewindTo', [sessionId, seq]) },
              retryTurn: function (seq) { return call('retryTurn', [sessionId, seq]) },
              deleteMessage: function (seq) { return call('deleteMessage', [sessionId, seq]) },
              deleteTurn: function (seq) { return call('deleteTurn', [sessionId, seq]) },
              withdrawMessage: function (seq) { return call('withdrawMessage', [sessionId, seq]) },
              refillDraft: function (text) { return refillDraft(ctx, sessionId, text) },
            }
          }
          scope.slots.inject('conversation.chat.user-actions', function () {
            return scope.slots.register({
              name: 'conversation.chat.user-actions',
              id: 'kt-rewind',
              order: 30,
              inject: function (sessionId) { return makeInject(sessionId, 'user') },
            }, MessageActions)
          })
          scope.slots.inject('conversation.chat.assistant-actions', function () {
            return scope.slots.register({
              name: 'conversation.chat.assistant-actions',
              id: 'kt-rewind',
              order: 30,
              inject: function (sessionId) { return makeInject(sessionId, 'assistant') },
            }, MessageActions)
          })

          // 侧栏会话右键菜单：交接 / 保护 / 立即归档 / 移入回收站。
          scope.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return scope.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'kt-rewind-handoff',
              order: 500,
            }, HandoffMenuItem)
          })
          scope.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return scope.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'kt-rewind-protect',
              order: 510,
            }, ProtectMenuItem)
          })
          scope.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return scope.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'kt-rewind-archive',
              order: 520,
            }, ArchiveMenuItem)
          })
          scope.slots.inject('sidebar.workspaces.session.menu.item', function () {
            return scope.slots.register({
              name: 'sidebar.workspaces.session.menu.item',
              id: 'kt-rewind-trash',
              order: 530,
            }, TrashMenuItem)
          })

          // 设置页「对话整理」标签页（策略 + 待处理预览 + 回收站 + 审计）。
          scope.slots.inject('settings.section', function () {
            return scope.slots.register({
              name: 'settings.section',
              id: 'kt-rewind-tidy',
              order: 30,
              label: function () { return '对话整理' },
            }, TidySettingsSection)
          })
        })
      }

      exports.name = name
      exports.inject = inject
      exports.apply = apply
      return module.exports
    },
  })
