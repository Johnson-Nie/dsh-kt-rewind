      // ============================================================================
      // client/src/11b-styles-context-panel.js — Context 面板（#14）样式：占用条分类色块、阈值线、账本
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      var CONTEXT_PANEL_STYLES = [
        '  .kt-r-context-panel { display: flex; flex-direction: column; gap: 8px; }',
        '  .kt-r-context-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-variant-numeric: tabular-nums; }',
        '  .kt-r-context-used { font-size: 12px; font-weight: 600; color: var(--kt-r-text-strong); }',
        '  .kt-r-context-pct { font-size: 12px; color: var(--kt-r-text-muted); }',
        '  .kt-r-context-bar { position: relative; height: 10px; border-radius: 999px; background: var(--kt-r-bg-well); box-shadow: inset 0 0 0 1px var(--kt-r-border); }',
        '  .kt-r-context-bar-fill { display: flex; width: 100%; height: 100%; border-radius: inherit; overflow: hidden; }',
        '  .kt-r-context-seg { height: 100%; flex: 0 0 auto; min-width: 0; }',
        '  .kt-r-context-seg-system { background: var(--kt-r-info); }',
        '  .kt-r-context-seg-tools { background: var(--kt-r-cyan); }',
        '  .kt-r-context-seg-messages { background: var(--kt-r-accent); }',
        '  .kt-r-context-threshold-line { position: absolute; top: -3px; bottom: -3px; width: 2px; margin-left: -1px; border-radius: 2px; background: var(--kt-r-text-strong); box-shadow: 0 0 0 1.5px var(--kt-r-bg-card); pointer-events: none; }',
        '  .kt-r-context-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 11px; color: var(--kt-r-text-muted); }',
        '  .kt-r-context-legend-item { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }',
        '  .kt-r-context-swatch { width: 8px; height: 8px; border-radius: 2px; flex: none; }',
        '  .kt-r-context-swatch-system { background: var(--kt-r-info); }',
        '  .kt-r-context-swatch-tools { background: var(--kt-r-cyan); }',
        '  .kt-r-context-swatch-messages { background: var(--kt-r-accent); }',
        '  .kt-r-context-legend-value { color: var(--kt-r-text); font-variant-numeric: tabular-nums; }',
        '  .kt-r-context-threshold-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; font-size: 12px; color: var(--kt-r-text); font-variant-numeric: tabular-nums; }',
        '  .kt-r-context-trunc { font-size: 11px; line-height: 1.4; padding: 1px 6px; border-radius: 999px; background: var(--kt-r-bg-well); color: var(--kt-r-text-muted); border: 1px solid var(--kt-r-border); }',
        '  .kt-r-context-trunc-warn { background: var(--kt-r-warn-bg); border-color: var(--kt-r-warn-border); color: var(--kt-r-warn); }',
        '  .kt-r-context-ledger { display: flex; flex-direction: column; border-top: 1px solid var(--kt-r-border); margin-top: 2px; padding-top: 2px; }',
        '  .kt-r-context-ledger-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 6px 0; }',
        '  .kt-r-context-ledger-row + .kt-r-context-ledger-row { border-top: 1px solid var(--kt-r-border); }',
        '  .kt-r-context-ledger-label { flex: none; font-size: 12px; line-height: 1.5; color: var(--kt-r-text-muted); }',
        '  .kt-r-context-ledger-main { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; min-width: 0; text-align: right; }',
        '  .kt-r-context-ledger-value { font-size: 12px; line-height: 1.5; font-weight: 600; color: var(--kt-r-text-strong); font-variant-numeric: tabular-nums; }',
        '  .kt-r-context-ledger-sub { font-size: 11px; line-height: 1.4; color: var(--kt-r-text-dim); font-variant-numeric: tabular-nums; }',
        '  .kt-r-context-empty { padding: 8px 0 2px; font-size: 12px; color: var(--kt-r-text-muted); }',
      ].join('\n')
      STYLES += '\n' + CONTEXT_PANEL_STYLES
