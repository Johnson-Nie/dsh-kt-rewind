      // ============================================================================
      // client/src/23-kt-controls.js — 设置页设计系统（一）：图标、按钮、徽标、步进器与策略网格
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 设置页「对话整理」标签页（settings.section）· Flexoki Ink & Copper 设计系统 ---

      var KT_ICON_PATHS = {
        layers: ['M12 3 L21 7.5 L12 12 L3 7.5 Z', 'M3 12 L12 16.5 L21 12', 'M3 16.5 L12 21 L21 16.5'],
        sliders: ['M4 7 H10', 'M14 7 H20', 'M4 17 H14', 'M18 17 H20', 'M10 4.5 V9.5', 'M14 14.5 V19.5'],
        trash: ['M4 7 H20', 'M9 7 V4.5 H15 V7', 'M6.5 7 L7.5 20 H16.5 L17.5 7', 'M10 11 V16', 'M14 11 V16'],
        archive: ['M3.5 4.5 H20.5 V8.5 H3.5 Z', 'M5 8.5 V19.5 H19 V8.5', 'M10 12 H14'],
        shield: ['M12 3 L20 6 V11.5 C20 16.5 16.5 19.8 12 21 C7.5 19.8 4 16.5 4 11.5 V6 Z', 'M9 12 L11.2 14.2 L15.2 10'],
        users: ['M9 11 A3.5 3.5 0 1 1 9 4 A3.5 3.5 0 1 1 9 11 Z', 'M2.5 20 C2.5 16.4 5.2 14.2 9 14.2 C12.8 14.2 15.5 16.4 15.5 20', 'M16 5.2 A3.2 3.2 0 0 1 16 11.4', 'M17.5 14.5 C19.8 15 21.5 16.8 21.5 20'],
        clock: ['M12 21 A9 9 0 1 1 12 3 A9 9 0 1 1 12 21 Z', 'M12 7 V12 L15.2 14'],
        check: ['M5 12.5 L9.5 17 L19 7.5'],
        checkCircle: ['M12 21 A9 9 0 1 1 12 3 A9 9 0 1 1 12 21 Z', 'M8.2 12.3 L10.8 14.8 L15.8 9.6'],
        x: ['M6 6 L18 18', 'M18 6 L6 18'],
        alert: ['M12 3.5 L21 19.5 H3 Z', 'M12 9.5 V14', 'M12 17 H12.01'],
        info: ['M12 21 A9 9 0 1 1 12 3 A9 9 0 1 1 12 21 Z', 'M12 11 V16', 'M12 7.5 H12.01'],
        refresh: ['M20 11 A8 8 0 0 0 6.3 6.3 L4 8.5', 'M4 4 V8.5 H8.5', 'M4 13 A8 8 0 0 0 17.7 17.7 L20 15.5', 'M20 20 V15.5 H15.5'],
        chevronRight: ['M9.5 5.5 L16 12 L9.5 18.5'],
        chevronDown: ['M6 9 L12 15 L18 9'],
        handoff: ['M4 5 H12', 'M4 12 H10', 'M4 19 H12', 'M15 7 L21 12 L15 17', 'M21 12 H11'],
        copy: ['M9 9 H19 V19 H9 Z', 'M15 9 V5 H5 V15 H9'],
        edit: ['M14.5 5.5 L18.5 9.5 L8 20 H4 V16 Z', 'M12.5 7.5 L16.5 11.5'],
        folder: ['M3 6.5 H9 L11 8.5 H21 V19.5 H3 Z'],
        undo: ['M8 5 L4 9 L8 13', 'M4 9 H14.5 A5.5 5.5 0 0 1 14.5 20 H11'],
        minus: ['M5 12 H19'],
        plus: ['M12 5 V19', 'M5 12 H19'],
        zap: ['M13 2.5 L4.5 13.5 H11.5 L10.5 21.5 L19.5 10 H12.5 Z'],
        compress: ['M5 12 H19', 'M12 3 V9', 'M9.5 6.5 L12 9 L14.5 6.5', 'M12 21 V15', 'M9.5 17.5 L12 15 L14.5 17.5'],
        eraser: ['M6 20 H21', 'M4.5 15.5 L13 7 A2 2 0 0 1 16 7 L20 11 A2 2 0 0 1 20 14 L13.5 20.5 H8.5 Z', 'M8.5 11.5 L15.5 18.5'],
        lock: ['M6 11 H18 V20 H6 Z', 'M8.5 11 V7.5 A3.5 3.5 0 0 1 15.5 7.5 V11'],
        sparkle: ['M12 3 L14.2 9.8 L21 12 L14.2 14.2 L12 21 L9.8 14.2 L3 12 L9.8 9.8 Z'],
        image: ['M4 5 H20 V19 H4 Z', 'M4 15 L9 10 L13 14 L16 11 L20 15', 'M9 9 H9.01'],
      }

      function ktIcon(name, size) {
        var paths = KT_ICON_PATHS[name] || KT_ICON_PATHS.info
        var edge = size || 16
        return createElement('svg', {
          key: 'icon-' + name,
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.75,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          style: { display: 'block', flex: 'none' },
        }, paths.map(function (d, i) { return createElement('path', { key: i, d: d }) }))
      }

      function ktSpin() {
        return createElement('span', { key: 'kt-spin', className: 'kt-r-spin', 'aria-hidden': 'true' })
      }

      function badgeToneClass(tone) {
        if (tone === 'good') return 'kt-r-badge-good'
        if (tone === 'warn') return 'kt-r-badge-warn'
        if (tone === 'danger') return 'kt-r-badge-danger'
        if (tone === 'info') return 'kt-r-badge-info'
        if (tone === 'cyan') return 'kt-r-badge-cyan'
        if (tone === 'accent') return 'kt-r-badge-accent'
        return 'kt-r-badge-neutral'
      }

      function tileToneClass(tone) {
        if (tone === 'good') return 'kt-r-icon-tile-good'
        if (tone === 'warn') return 'kt-r-icon-tile-warn'
        if (tone === 'danger') return 'kt-r-icon-tile-danger'
        if (tone === 'info') return 'kt-r-icon-tile-info'
        if (tone === 'cyan') return 'kt-r-icon-tile-cyan'
        if (tone === 'accent') return 'kt-r-icon-tile-accent'
        return 'kt-r-icon-tile-neutral'
      }

      function KtBtn(props) {
        var p = props || {}
        var iconNode = p.loading
          ? ktSpin()
          : (p.icon ? createElement('span', { key: 'b-ico', style: { display: 'inline-flex' }, 'aria-hidden': 'true' }, ktIcon(p.icon, p.size === 'sm' ? 13 : 14)) : null)
        return createElement('button', ktBtnProps(p), [iconNode, createElement('span', { key: 'b-label' }, p.children)])
      }

      function KtBadge(props) {
        return createElement('span', { className: 'kt-r-badge ' + badgeToneClass(props.tone), title: props.title }, props.children)
      }

      function KtSwitchRow(props) {
        var inputProps = {
          type: 'checkbox',
          role: 'switch',
          className: 'kt-r-switch',
          checked: props.checked === true,
          disabled: props.disabled === true,
          'data-kt-rewind-tidy-field': props.fieldKey || undefined,
          'data-kt-rewind-compact-replace': props.compactReplace ? '' : undefined,
          onChange: function (event) { props.onChange(!!(event && event.target && event.target.checked)) },
        }
        Object.keys(props).forEach(function (k) {
          if (k.indexOf('data-') === 0 && inputProps[k] === undefined) inputProps[k] = props[k]
        })
        return createElement('label', { className: 'kt-r-switch-row', 'data-tone': props.tone || undefined },
          createElement('span', { className: 'kt-r-switch-text' },
            createElement('span', { className: 'kt-r-switch-title' }, props.label),
            props.description ? createElement('span', { className: 'kt-r-switch-desc' }, props.description) : null),
          createElement('input', inputProps))
      }

      function KtStepperField(props) {
        var meta = TIDY_FIELD_META[props.fieldKey] || { label: props.fieldKey, unit: '' }
        var min = meta.min || 1
        var max = meta.max || 9999
        function stepBy(dir) {
          var cur = Number(String(props.value == null ? '' : props.value).trim())
          var base = isFiniteNumber(cur) && String(props.value).trim() !== '' ? cur : min
          var next = Math.max(min, Math.min(max, Math.trunc(base) + dir))
          props.onChange(props.fieldKey, String(next))
        }
        return createElement('div', { className: 'kt-r-num-field', 'data-invalid': props.error ? 'true' : 'false' },
          createElement('div', { className: 'kt-r-num-label' }, props.label || meta.label),
          createElement('div', { className: 'kt-r-num-hint' }, props.hint || ''),
          createElement('div', { className: 'kt-r-num-control' },
            createElement('div', { className: 'kt-r-stepper' },
              createElement('button', { type: 'button', className: 'kt-r-step-btn', 'aria-label': meta.label + '减少', disabled: props.disabled, onClick: function () { stepBy(-1) } }, ktIcon('minus', 13)),
              createElement('input', {
                type: 'number',
                inputMode: 'numeric',
                autoComplete: 'off',
                name: (props.namePrefix || 'kt') + '-' + props.fieldKey,
                className: 'kt-r-step-input',
                min: min,
                max: max,
                step: 1,
                'data-kt-rewind-tidy-field': props.fieldKey,
                value: props.value === undefined || props.value === null ? '' : String(props.value),
                disabled: props.disabled,
                'aria-label': meta.label,
                'aria-invalid': props.error ? 'true' : 'false',
                onChange: function (event) { props.onChange(props.fieldKey, event && event.target ? String(event.target.value) : '') },
              }),
              createElement('button', { type: 'button', className: 'kt-r-step-btn', 'aria-label': meta.label + '增加', disabled: props.disabled, onClick: function () { stepBy(1) } }, ktIcon('plus', 13))),
            createElement('span', { className: 'kt-r-num-unit' }, meta.unit)),
          props.error ? createElement('div', { className: 'kt-r-field-err', role: 'alert' }, props.error) : null)
      }

      function KtPolicyGrid(props) {
        var hints = props.hints || {
          archiveAfterDays: '未归档且闲置满此天数',
          deleteAfterDays: '已归档且闲置满此天数',
          trashRetentionDays: '满期后可彻底清理',
          checkIntervalMinutes: '后台自动巡检的频率',
        }
        var keys = ['archiveAfterDays', 'deleteAfterDays', 'trashRetentionDays', 'checkIntervalMinutes']
        return createElement('div', { className: 'kt-r-grid-2' },
          keys.map(function (key) {
            return createElement(KtStepperField, {
              key: key,
              fieldKey: key,
              label: TIDY_FIELD_META[key].label,
              hint: hints[key],
              namePrefix: props.namePrefix,
              value: props.values[key],
              error: props.errors ? props.errors[key] : undefined,
              disabled: props.disabled,
              onChange: props.onChange,
            })
          }))
      }
