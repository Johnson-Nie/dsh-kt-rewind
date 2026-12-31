      // ============================================================================
      // client/src/12-styles-handoff-feedback.js — 交接弹窗样式、样式注入、toast 与输入框回填
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      var HANDOFF_STYLES = [
        '.kt-h-source-card { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border-radius: 12px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); }',
        '.kt-h-source-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
        '.kt-h-source-kicker { font-size: 11px; color: var(--kt-r-text-muted); line-height: 15px; }',
        '.kt-h-source-title { font-size: 13px; font-weight: 600; color: var(--kt-r-text-strong); line-height: 19px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.kt-h-field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }',
        '.kt-h-label-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; }',
        '.kt-h-label-meta { font-size: 11px; color: var(--kt-r-text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 58%; font-variant-numeric: tabular-nums; }',
        '.kt-h-helper { font-size: 11.5px; line-height: 17px; color: var(--kt-r-text-muted); text-wrap: pretty; }',
        '.kt-h-shortcut-hint { margin-right: auto; font-size: 11px; color: var(--kt-r-text-dim); white-space: nowrap; }',
        '.kt-h-select-wrap { position: relative; min-width: 0; width: 100%; }',
        '.kt-h-select-btn { appearance: none; width: 100%; min-height: 40px; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 12px; border-radius: 10px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); font: inherit; cursor: pointer; text-align: left; transition: border-color 160ms ease, box-shadow 160ms ease, transform 220ms var(--kt-r-spring); touch-action: manipulation; -webkit-tap-highlight-color: transparent; }',
        '.kt-h-select-btn:active:not(:disabled) { transform: scale(0.985); }',
        '.kt-h-select-btn:disabled { opacity: 0.55; cursor: default; }',
        '.kt-h-select-btn[aria-expanded="true"] { border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-h-select-btn:focus-visible { outline: 2px solid var(--kt-r-accent); outline-offset: 2px; }',
        '.kt-h-select-main { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 500; color: var(--kt-r-text-strong); }',
        '.kt-h-select-right { display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; max-width: 52%; }',
        '.kt-h-select-sub { font-size: 11px; color: var(--kt-r-text-muted); font-family: var(--ds-font-family-code, ui-monospace, monospace); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.kt-h-chev { display: inline-flex; color: var(--kt-r-text-muted); transition: transform 240ms var(--kt-r-spring), color 160ms ease; flex: none; }',
        '.kt-h-chev.is-open { transform: rotate(180deg); color: var(--kt-r-accent-text); }',
        '.kt-h-menu { position: fixed; z-index: 1105; padding: 5px; border-radius: 12px; background: var(--kt-r-bg-card); border: 1px solid var(--kt-r-border-strong); box-shadow: var(--kt-r-pop-shadow); overflow-y: auto; overscroll-behavior: contain; animation: kt-h-menu-in 170ms var(--kt-r-ease-out); }',
        '@keyframes kt-h-menu-in { from { opacity: 0; transform: scale(0.96) translateY(var(--kt-h-menu-shift, -6px)); } to { opacity: 1; transform: scale(1) translateY(0); } }',
        '.kt-h-list { margin: 0; padding: 0; list-style: none; }',
        '.kt-h-menu-group { padding: 8px 9px 4px; font-size: 11px; font-weight: 600; color: var(--kt-r-text-muted); line-height: 16px; }',
        '.kt-h-menu-group:not(:first-child) { border-top: 0.5px solid var(--kt-r-border); margin-top: 4px; padding-top: 9px; }',
        '.kt-h-opt { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 34px; padding: 6px 9px; border-radius: 8px; cursor: pointer; transition: background-color 120ms ease; }',
        '.kt-h-opt[data-active="true"] { background: var(--kt-r-bg-hover); }',
        '.kt-h-opt[data-selected="true"] { background: var(--kt-r-accent-soft); }',
        '.kt-h-opt[data-selected="true"][data-active="true"] { background: var(--kt-r-accent-soft); }',
        '.kt-h-opt-text { display: flex; align-items: baseline; gap: 8px; min-width: 0; flex: 1; }',
        '.kt-h-opt-label { font-size: 12.5px; font-weight: 500; line-height: 18px; color: var(--kt-r-text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.kt-h-opt[data-selected="true"] .kt-h-opt-label { color: var(--kt-r-accent-text); font-weight: 600; }',
        '.kt-h-opt-sub { font-size: 11px; color: var(--kt-r-text-muted); font-family: var(--ds-font-family-code, ui-monospace, monospace); flex: none; }',
        '.kt-h-opt-right { display: flex; align-items: center; gap: 6px; flex: none; }',
        '.kt-h-opt-check { color: var(--kt-r-accent-text); display: inline-flex; }',
        '.kt-h-efforts { display: flex; flex-wrap: wrap; gap: 7px; }',
        '.kt-h-eff-chip { height: 30px; padding: 0 12px; font-size: 12.5px; }',
        '.kt-h-suggest-row { display: flex; flex-wrap: wrap; gap: 6px; }',
        '.kt-h-suggest-chip { height: 24px; font-size: 11px; padding: 0 8px; background: transparent; }',
        '.kt-h-focus-textarea { width: 100%; min-height: 88px; box-sizing: border-box; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); font-family: var(--dsw-font-family, inherit); font-size: 13px; line-height: 1.55; resize: vertical; transition: border-color 160ms ease, box-shadow 160ms ease; }',
        '.kt-h-focus-textarea:focus { outline: none; border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-h-image-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; flex-wrap: wrap; }',
        '.kt-h-image-list { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }',
        '.kt-h-image-thumb { position: relative; width: 56px; height: 56px; border-radius: 8px; overflow: hidden; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); }',
        '.kt-h-image-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }',
        '.kt-h-image-remove { position: absolute; top: 2px; right: 2px; width: 18px; height: 18px; border-radius: 50%; border: none; background: rgba(0,0,0,0.62); color: #fff; font-size: 12px; line-height: 18px; padding: 0; cursor: pointer; display: flex; align-items: center; justify-content: center; }',
        '.kt-h-image-remove:disabled { cursor: default; opacity: 0.6; }',
        '.kt-h-image-drop-active .kt-h-focus-textarea { border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '@media (hover: hover) and (pointer: fine) {',
        '  .kt-h-select-btn:hover:not(:disabled) { border-color: var(--kt-r-accent-border); }',
        '}',
      ].join('\n')

      function installStyles() {
        if (typeof document === 'undefined' || !document.head) return function () {}
        var existing = document.querySelector('style[data-kt-rewind-style]')
        if (existing) existing.remove()
        var style = document.createElement('style')
        style.setAttribute('data-kt-rewind-style', '')
        style.textContent = STYLES + '\n' + HANDOFF_STYLES + '\n' + SQUAD_STYLES.join('\n')
        document.head.appendChild(style)
        return function () { if (style.parentNode) style.parentNode.removeChild(style) }
      }

      // --- 轻量 toast（独立于 React 树，行被隐藏后反馈仍可见）。---
      var toastEl = null
      var toastTimer = null
      function showToast(kind, text) {
        if (typeof document === 'undefined' || !document.body) return
        if (!toastEl || !toastEl.isConnected) {
          toastEl = document.createElement('div')
          toastEl.setAttribute('data-kt-rewind-toast', '')
          toastEl.setAttribute('role', 'status')
          toastEl.setAttribute('aria-live', 'polite')
          document.body.appendChild(toastEl)
        }
        toastEl.setAttribute('data-kind', kind)
        toastEl.textContent = text
        var background = kind === 'error' ? '#b42318' : kind === 'warn' ? '#8a5a00' : '#1f2937'
        toastEl.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483001;'
          + 'max-width:min(560px,80vw);padding:8px 14px;border-radius:8px;font-size:13px;line-height:1.5;'
          + 'box-shadow:0 4px 16px rgba(0,0,0,0.18);pointer-events:none;background:' + background + ';color:#fff;'
        if (toastTimer) clearTimeout(toastTimer)
        toastTimer = setTimeout(function () {
          if (toastEl) { toastEl.remove(); toastEl = null }
        }, kind === 'error' ? 6000 : 3500)
      }

      // --- 输入框回填：SessionInput.setDraft（不提交）。---
      function refillDraft(rootCtx, sessionId, text) {
        try {
          var scope = rootCtx.sessions && typeof rootCtx.sessions.scope === 'function'
            ? rootCtx.sessions.scope(sessionId)
            : undefined
          if (!scope) return { ok: false, error: '会话作用域不可用' }
          var conversation = typeof scope.get === 'function' ? scope.get('conversation') : undefined
          if (!conversation && rootCtx && typeof rootCtx.get === 'function') conversation = rootCtx.get('conversation')
          if (!conversation || !conversation.input || typeof conversation.input.for !== 'function') {
            return { ok: false, error: '输入框服务不可用' }
          }
          var input = conversation.input.for(scope)
          if (!input || typeof input.setDraft !== 'function') return { ok: false, error: '输入框不可写' }
          input.setDraft(text)
          try { if (typeof input.focus === 'function') input.focus() } catch { /* focus 失败不影响回填 */ }
          return { ok: true }
        } catch (error) {
          return { ok: false, error: error && error.message ? error.message : String(error) }
        }
      }

      function refillDraftWithRetry(rootCtx, sessionId, text) {
        var attempts = 0
        function tryOnce() {
          attempts += 1
          var res = refillDraft(rootCtx, sessionId, text)
          if (res.ok || attempts >= 15) {
            if (!res.ok) showToast('warn', '交接正文未能自动填入输入框，请从会话记录查看')
            return
          }
          setTimeout(tryOnce, 300)
        }
        tryOnce()
      }
