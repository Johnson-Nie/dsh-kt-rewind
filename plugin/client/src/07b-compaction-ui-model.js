      // ============================================================================
      // client/src/07b-compaction-ui-model.js — 压缩账目行与压缩状态行客户端纯模型（#11 #13）
      // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
      // 浏览器包不能 ESM import lib；此处镜像 lib/compaction-stats.mjs 与 lib/compact-flow.mjs 的纯输出，
      // 并由 client 测试逐例对照 lib 实现保证一致。
      // ============================================================================
      var KT_COMPACTION_MODES = ['manual', 'auto', 'precompact-hit']
      var KT_COMPACT_CANCELLED_TEXT = '已取消，上下文未变'
      var KT_COMPACT_NOT_RUNNING_TEXT = '当前没有进行中的手动压缩；自动接管压缩不提供取消'
      var KT_COMPACT_FEEDBACK_TIMEOUT_MS = 6000

      function compactFiniteNonNegative(value) {
        var n = typeof value === 'number' ? value : Number(value)
        if (!Number.isFinite(n) || n < 0) return undefined
        return Math.round(n)
      }

      function compactNormalizeStats(stats) {
        if (!stats || typeof stats !== 'object') return undefined
        var mode = KT_COMPACTION_MODES.indexOf(stats.mode) !== -1 ? stats.mode : undefined
        var stepsSummarized = compactFiniteNonNegative(stats.stepsSummarized)
        var tokensBefore = compactFiniteNonNegative(stats.tokensBefore)
        var tokensAfter = compactFiniteNonNegative(stats.tokensAfter)
        var summaryTokens = compactFiniteNonNegative(stats.summaryTokens)
        var durationMs = compactFiniteNonNegative(stats.durationMs)
        if (mode === undefined || stepsSummarized === undefined || tokensBefore === undefined || durationMs === undefined) return undefined
        var out = { mode: mode, stepsSummarized: stepsSummarized, tokensBefore: tokensBefore, durationMs: durationMs }
        if (tokensAfter !== undefined) out.tokensAfter = tokensAfter
        if (summaryTokens !== undefined) out.summaryTokens = summaryTokens
        return out
      }

      function compactFormatTokenCount(value) {
        var n = compactFiniteNonNegative(value)
        if (n === undefined) return '—'
        if (n < 1000) return String(n)
        if (n < 1000000) return (n / 1000).toFixed(1) + 'k'
        return (n / 1000000).toFixed(1) + 'M'
      }

      function compactFormatDuration(ms) {
        var n = compactFiniteNonNegative(ms)
        if (n === undefined) return '—'
        var seconds = n / 1000
        if (seconds < 60) {
          var rounded = Math.round(seconds * 10) / 10
          return (Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)) + 's'
        }
        var whole = Math.round(seconds)
        return Math.floor(whole / 60) + 'm' + String(whole % 60).padStart(2, '0') + 's'
      }

      /** 与 lib/compaction-stats.mjs#formatCompactionStatsLine 同输出；旧日志/缺失必填返回空串。 */
      function compactFormatStatsLine(stats) {
        var normalized = compactNormalizeStats(stats)
        if (!normalized) return ''
        var context = '上下文 ' + compactFormatTokenCount(normalized.tokensBefore)
        if (normalized.tokensAfter !== undefined) context += ' → ~' + compactFormatTokenCount(normalized.tokensAfter)
        if (normalized.summaryTokens !== undefined) context += '（摘要 ' + compactFormatTokenCount(normalized.summaryTokens) + '）'
        var line = normalized.stepsSummarized + ' 步已摘要 · ' + context + '· 耗时 ' + compactFormatDuration(normalized.durationMs)
        if (normalized.mode === 'precompact-hit') line += ' · 预写命中'
        return line
      }

      /** 与 lib/compaction-stats.mjs#buildCompactionStatsViewModel 同输出。 */
      function compactStatsViewModel(stats) {
        var normalized = compactNormalizeStats(stats)
        if (!normalized) return { visible: false, line: '', prewrite: false }
        return {
          visible: true,
          line: compactFormatStatsLine(normalized),
          mode: normalized.mode,
          prewrite: normalized.mode === 'precompact-hit',
        }
      }

      /** 从 projection hidden 区间收集带 stats 的账目条目（仅 vm.visible 的区间；旧日志无 stats 不产生条目）。 */
      function compactStatsEntries(projection) {
        var ranges = extractHiddenRanges(projection)
        var out = []
        for (var i = 0; i < ranges.length; i++) {
          var range = ranges[i]
          if (!range || !range.stats) continue
          var vm = compactStatsViewModel(range.stats)
          if (!vm.visible) continue
          out.push({ markerSeq: range.markerSeq, line: vm.line, mode: vm.mode, prewrite: vm.prewrite })
        }
        return out
      }

      /** 按 markerSeq 找对应压缩账目行；旧日志/无 stats 返回 null。 */
      function compactStatsLineForMarker(projection, markerSeq) {
        var target = Number(markerSeq)
        if (!Number.isFinite(target)) return null
        var entries = compactStatsEntries(projection)
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].markerSeq === target) return entries[i]
        }
        return null
      }

      function compactProgressText(input) {
        var opts = input || {}
        var source = opts.source === undefined ? 'manual' : opts.source
        var elapsedMs = Math.max(0, Number(opts.nowMs) - Number(opts.startedAt))
        var seconds = Number.isFinite(elapsedMs) ? Math.floor(elapsedMs / 1000) : 0
        return source === 'auto' ? '自动压缩中… ' + seconds + 's' : '压缩中… ' + seconds + 's'
      }

      function compactNormalizeCancelFeedback(result) {
        if (result !== null && typeof result === 'object' && result.ok === true) {
          var okText = typeof result.text === 'string' && result.text.trim() !== ''
            ? result.text
            : typeof result.message === 'string' && result.message.trim() !== ''
              ? result.message
              : KT_COMPACT_CANCELLED_TEXT
          return { ok: true, text: okText }
        }
        var error = result !== null && typeof result === 'object'
          ? (typeof result.error === 'string' && result.error.trim() !== '' ? result.error : typeof result.message === 'string' && result.message.trim() !== '' ? result.message : '')
          : ''
        return { ok: false, text: error !== '' ? error : KT_COMPACT_NOT_RUNNING_TEXT }
      }

      /** 与 lib/compact-flow.mjs#buildCompactStatusViewModel 同输出。 */
      function compactStatusViewModel(input) {
        var opts = input || {}
        var running = opts.running === undefined ? null : opts.running
        var nowMs = opts.nowMs === undefined ? Date.now() : opts.nowMs
        var cancelFeedback = opts.cancelFeedback === undefined ? null : opts.cancelFeedback
        if (cancelFeedback !== null && cancelFeedback !== undefined) {
          var feedback = compactNormalizeCancelFeedback(cancelFeedback)
          return { visible: true, state: 'feedback', tone: feedback.ok ? 'success' : 'error', text: feedback.text, action: null }
        }
        if (running !== null && running !== undefined) {
          var source = running.source === 'auto' ? 'auto' : 'manual'
          return {
            visible: true,
            state: 'running',
            tone: 'progress',
            text: compactProgressText({ source: source, startedAt: running.startedAt, nowMs: nowMs }),
            action: source === 'manual' ? { id: 'compactCancel', label: '取消', enabled: true } : null,
          }
        }
        return { visible: false, state: 'idle', tone: 'neutral', text: '', action: null }
      }

      /** 判断命令节点是否是正在运行的手动压缩命令（`/kt-rewind compact …`，排除 `compact cancel`）。 */
      function isManualCompactCommandNode(node) {
        if (!node || node.kind !== 'command' || !node.data) return false
        var data = node.data
        if (data.name !== 'kt-rewind') return false
        if (data.outcome !== null && data.outcome !== undefined) return false
        var args = typeof data.args === 'string' ? data.args.trim() : ''
        if (args !== 'compact' && args.indexOf('compact ') !== 0 && args.indexOf('compact\n') !== 0) return false
        if (args === 'compact cancel') return false
        return true
      }

      /**
       * 从聊天快照节点检测压缩进行态：手动命令节点优先（可取消）；否则看自动压缩运行节点（无取消）。
       * @returns {{source: 'manual' | 'auto', key: string, startedAt?: number} | null}
       */
      function detectCompactRunningFromSnapshot(snapshot) {
        if (!snapshot || !snapshot.nodes || typeof snapshot.nodes.values !== 'function') return null
        var list = Array.from(snapshot.nodes.values())
        var manual = null
        var auto = null
        for (var i = 0; i < list.length; i++) {
          var node = list[i]
          if (!node || !node.data) continue
          if (isManualCompactCommandNode(node)) {
            var commandId = node.data.commandId !== undefined && node.data.commandId !== null ? String(node.data.commandId) : String(node.key || node.data.seq || '')
            manual = {
              source: 'manual',
              key: 'command:' + commandId,
              startedAt: typeof node.data.time === 'number' && Number.isFinite(node.data.time) ? node.data.time : undefined,
            }
            continue
          }
          if (node.kind === 'compaction' && node.data.kind === 'compaction-progress' && node.data.status === 'running') {
            auto = {
              source: 'auto',
              key: 'auto:' + String(node.key || node.anchorSeq || ''),
              startedAt: undefined,
            }
          }
        }
        return manual || auto
      }

      /** 取消调用 tidyCall 的参数 JSON（与现有 tidyCall 通道一致）。 */
      function compactCancelTidyPayload(sessionId) {
        return JSON.stringify({ op: 'compactCancel', sessionId: typeof sessionId === 'string' ? sessionId : String(sessionId == null ? '' : sessionId) })
      }

      /** 归一化 tidyCall compactCancel 的原始返回（{ok,json}|{ok:false,error}）为可回显反馈。 */
      function compactCancelFeedbackFromTidyResult(raw) {
        var outcome = normalizeRemoteOutcome(raw)
        if (!outcome.ok) return compactNormalizeCancelFeedback({ ok: false, error: outcome.error })
        var value = outcome.value || {}
        if (value.ok === false) return compactNormalizeCancelFeedback({ ok: false, error: value.error || '操作失败' })
        var data = {}
        if (typeof value.json === 'string') {
          try { data = JSON.parse(value.json) } catch { return compactNormalizeCancelFeedback({ ok: false, error: '响应 JSON 解析失败' }) }
        }
        if (data && typeof data === 'object' && data.ok === false) return compactNormalizeCancelFeedback({ ok: false, error: data.error })
        return compactNormalizeCancelFeedback({
          ok: true,
          text: data && typeof data === 'object'
            ? (typeof data.message === 'string' && data.message !== '' ? data.message : (typeof data.text === 'string' ? data.text : ''))
            : '',
        })
      }
