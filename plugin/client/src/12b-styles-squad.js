      // ============================================================================
      // client/src/12b-styles-squad.js — 小队 Live board 三栏只读面板样式
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      var SQUAD_STYLES = [
        '.kt-r-squad { display: flex; flex-direction: column; gap: 12px; min-width: 0; }',
        '.kt-r-squad-head { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }',
        '.kt-r-squad-title { font-size: 13.5px; font-weight: 600; line-height: 20px; color: var(--kt-r-text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; max-width: 100%; }',
        '.kt-r-squad-updated { font-size: 11.5px; color: var(--kt-r-text-muted); margin-left: auto; white-space: nowrap; }',
        '.kt-r-squad-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; align-items: start; min-width: 0; }',
        '.kt-r-squad-col { gap: 8px; padding: 12px; min-width: 0; }',
        '.kt-r-squad-count { font-size: 11px; line-height: 18px; color: var(--kt-r-text-muted); background: var(--kt-r-bg-well); border-radius: 999px; padding: 1px 7px; font-variant-numeric: tabular-nums; flex: none; }',
        '.kt-r-squad-summary { font-size: 11px; line-height: 16px; color: var(--kt-r-text-muted); }',
        '.kt-r-squad-list { display: flex; flex-direction: column; gap: 8px; max-height: 420px; overflow-y: auto; overscroll-behavior: contain; min-width: 0; }',
        '.kt-r-squad-row { display: flex; flex-direction: column; gap: 3px; padding: 8px 9px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); min-width: 0; }',
        '.kt-r-squad-rowtop { display: flex; align-items: center; gap: 5px; min-width: 0; flex-wrap: wrap; }',
        '.kt-r-squad-name { font-size: 12.5px; font-weight: 600; color: var(--kt-r-text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; max-width: 100%; }',
        '.kt-r-squad-id { font-size: 11px; font-weight: 600; color: var(--kt-r-text-muted); font-variant-numeric: tabular-nums; }',
        '.kt-r-squad-subject { font-size: 12px; line-height: 17px; color: var(--kt-r-text); overflow-wrap: anywhere; }',
        '.kt-r-squad-location { font-size: 11.5px; line-height: 16px; color: var(--kt-r-text-muted); overflow-wrap: anywhere; }',
        '.kt-r-squad-location.is-blocked { color: var(--kt-r-warn); }',
        '.kt-r-squad-location.is-ready { color: var(--kt-r-success); }',
        '.kt-r-squad-warning { font-size: 11px; line-height: 16px; color: var(--kt-r-warn); overflow-wrap: anywhere; }',
        '.kt-r-squad-meta, .kt-r-squad-task, .kt-r-squad-activity { font-size: 11px; line-height: 16px; color: var(--kt-r-text-muted); overflow-wrap: anywhere; }',
        '.kt-r-squad-task { color: var(--kt-r-text); }',
        '.kt-r-squad-command { display: block; font-size: 11px; line-height: 16px; color: var(--kt-r-text); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); background: var(--kt-r-bg-card); border-radius: 6px; padding: 4px 6px; overflow-wrap: anywhere; white-space: pre-wrap; }',
        '.kt-r-squad-exit { font-size: 11px; line-height: 16px; color: var(--kt-r-text-muted); font-variant-numeric: tabular-nums; }',
        '.kt-r-squad-none { font-size: 11.5px; line-height: 17px; color: var(--kt-r-text-muted); padding: 8px 2px; }',
        '@media (max-width: 600px) { .kt-r-squad-grid { grid-template-columns: minmax(0, 1fr); } .kt-r-squad-list { max-height: none; } }',
      ]
