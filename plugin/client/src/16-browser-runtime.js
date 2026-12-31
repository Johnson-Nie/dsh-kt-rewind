      // ============================================================================
      // client/src/16-browser-runtime.js — 全局弹框 store、runtime 与 tidy / contextGuard 远程调用
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 全局弹框 store（右键菜单/设置页触发；第一个挂载的 host 渲染）---
      var globalDialogState = null
      var globalDialogListeners = new Set()
      var dialogHosts = []
      function subscribeGlobalDialog(listener) {
        globalDialogListeners.add(listener)
        return function () { globalDialogListeners.delete(listener) }
      }
      function getGlobalDialog() { return globalDialogState }
      function setGlobalDialog(next) {
        globalDialogState = next
        globalDialogListeners.forEach(function (listener) { try { listener() } catch { /* noop */ } })
      }
      function openGlobalDialog(state) { setGlobalDialog(state) }
      function closeGlobalDialog() { setGlobalDialog(null) }
      function useGlobalDialog() {
        if (typeof useSyncExternalStore === 'function') return useSyncExternalStore(subscribeGlobalDialog, getGlobalDialog, getGlobalDialog)
        var pair = useState(getGlobalDialog())
        useEffect(function () { return subscribeGlobalDialog(function () { pair[1](getGlobalDialog()) }) }, [])
        return pair[0]
      }

      var runtime = {
        call: null,
        _openSession: null,
        _startSessionWithDraft: null,
        openSession: function (id) { if (typeof runtime._openSession === 'function') return runtime._openSession(id) },
        startSessionWithDraft: function (prompt) {
          if (typeof runtime._startSessionWithDraft !== 'function') {
            showToast('warn', '当前宿主不支持直接新建对话，请手动新建对话后粘贴规则说明')
            return false
          }
          return runtime._startSessionWithDraft(prompt)
        },
      }

      function dismissMenu(menuPair) {
        if (menuPair && typeof menuPair[1] === 'function') menuPair[1](false)
      }

      /** 取远端 tidyCall 返回的 {ok, json} 并解析内层 JSON。 */
      function parseTidyInner(raw) {
        var outcome = normalizeRemoteOutcome(raw)
        if (!outcome.ok) return { ok: false, error: outcome.error }
        var value = outcome.value || {}
        if (value.ok === false) return { ok: false, error: value.error || '操作失败' }
        if (typeof value.json === 'string') {
          try { return { ok: true, data: JSON.parse(value.json) } } catch { return { ok: false, error: '响应 JSON 解析失败' } }
        }
        return { ok: true, data: {} }
      }

      function waitForRuntimeCall(timeoutMs) {
        if (typeof runtime.call === 'function') return Promise.resolve(runtime.call)
        var limit = typeof timeoutMs === 'number' ? timeoutMs : 12000
        var started = Date.now()
        return new Promise(function (resolve, reject) {
          function tick() {
            if (typeof runtime.call === 'function') { resolve(runtime.call); return }
            if (Date.now() - started >= limit) { reject(new Error('远程服务尚未就绪，请稍后再试')); return }
            setTimeout(tick, 150)
          }
          setTimeout(tick, 150)
        })
      }

      function callTidy(method, args) {
        return waitForRuntimeCall(12000).then(function (fn) {
          return Promise.resolve().then(function () { return fn(method, args) })
        })
      }

      function contextGuardGetSnapshot(sessionId) {
        var payload = { op: 'contextGuardGet' }
        if (sessionId !== undefined && sessionId !== null && sessionId !== '') payload.sessionId = String(sessionId)
        return callTidy('tidyCall', [JSON.stringify(payload)]).then(function (raw) {
          return parseTidyInner(raw)
        }, function (caught) {
          return { ok: false, error: formatRemoteError(caught) }
        })
      }

      function contextGuardActionSnapshot(actionBody, sessionId) {
        var body = Object.assign({}, actionBody, { op: 'contextGuardAction' })
        if (sessionId !== undefined && sessionId !== null && sessionId !== '') body.sessionId = String(sessionId)
        return callTidy('tidyCall', [JSON.stringify(body)]).then(function (raw) {
          return parseTidyInner(raw)
        }, function (caught) {
          return { ok: false, error: formatRemoteError(caught) }
        })
      }
