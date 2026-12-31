      // ============================================================================
      // client/src/24-kt-motion.js — 设置页设计系统（二）：动效与折叠 / 文案 / 计数 / Tab 组件
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      // --- Motion helpers（WAAPI + CSS transitions，可中断；按用户要求不随系统减弱动效降级）。---
      var KT_EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)'

      /** 平滑折叠面板：height + opacity 200ms ease-out；关闭时 inert 防 Tab 进入。 */
      function KtCollapse(props) {
        var open = props.open === true
        var outerRef = useRef(null)
        var innerRef = useRef(null)
        var firstRef = useRef(true)
        var prevOpenRef = useRef(open)

        useLayoutEffect(function () {
          var el = outerRef.current
          var inner = innerRef.current
          if (!el || !inner) return
          el.style.overflow = 'hidden'
          if (firstRef.current) {
            firstRef.current = false
            el.style.height = open ? 'auto' : '0px'
            el.style.opacity = open ? '1' : '0'
            el.inert = !open
            return
          }
          if (prevOpenRef.current === open) return
          prevOpenRef.current = open
          el.inert = !open
          // 先读当前视觉高度再取消旧动画，保证中途反向点击不跳变
          var fromH = el.getBoundingClientRect().height
          var fromOpacity = Number(getComputedStyle(el).opacity) || (open ? 0.4 : 1)
          if (typeof el.getAnimations === 'function') el.getAnimations().forEach(function (a) { a.cancel() })
          if (inner && typeof inner.getAnimations === 'function') inner.getAnimations().forEach(function (a) { a.cancel() })
          var toH = open ? inner.offsetHeight : 0
          el.style.height = toH + 'px'
          el.style.opacity = open ? '1' : '0'
          if (typeof el.animate !== 'function') {
            el.style.height = open ? 'auto' : '0px'
            return
          }
          var innerAnim = null
          var anim = el.animate([
            { height: fromH + 'px', opacity: String(Math.max(0, Math.min(1, fromOpacity))) },
            { height: toH + 'px', opacity: open ? '1' : '0' },
          ], { duration: 280, easing: KT_EASE_OUT })
          if (inner && typeof inner.animate === 'function') {
            try {
              innerAnim = inner.animate([
                { transform: 'translate3d(0, ' + (open ? '-12px' : '0') + 'px, 0)' },
                { transform: 'translate3d(0, ' + (open ? '0' : '-8px') + 'px, 0)' },
              ], { duration: 260, easing: KT_EASE_OUT, fill: 'backwards' })
            } catch { innerAnim = null }
          }
          anim.onfinish = function () {
            el.style.height = open ? 'auto' : '0px'
            try { anim.cancel() } catch { /* noop */ }
            if (innerAnim) { try { innerAnim.cancel() } catch { /* noop */ } }
          }
        }, [open])

        useEffect(function () {
          return function () {
            if (outerRef.current && typeof outerRef.current.getAnimations === 'function') {
              outerRef.current.getAnimations().forEach(function (a) { try { a.cancel() } catch { /* noop */ } })
            }
          }
        }, [])

        return createElement('div', { ref: outerRef, className: 'kt-r-collapse' },
          createElement('div', { ref: innerRef, className: 'kt-r-collapse-inner' }, props.children))
      }

      /** 流水线数字胶囊：数值变化时做一次轻微回弹（transform only，过渡式可中断）。 */
      function KtPipePill(props) {
        var text = String(props.children)
        var pillRef = useRef(null)
        var prevTextRef = useRef(text)
        useLayoutEffect(function () {
          if (prevTextRef.current === text) return
          prevTextRef.current = text
          var el = pillRef.current
          if (!el || typeof el.animate !== 'function') return
          if (typeof el.getAnimations === 'function') el.getAnimations().forEach(function (a) { a.cancel() })
          try {
            el.animate([
              { transform: 'scale(1.14)' },
              { transform: 'scale(1)' },
            ], { duration: 220, easing: KT_EASE_OUT })
          } catch { /* noop */ }
        }, [text])
        return createElement('span', { ref: pillRef, className: 'kt-r-pipe-pill' }, text)
      }

      /** 文案变更时平滑淡入上浮（WAAPI，只动 opacity/transform）。 */
      function KtFadeText(props) {
        var text = String(props.children == null ? '' : props.children)
        var spanRef = useRef(null)
        var prevRef = useRef(text)
        useLayoutEffect(function () {
          if (prevRef.current === text) return
          prevRef.current = text
          var el = spanRef.current
          if (!el || typeof el.animate !== 'function') return
          if (typeof el.getAnimations === 'function') el.getAnimations().forEach(function (a) { try { a.cancel() } catch {} })
          try {
            var anim = el.animate([
              { opacity: 0.25, transform: 'translate3d(0, 4px, 0)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            ], { duration: 200, easing: KT_EASE_OUT })
            anim.finished.then(function () { try { anim.cancel() } catch {} }).catch(function () {})
          } catch { /* noop */ }
        }, [text])
        return createElement('span', { ref: spanRef, style: { minWidth: 0 } }, text)
      }

      /** Tab 角标数字变化时轻弹一下。 */
      function KtCountPop(props) {
        var spanRef = useRef(null)
        var prevRef = useRef(props.value)
        useLayoutEffect(function () {
          if (prevRef.current === props.value) return
          prevRef.current = props.value
          var el = spanRef.current
          if (!el || typeof el.animate !== 'function') return
          try {
            var anim = el.animate([
              { transform: 'scale(1.24)' },
              { transform: 'scale(1)' },
            ], { duration: 210, easing: KT_EASE_OUT })
            anim.finished.then(function () { try { anim.cancel() } catch {} }).catch(function () {})
          } catch { /* noop */ }
        }, [props.value])
        return createElement('span', { ref: spanRef, className: props.className, title: props.title }, props.children)
      }

      /**
       * Tab 舞台：切换时保留旧面板短暂交叉滑动 + 容器高度平滑过渡，结束才卸载旧面板。
       * 各面板 wrapper 以 tab key 作为 React key，复用已有 DOM 节点，不整块销毁重建。
       */
      function KtTabStage(props) {
        var activeKey = props.activeKey
        var order = props.order || ['compact', 'tidy', 'trash']
        var stagePair = useState({ current: activeKey, previous: null, dir: 1 })
        var stage = stagePair[0]
        var setStage = stagePair[1]
        if (stage.current !== activeKey) {
          setStage({ current: activeKey, previous: stage.current, dir: tabSwitchDirection(stage.current, activeKey, order) })
        }
        var boxRef = useRef(null)
        var wrapMapRef = useRef({})
        var runSeqRef = useRef(0)
        var cardAnimsRef = useRef([])

        useLayoutEffect(function () {
          var box = boxRef.current
          var cur = wrapMapRef.current[stage.current]
          var prev = stage.previous !== null ? wrapMapRef.current[stage.previous] : null
          if (!box || !cur) return undefined
          var seq = ++runSeqRef.current
          if (typeof box.getAnimations === 'function') box.getAnimations().forEach(function (a) { a.cancel() })
          if (typeof cur.getAnimations === 'function') cur.getAnimations().forEach(function (a) { a.cancel() })
          cardAnimsRef.current.forEach(function (a) { try { a.cancel() } catch { /* noop */ } })
          cardAnimsRef.current = []

          if (!prev || prev === cur || typeof cur.animate !== 'function') {
            box.style.height = ''
            box.style.overflow = ''
            return undefined
          }

          cur.inert = false
          prev.inert = true
          var h1 = cur.offsetHeight
          var h0 = prev.offsetHeight || box.getBoundingClientRect().height
          var keyboard = props.viaKeyboardRef && props.viaKeyboardRef.current === true
          var duration = keyboard ? 150 : 320
          box.style.overflow = 'hidden'
          box.style.height = h0 + 'px'

          var anims = []
          try {
            if (Math.abs(h1 - h0) > 1) {
              anims.push(box.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: duration, easing: KT_EASE_OUT, fill: 'forwards' }))
            }
            var slide = keyboard ? 0 : 68
            var enterFrames = slide
              ? [
                  { opacity: 0, transform: 'translate3d(' + (stage.dir * slide) + 'px, 0, 0) scale(0.96)' },
                  { opacity: 1, transform: 'translate3d(' + (stage.dir * -5) + 'px, 0, 0) scale(1.004)', offset: 0.78 },
                  { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                ]
              : [{ opacity: 0 }, { opacity: 1 }]
            anims.push(cur.animate(enterFrames, { duration: duration, easing: KT_EASE_OUT }))

            if (typeof prev.getAnimations === 'function') prev.getAnimations().forEach(function (a) { a.cancel() })
            var outFrames = keyboard
              ? [{ opacity: 1 }, { opacity: 0 }]
              : [
                  { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                  { opacity: 0, transform: 'translate3d(' + (-stage.dir * 52) + 'px, 0, 0) scale(0.96)' },
                ]
            anims.push(prev.animate(outFrames, { duration: keyboard ? 120 : 200, easing: KT_EASE_OUT, fill: 'forwards' }))

            // 卡片级错峰上浮入场（每次切页签都播放，明显可见但不阻塞点击）
            if (!keyboard && typeof cur.querySelectorAll === 'function') {
              var cards = Array.prototype.slice.call(cur.querySelectorAll('.kt-r-card')).slice(0, 8)
              var cardDelays = [0, 35, 70, 105, 130, 155, 180, 200]
              cards.forEach(function (card, ci) {
                try {
                  var ca = card.animate([
                    { opacity: 0, transform: 'translate3d(0, 20px, 0)' },
                    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                  ], { duration: 300, delay: cardDelays[ci] || 120, easing: KT_EASE_OUT, fill: 'backwards' })
                  cardAnimsRef.current.push(ca)
                  ca.finished.then(function () { try { ca.cancel() } catch { /* noop */ } }).catch(function () {})
                } catch { /* noop */ }
              })
            }
          } catch { /* WAAPI 不可用时降级 */ }

          var timer = setTimeout(function () {
            if (runSeqRef.current !== seq) return
            anims.forEach(function (a) { try { a.cancel() } catch { /* noop */ } })
            box.style.height = ''
            box.style.overflow = ''
            if (wrapMapRef.current[stage.previous]) wrapMapRef.current[stage.previous].inert = true
            setStage(function (s) { return s.previous === null ? s : Object.assign({}, s, { previous: null }) })
          }, duration + 40)

          if (props.viaKeyboardRef) props.viaKeyboardRef.current = false
          return function () { clearTimeout(timer) }
        }, [stage.current, stage.previous])

        var keysToRender = stage.previous !== null && stage.previous !== stage.current
          ? [stage.previous, stage.current]
          : [stage.current]

        return createElement('div', { ref: boxRef, className: 'kt-r-stage' },
          keysToRender.map(function (keyName) {
            var exiting = keyName !== stage.current
            return createElement('div', {
              key: keyName,
              className: 'kt-r-stage-item',
              'data-exiting': exiting ? 'true' : 'false',
              'aria-hidden': exiting ? 'true' : undefined,
              ref: function (node) {
                if (node) { wrapMapRef.current[keyName] = node; node.inert = exiting } else { delete wrapMapRef.current[keyName] }
              },
            }, props.renderPanel(keyName))
          }))
      }
