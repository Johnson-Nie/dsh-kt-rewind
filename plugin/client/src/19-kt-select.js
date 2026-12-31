      // ============================================================================
      // client/src/19-kt-select.js — KtSelect 自定义下拉选择器
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- 自定义下拉选择器（select-only combobox + portal 浮层，不被弹窗滚动区裁切）。---
      function KtSelect(props) {
        var groups = Array.isArray(props.groups) ? props.groups : []
        var flatItems = []
        groups.forEach(function (g) {
          (Array.isArray(g.items) ? g.items : []).forEach(function (item) { flatItems.push(item) })
        })
        var selected = null
        for (var i = 0; i < flatItems.length; i++) {
          if (flatItems[i] && flatItems[i].value === props.value) { selected = flatItems[i]; break }
        }
        var openPair = useState(false)
        var open = openPair[0]
        var setOpen = openPair[1]
        var hlPair = useState(0)
        var highlight = hlPair[0]
        var setHighlight = hlPair[1]
        var posPair = useState(null)
        var pos = posPair[0]
        var setPos = posPair[1]
        var btnRef = useRef(null)
        var menuRef = useRef(null)
        var listId = props.listId || 'kt-h-select-list'
        var disabled = props.disabled === true

        function closeMenu(focusBack) {
          setOpen(false)
          setPos(null)
          if (focusBack && btnRef.current && typeof btnRef.current.focus === 'function') btnRef.current.focus()
        }

        function computePos(menuHeight) {
          var btn = btnRef.current
          if (!btn || typeof btn.getBoundingClientRect !== 'function') return null
          var rect = btn.getBoundingClientRect()
          var estH = menuHeight || 240
          var spaceBelow = window.innerHeight - rect.bottom - 12
          var spaceAbove = rect.top - 12
          var openUp = spaceBelow < Math.min(estH, 240) && spaceAbove > spaceBelow
          var maxH = Math.max(120, Math.min(300, openUp ? spaceAbove - 6 : spaceBelow - 6))
          var top = openUp ? Math.max(12, rect.top - Math.min(estH, maxH) - 6) : rect.bottom + 6
          return { top: top, left: rect.left, width: rect.width, maxH: maxH, openUp: openUp }
        }

        function openMenu() {
          if (disabled) return
          var selIdx = 0
          flatItems.forEach(function (it, idx) { if (it && it.value === props.value) selIdx = idx })
          setHighlight(selIdx)
          setPos(computePos(240))
          setOpen(true)
        }

        // 菜单渲染后按真实高度修正上下翻转位置
        useLayoutEffect(function () {
          if (!open || !menuRef.current) return
          var mh = menuRef.current.offsetHeight
          var next = computePos(mh)
          if (next) setPos(function (cur) {
            if (cur && Math.abs(cur.top - next.top) < 1 && cur.openUp === next.openUp && cur.maxH === next.maxH) return cur
            return next
          })
        }, [open])

        // 点击外部、滚动或缩放时收起
        useEffect(function () {
          if (!open) return undefined
          function onPointerDown(event) {
            var target = event.target
            var insideBtn = btnRef.current && btnRef.current.contains && btnRef.current.contains(target)
            var insideMenu = menuRef.current && menuRef.current.contains && menuRef.current.contains(target)
            if (!insideBtn && !insideMenu) setOpen(false)
          }
          function onScroll(event) {
            var target = event && event.target
            if (target && menuRef.current && target === menuRef.current) return
            setOpen(false)
          }
          function onResize() { setOpen(false) }
          document.addEventListener('pointerdown', onPointerDown, true)
          window.addEventListener('scroll', onScroll, true)
          window.addEventListener('resize', onResize)
          return function () {
            document.removeEventListener('pointerdown', onPointerDown, true)
            window.removeEventListener('scroll', onScroll, true)
            window.removeEventListener('resize', onResize)
          }
        }, [open])

        // Escape 关闭下拉时拦截事件，避免连带关闭底层弹窗
        useEffect(function () {
          if (!open) return undefined
          function onKeyCapture(event) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setOpen(false)
              if (btnRef.current && btnRef.current.focus) btnRef.current.focus()
            }
          }
          document.addEventListener('keydown', onKeyCapture, true)
          return function () { document.removeEventListener('keydown', onKeyCapture, true) }
        }, [open])

        // 高亮项滚动可见
        useEffect(function () {
          if (!open || !menuRef.current) return
          var node = menuRef.current.querySelector('[data-hl="true"]')
          if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
        }, [open, highlight])

        function chooseItem(item) {
          if (!item || item.disabled) return
          props.onSelect(item.value)
          closeMenu(true)
        }

        function onTriggerKeyDown(event) {
          if (!event) return
          var key = event.key
          if (key === 'ArrowDown' || key === 'ArrowUp') {
            event.preventDefault()
            event.stopPropagation()
            if (!open) { openMenu(); return }
            if (flatItems.length === 0) return
            var dir = key === 'ArrowDown' ? 1 : -1
            var next = highlight
            for (var step = 0; step < flatItems.length; step++) {
              next = (next + dir + flatItems.length) % flatItems.length
              if (flatItems[next] && !flatItems[next].disabled) break
            }
            setHighlight(next)
            return
          }
          if (key === 'Home' || key === 'End') {
            if (!open) return
            event.preventDefault()
            event.stopPropagation()
            var idx = key === 'Home' ? 0 : flatItems.length - 1
            while (idx >= 0 && idx < flatItems.length && flatItems[idx] && flatItems[idx].disabled) idx += key === 'Home' ? 1 : -1
            if (idx >= 0 && idx < flatItems.length) setHighlight(idx)
            return
          }
          if (key === 'Enter' || key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            if (!open) { openMenu(); return }
            chooseItem(flatItems[highlight])
            return
          }
          if (key === 'Escape' && open) {
            event.preventDefault()
            event.stopPropagation()
            closeMenu(false)
          }
        }

        var hlValue = flatItems[highlight] && !flatItems[highlight].disabled ? flatItems[highlight].value : (props.value || '')
        var btnAttrs = {
          ref: btnRef,
          type: 'button',
          role: 'combobox',
          className: 'kt-h-select-btn',
          'aria-haspopup': 'listbox',
          'aria-expanded': open ? 'true' : 'false',
          'aria-controls': listId,
          'aria-label': props.ariaLabel,
          disabled: disabled,
          onClick: function () { if (open) closeMenu(false); else openMenu() },
          onKeyDown: onTriggerKeyDown,
        }
        if (open && hlValue) btnAttrs['aria-activedescendant'] = optionDomId(listId, hlValue)
        if (props.inputId) btnAttrs.id = props.inputId
        if (props.dataAttr) btnAttrs[props.dataAttr] = ''

        var children = [
          createElement('button', btnAttrs,
            createElement('span', { className: 'kt-h-select-main' }, selected ? selected.label : (props.placeholder || '请选择…')),
            createElement('span', { className: 'kt-h-select-right' },
              selected && selected.sub ? createElement('span', { className: 'kt-h-select-sub', title: selected.sub }, selected.sub) : null,
              selected && selected.badge ? createElement('span', { className: 'kt-r-badge kt-r-badge-accent', style: { fontSize: '10px', minHeight: '18px' } }, selected.badge) : null,
              createElement('span', { className: 'kt-h-chev' + (open ? ' is-open' : ''), 'aria-hidden': 'true' }, ktIcon('chevronDown', 14)))),
        ]

        if (open && pos) {
          var cursorIdx = -1
          var listChildren = []
          groups.forEach(function (group) {
            var items = Array.isArray(group.items) ? group.items : []
            if (group.label) listChildren.push(createElement('li', { key: 'g-' + group.id, className: 'kt-h-menu-group', role: 'presentation' }, group.label))
            items.forEach(function (item) {
              cursorIdx += 1
              var idx = cursorIdx
              var isSel = item.value === props.value
              var isHl = idx === highlight || (flatItems[highlight] && flatItems[highlight].value === item.value)
              var optProps = {
                key: 'o-' + idx + '-' + String(item.value),
                id: optionDomId(listId, item.value),
                role: 'option',
                className: 'kt-h-opt',
                'aria-selected': isSel ? 'true' : 'false',
                'aria-disabled': item.disabled ? 'true' : undefined,
                'data-selected': isSel ? 'true' : 'false',
                'data-active': isHl ? 'true' : 'false',
                'data-kt-rewind-option': String(item.value),
                style: item.disabled ? { opacity: 0.45, cursor: 'default' } : undefined,
                onMouseEnter: function () { if (!item.disabled) setHighlight(idx) },
                onClick: function () { chooseItem(item) },
              }
              listChildren.push(createElement('li', optProps,
                createElement('span', { className: 'kt-h-opt-text' },
                  createElement('span', { className: 'kt-h-opt-label' }, item.label),
                  item.sub ? createElement('span', { className: 'kt-h-opt-sub' }, item.sub) : null),
                createElement('span', { className: 'kt-h-opt-right' },
                  item.badge ? createElement('span', { className: 'kt-r-badge kt-r-badge-accent' }, item.badge) : null,
                  isSel ? createElement('span', { className: 'kt-h-opt-check', 'aria-hidden': 'true' }, ktIcon('check', 14)) : null)))
            })
          })
          var menuStyle = { top: pos.top + 'px', left: pos.left + 'px', width: pos.width + 'px', maxHeight: pos.maxH + 'px', transformOrigin: pos.openUp ? 'left bottom' : 'left top', '--kt-h-menu-shift': pos.openUp ? '6px' : '-6px' }
          var menuNode = createElement('div', {
            ref: menuRef,
            className: 'kt-h-menu',
            style: menuStyle,
            role: 'presentation',
          }, createElement('ul', { role: 'listbox', id: listId, 'aria-label': props.ariaLabel, className: 'kt-h-list' }, listChildren))
          children.push(createPortal ? createPortal(menuNode, document.body) : menuNode)
        }

        return createElement('div', { className: 'kt-h-select-wrap' }, children)
      }
