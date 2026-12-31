      // ============================================================================
      // client/src/30b-tidy-context-panel-card.js — 智能压缩页签顶部的 Context 面板接线（#14）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // ============================================================================
      /** 将面板数据转成视图模型并渲染；尚未拉到数据时不出卡片，避免布局抖动与读屏噪音。 */
      function renderContextPanelCard() {
        var model = contextPanelViewModel(contextPanel)
        if (!model) return null
        return renderContextPanel(createElement, model, KtCard)
      }
