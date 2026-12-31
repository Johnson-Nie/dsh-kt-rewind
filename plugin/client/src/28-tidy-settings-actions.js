        // ============================================================================
        // client/src/28-tidy-settings-actions.js — TidySettingsSection（二）：标题补全、刷新、阈值保存与子代理镜像卡
        // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
        // ============================================================================
        /** 标题异步补全：跳过在途 id；按 100 个分片并发请求，单片成功即合并，失败静默且释放该片 id。 */
        function requestTitles(requests) {
          var list = Array.isArray(requests) ? requests : []
          var wanted = []
          for (var i = 0; i < list.length; i++) {
            var item = list[i]
            var id = typeof item === 'string' ? item : (item && typeof item.id === 'string' ? item.id : '')
            if (id === '' || titlesInFlightRef.current.has(id)) continue
            titlesInFlightRef.current.add(id)
            wanted.push(item)
          }
          if (wanted.length === 0) return
          var chunks = chunkTitleRequests(wanted, 100)
          chunks.forEach(function (chunk) {
            function release() {
              for (var j = 0; j < chunk.length; j++) {
                var entry = chunk[j]
                titlesInFlightRef.current.delete(typeof entry === 'string' ? entry : entry.id)
              }
            }
            callTidy('tidyCall', [JSON.stringify({ op: 'titles', requests: chunk })]).then(function (raw) {
              release()
              var out = parseTidyInner(raw)
              if (!out.ok || !out.data || typeof out.data.titles !== 'object' || out.data.titles === null) return
              var incoming = out.data.titles
              setData(function (current) {
                if (!current || typeof current !== 'object') return current
                return Object.assign({}, current, { titles: mergeTitles(current.titles, incoming) })
              })
            }, function () {
              release()
            })
          })
        }

        function refresh() {
          return callTidy('tidyGet', []).then(function (raw) {
            var out = parseTidyInner(raw)
            if (!out.ok) {
              setLoadError(out.error)
              return false
            }
            var next = out.data || {}
            setLoadError(null)
            setData(next)
            // 标题不随快照同步读取：先渲染，再后台补全（不 await、不进 pending 状态）。
            // next.titleRequests 可能被快照截断，额外带上回收站全部 sessionId（requestTitles 内按 id 去重）。
            var titleReqs = Array.isArray(next.titleRequests) ? next.titleRequests.slice() : []
            var trashList = Array.isArray(next.trash) ? next.trash : []
            for (var ti = 0; ti < trashList.length; ti++) {
              var trashSessionId = trashList[ti] && trashList[ti].sessionId
              if (typeof trashSessionId === 'string' && trashSessionId !== '') titleReqs.push(trashSessionId)
            }
            requestTitles(titleReqs)
            if (next.state && next.state.global) {
              setPolicyRaw(policyToRaw(next.state.global))
              setPolicyErrors({})
            }
            return true
          }, function (caught) {
            setLoadError(formatRemoteError(caught))
            return false
          })
        }

        useEffect(function () {
          void refresh()
          void refreshCompact()
          void refreshContextGuard()
        }, [])

        // Context 面板：打开「智能压缩」页签时拉取一次；不做轮询。
        useEffect(function () {
          if (tab === 'compact') void refreshContextPanel()
        }, [tab])

        // 压缩完成 / 区间变化时由 VisibilityHost 广播，面板自动刷新账本与摘要占用。
        useEffect(function () {
          return subscribeContextPanelRefresh(function () {
            void refreshContextPanel()
          })
        }, [])

        function selectCompactMode(replaceNative) {
          if (!compactCfg || compactCfg.replaceNative === replaceNative || isPending('compact-mode')) return
          setError(null)
          setMessage(null)
          void runWithPending('compact-mode', function () {
            return callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsSet', replaceNative: replaceNative })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setError(out.error); return }
              applyCompactPayload(out.data)
              notify(replaceNative ? '已启用 KT 交接文档压缩，立即生效' : '已恢复 DSH 原生摘要压缩', { kind: 'ok' })
            }, function (caught) { setError(formatRemoteError(caught)) })
          })
        }

        function toggleCompactFlag(key, next, opts) {
          if (isPending(key) || (opts && compactCfg && compactCfg[key] === next)) return
          setError(null)
          var previousVal = compactCfg ? compactCfg[key] : undefined
          setCompactCfg(function (prev) { if (!prev) return prev; var copy = Object.assign({}, prev); copy[key] = next; return copy })
          void runWithPending(key, function () {
            var body = { op: 'compactSettingsSet' }
            body[key] = next
            return callTidy('tidyCall', [JSON.stringify(body)]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setCompactCfg(function (prev) { if (!prev) return prev; var copy = Object.assign({}, prev); copy[key] = previousVal; return copy }); setError(out.error); notify(out.error, { kind: 'error' }); return }
              applyCompactPayload(out.data)
              var labels = { handoffEnabled: '对话交接', handoffAutoOpen: '交接后自动打开', handoffDialogPrebuild: '打开弹窗预写摘要', pressureWarnSteps: '步数预警', pressureWarnImages: '图片字节预警', pressureWarnTokens: 'token 占比预警' }
              notify((opts && opts.success) || ('已' + (next ? '开启' : '关闭') + (labels[key] || '设置')), { kind: 'ok' })
            }, function (caught) { setCompactCfg(function (prev) { if (!prev) return prev; var copy = Object.assign({}, prev); copy[key] = previousVal; return copy }); setError(formatRemoteError(caught)); notify(formatRemoteError(caught), { kind: 'error' }) })
          })
        }

        function commitThreshold(rawText) {
          if (sliderTimerRef.current) { clearTimeout(sliderTimerRef.current); sliderTimerRef.current = null }
          var parsed = parseCompactThreshold(rawText)
          if (!parsed.ok) {
            setThresholdFieldErr(parsed.error)
            return Promise.resolve(false)
          }
          setThresholdFieldErr(null)
          if (compactCfg && parsed.percent === (compactCfg.thresholdPercent || 0)) {
            if (!thresholdInputFocusedRef.current) setThresholdDraft(parsed.percent > 0 ? String(parsed.percent) : '')
            return Promise.resolve(true)
          }
          compactRefreshSeqRef.current += 1
          return runWithPending('threshold', function () {
            return callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsSet', thresholdPercent: parsed.percent })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setThresholdFieldErr(out.error); return false }
              applyCompactPayload(out.data)
              flashThresholdSaved()
              return true
            }, function (caught) { setThresholdFieldErr(formatRemoteError(caught)); return false })
          })
        }

        function commitThresholdTokens(rawText) {
          var text = String(rawText == null ? '' : rawText).trim()
          var tokens = text === '' ? 0 : Number(text)
          if (!Number.isInteger(tokens) || tokens < 0) {
            setThresholdTokensErr('绝对阈值需为非负整数（留空或 0 清除）')
            return Promise.resolve(false)
          }
          setThresholdTokensErr(null)
          if (compactCfg && tokens === (compactCfg.thresholdTokens || 0)) return Promise.resolve(true)
          compactRefreshSeqRef.current += 1
          return runWithPending('threshold-tokens', function () {
            return callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsSet', thresholdTokens: tokens })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setThresholdTokensErr(out.error); return false }
              applyCompactPayload(out.data)
              flashThresholdSaved()
              return true
            }, function (caught) { setThresholdTokensErr(formatRemoteError(caught)); return false })
          })
        }

        function renderSubagentModelSyncCard() {
          var model = subagentModelSyncCardModel(compactCfg.subagentModelSync)
          return createElement(KtCard, {
            title: '子 agent 模型授权',
            icon: 'shield',
            iconTone: model.mode === 'off' ? 'neutral' : 'accent',
          },
            createElement('div', { role: 'group', 'aria-label': '子 agent 模型同步', 'data-kt-subagent-sync-group': '', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
              model.options.map(function (opt) {
                return createElement(KtBtn, {
                  key: opt.value,
                  size: 'sm',
                  variant: opt.selected ? 'primary' : 'outline',
                  disabled: isPending('subagentModelSync') || opt.selected,
                  'aria-pressed': opt.selected,
                  'data-kt-subagent-sync': opt.value,
                  onClick: function () { toggleCompactFlag('subagentModelSync', opt.value, { success: '已保存子 agent 模型同步设置' }) },
                }, opt.label)
              })),
            model.consequence ? createElement('p', { className: 'kt-r-card-sub', 'data-kt-subagent-sync-consequence': '', style: { margin: '10px 0 0' } }, model.consequence) : null)
        }

        function onSliderInput(nextVal) {
          var v = Number(nextVal)
          setSliderPreview(v)
          setThresholdFieldErr(null)
          if (!thresholdInputFocusedRef.current) setThresholdDraft(String(v))
          if (sliderTimerRef.current) clearTimeout(sliderTimerRef.current)
          sliderTimerRef.current = setTimeout(function () {
            sliderTimerRef.current = null
            setSliderPreview(null)
            void commitThreshold(String(v))
          }, 550)
        }

        function commitSliderNow() {
          if (sliderPreview === null) return
          if (sliderTimerRef.current) { clearTimeout(sliderTimerRef.current); sliderTimerRef.current = null }
          var v = sliderPreview
          setSliderPreview(null)
          void commitThreshold(String(v))
        }

        function openPreserveEditor(seedText) {
          var current = typeof preserveDraft === 'string' && preserveEditing ? preserveDraft : (compactCfg && typeof compactCfg.preserveContent === 'string' ? compactCfg.preserveContent : '')
          var nextText = current
          if (typeof seedText === 'string' && seedText !== '') {
            if (current.indexOf(seedText.trim()) !== -1) {
              nextText = current
            } else {
              nextText = current.trim() === '' ? seedText : (current.replace(/\s+$/u, '') + '\n' + seedText)
            }
          } else if (!preserveEditing) {
            nextText = current
          }
          setPreserveDraft(nextText)
          setPreserveErr(null)
          setPreserveEditing(true)
          setTimeout(function () { if (preserveTextareaRef.current) preserveTextareaRef.current.focus() }, 30)
        }

        function savePreserveDoc(text) {
          setPreserveErr(null)
          void runWithPending('preserve-doc', function () {
            return callTidy('tidyCall', [JSON.stringify({ op: 'preserveDocSet', content: text })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setPreserveErr(out.error); notify(out.error, { kind: 'error' }); return }
              applyCompactPayload(out.data)
              setPreserveEditing(false)
              setConfirm(function (cur) { return cur && cur.kind === 'clearPreserve' ? null : cur })
              notify(text.trim() === '' ? '已移除自定义保留要求' : '保留要求已保存，之后每次压缩自动追加', { kind: 'ok' })
            }, function (caught) { setPreserveErr(formatRemoteError(caught)); notify(formatRemoteError(caught), { kind: 'error' }) })
          })
        }

        function copyPreservePath() {
          if (!compactCfg || !compactCfg.preservePath) return
          var p = compactCfg.preservePath
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(p).then(function () {
              setCopied(true)
              if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
              copyTimerRef.current = setTimeout(function () { setCopied(false) }, 1800)
            }, function () { notify('复制失败，请手动选择路径复制', { kind: 'warn' }) })
          }
        }

        function startPreserveAgent() {
          var prompt = buildPreserveAgentPrompt(compactCfg ? compactCfg.preservePath : '')
          runtime.startSessionWithDraft(prompt)
        }
