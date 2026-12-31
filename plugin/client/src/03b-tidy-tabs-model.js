      // ============================================================================
      // client/src/03b-tidy-tabs-model.js — 设置页「对话整理」页签清单与页签栏列数模型（#21）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      var TIDY_SETTINGS_TABS = Object.freeze([
        Object.freeze({ id: 'compact', label: '智能压缩', icon: 'layers' }),
        Object.freeze({ id: 'tidy', label: '会话整理', icon: 'sliders' }),
        Object.freeze({ id: 'trash', label: '回收站', icon: 'trash' }),
        Object.freeze({ id: 'context', label: '上下文守护', icon: 'shield' }),
        Object.freeze({ id: 'squad', label: '小队', icon: 'users' }),
      ])

      /** 按实际页签数量设置 CSS 变量，驱动 grid 列数与指示器初始宽度；异常值回退到 5 列。 */
      function tidyTabBarStyle(tabCount) {
        var count = typeof tabCount === 'number' && Number.isFinite(tabCount) ? Math.floor(tabCount) : 5
        if (count < 1) count = 5
        return { '--kt-tabs-count': String(count) }
      }
