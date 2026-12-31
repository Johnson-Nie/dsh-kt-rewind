  // ============================================================================
  // client/src/09-browser-bootstrap.js — 浏览器半引导：ModuleLoader 入口、React 读取与 domSupport store
  // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
  // ============================================================================

  // ---------------------------------------------------------------------------
  // 浏览器半：React UI + Cordis 插件。
  // ---------------------------------------------------------------------------

  window.__ModuleLoader__.load({
    id: PACKAGE,
    factory: function (require) {
      var module = { exports: {} }
      var exports = module.exports
      var react = require('react')
      var ReactDOM = null
      try { ReactDOM = require('react-dom') } catch { ReactDOM = null }

      var createElement = react.createElement
      var useState = react.useState
      var useEffect = react.useEffect
      var useLayoutEffect = react.useLayoutEffect || useEffect
      var useMemo = react.useMemo
      var useRef = react.useRef
      var useSyncExternalStore = react.useSyncExternalStore
      var createPortal = ReactDOM && typeof ReactDOM.createPortal === 'function' ? ReactDOM.createPortal : null
      var uiPrimitives = null
      try { uiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client') } catch { uiPrimitives = null }

      var EMPTY_NODES = []

      // --- 旧行隐藏能力自检（模块级 store，overlay 与消息动作共享）。---
      var domSupport = (function () {
        var state = 'unknown' // 'unknown' | 'ok' | 'missing'
        var listeners = new Set()
        return {
          get: function () { return state },
          set: function (next) {
            if (next === state) return
            state = next
            listeners.forEach(function (listener) {
              try { listener() } catch { /* noop */ }
            })
          },
          subscribe: function (listener) {
            listeners.add(listener)
            return function () { listeners.delete(listener) }
          },
        }
      })()

      function useDomSupport() {
        if (typeof useSyncExternalStore === 'function') {
          return useSyncExternalStore(domSupport.subscribe, domSupport.get, domSupport.get)
        }
        var pair = useState(domSupport.get())
        useEffect(function () { return domSupport.subscribe(function () { pair[1](domSupport.get()) }) }, [])
        return pair[0]
      }
