  // ============================================================================
  // client/src/01-rewind-model.js — 撤回/回退标记、隐藏区间与渲染文档定义（纯函数，Node 可测）
  // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
  // ============================================================================
  // ---------------------------------------------------------------------------
  // 纯函数区（可在 Node 下单测；不触碰 window/document）。
  // ---------------------------------------------------------------------------

  var PACKAGE = 'dsh-kt-rewind'
  var PROJECTION_KEY = 'kt-rewind'
  var MARKER_KIND = 'kt-rewind-marker'
  var COMPACT_KIND = 'kt-rewind-compact'
  var PLUGIN_SOURCE_KIND = 'plugin:kt-rewind'
  var COMPACT_SOURCE_KIND = 'plugin:kt-rewind-compact'

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value)
  }

  function isRewindMarkerEvent(event) {
    return !!(event
      && event.type === 'user/message'
      && event.data
      && event.data.source
      && event.data.source.kind === PLUGIN_SOURCE_KIND
      && event.surfaceOp
      && event.surfaceOp.op === 'replace')
  }

  function isCompactDocEvent(event) {
    return !!(event
      && event.type === 'user/message'
      && event.data
      && event.data.source
      && event.data.source.kind === COMPACT_SOURCE_KIND
      && event.surfaceOp
      && event.surfaceOp.op === 'replace')
  }

  /** 投影 wire 形状 → 规范化区间数组（过滤坏项，按 startSeq 排序）。 */
  function extractHiddenRanges(projection) {
    if (!projection || typeof projection !== 'object') return []
    var list = Array.isArray(projection.hidden) ? projection.hidden : []
    var out = []
    for (var i = 0; i < list.length; i++) {
      var item = list[i]
      if (!item || typeof item !== 'object') continue
      var startSeq = item.startSeq
      var endSeq = item.endSeq
      if (!isFiniteNumber(startSeq) || !isFiniteNumber(endSeq)) continue
      if (endSeq < startSeq) continue
      var entry = {
        startSeq: startSeq,
        endSeq: endSeq,
        markerSeq: isFiniteNumber(item.markerSeq) ? item.markerSeq : undefined,
      }
      if (Array.isArray(item.seqs)) entry.seqs = item.seqs.filter(isFiniteNumber)
      if (item.stats && typeof item.stats === 'object') entry.stats = item.stats
      out.push(entry)
    }
    out.sort(function (a, b) {
      return a.startSeq - b.startSeq || a.endSeq - b.endSeq
    })
    return out
  }

  /** seq 是否落在任一 hidden 区间内（端点包含）。 */
  function isSeqHidden(ranges, seq) {
    if (!Array.isArray(ranges) || !isFiniteNumber(seq)) return false
    for (var i = 0; i < ranges.length; i++) {
      var range = ranges[i]
      if (Array.isArray(range.seqs) && range.seqs.indexOf(seq) !== -1) return true
      if (seq >= range.startSeq && seq <= range.endSeq) return true
    }
    return false
  }

  /** 在给定用户消息 seq 中取未被隐藏的最大 seq（用于判断最后一条可见用户消息）。 */
  function lastVisibleUserSeqOf(userSeqs, ranges) {
    if (!Array.isArray(userSeqs)) return undefined
    var max
    for (var i = 0; i < userSeqs.length; i++) {
      var seq = userSeqs[i]
      if (!isFiniteNumber(seq)) continue
      if (isSeqHidden(ranges, seq)) continue
      if (max === undefined || seq > max) max = seq
    }
    return max
  }

  /**
   * 从 useChat 快照节点（ChatConversationViewNode[]）挑出应隐藏的节点 key。
   * anchorSeq 落在任一 hidden 区间内即隐藏；分隔条节点只在被后来的回退覆盖（其 seq 落在新区间）时隐藏。
   */
  function turnOfViewNode(node) {
    if (!node || !node.location || typeof node.location !== 'object') return undefined
    var loc = node.location
    if (loc.kind === 'step' && loc.turn && typeof loc.turn === 'object' && isFiniteNumber(loc.turn.turn)) return loc.turn.turn
    if (loc.kind === 'turn' && loc.turn && typeof loc.turn === 'object' && isFiniteNumber(loc.turn.turn)) return loc.turn.turn
    if (isFiniteNumber(loc.turn)) return loc.turn
    return undefined
  }

  /**
   * 宿主合成节点的 anchorSeq 带小数偏移（见 dsh-client-ui-chat 的 CHAT_SYNTHETIC_SEQ_OFFSETS）：
   * turn-process = controlAnchorSeq - 0.1；中断补全 assistant = boundary.seq - 0.9；
   * 中断补全 tool-result = interruptedAt.seq - 0.8；turn-tail = data.seq + 0.1；
   * turn-max-tokens = finalNode.seq + 0.05。它们属于哪个真实事件 seq 就按哪个 seq 判定隐藏，
   * 否则负数偏移会落到区间起点之前（如 89.9 < 90），在已删除/已回退的位置留下空的「已完成」过程卡。
   */
  function owningAnchorSeq(node) {
    var anchor = node.anchorSeq
    if (!isFiniteNumber(anchor) || Math.floor(anchor) === anchor) return anchor
    if (node.kind === 'turn-tail' || node.kind === 'turn-max-tokens') return Math.floor(anchor)
    return Math.ceil(anchor)
  }

  function computeHiddenNodeKeys(nodes, ranges) {
    if (!Array.isArray(nodes) || !Array.isArray(ranges) || ranges.length === 0) return []
    var keys = []
    var seen = Object.create(null)
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      if (!node || typeof node.key !== 'string') continue
      // 部分过程卡（失败提示、回合尾部）没有 anchorSeq，只能靠回合号兜底，
      // 不能因为缺 anchorSeq 就直接跳过，否则回退后它们会残留在界面上。
      var hasAnchor = isFiniteNumber(node.anchorSeq)
      var anchorSeq = hasAnchor ? owningAnchorSeq(node) : undefined
      var hit = hasAnchor && isSeqHidden(ranges, anchorSeq)
      if (!hit) {
        var nodeTurn = turnOfViewNode(node)
        if (nodeTurn !== undefined) {
          for (var r = 0; r < ranges.length; r++) {
            var range = ranges[r]
            if (!isFiniteNumber(range.turn)) continue
            if (range.turn !== nodeTurn) continue
            // 我们自己的分隔条 marker 不因回合匹配而被隐藏
            if (hasAnchor && node.anchorSeq === range.markerSeq) continue
            // 「回退到此」保留选中的消息，只移除其后的内容；同轮里 seq 早于移除起点的节点必须留下
            // （本区间抬高的 endSeq 已把它们排除在外，回合兜底不能反过来吞掉它们）。
            if (hasAnchor && anchorSeq < range.startSeq) continue
            hit = true
            break
          }
        }
      }
      if (!hit) continue
      if (seen[node.key] === true) continue
      seen[node.key] = true
      keys.push(node.key)
    }
    // 「操作栏 + 用量」尾巴（turn-tail）只该跟着可见的助手侧内容出现：删除单条助手回复或
    // 「回退到此」移除回复后，不能留下只有复制/点赞/用量数字的孤立空工具条。
    // 判定口径：同轮仍有任一可见的助手侧节点（assistant-step / 工具过程 / 报错卡等）就保留尾巴；
    // 只剩用户消息、分隔条、turn-process 等非助手内容时一并隐藏。
    var visibleAssistantByTurn = Object.create(null)
    var tailNodes = []
    for (var n = 0; n < nodes.length; n++) {
      var viewNode = nodes[n]
      if (!viewNode || typeof viewNode.key !== 'string') continue
      var viewTurn = turnOfViewNode(viewNode)
      if (!isFiniteNumber(viewTurn)) continue
      if (viewNode.kind === 'turn-tail') { tailNodes.push({ key: viewNode.key, turn: viewTurn }); continue }
      if (viewNode.kind === 'user' || viewNode.kind === 'steering' || viewNode.kind === 'turn-process' || viewNode.kind === MARKER_KIND) continue
      if (seen[viewNode.key] !== true) visibleAssistantByTurn[viewTurn] = true
    }
    for (var q = 0; q < tailNodes.length; q++) {
      var tail = tailNodes[q]
      if (visibleAssistantByTurn[tail.turn] === true || seen[tail.key] === true) continue
      seen[tail.key] = true
      keys.push(tail.key)
    }
    return keys
  }

  /**
   * 挑出「整轮节点都已被隐藏」的轮号。
   *
   * DSH 把一个 step run 的工具过程包在 ChatGroupSeat 里（宿主
   * dsh-client-ui-chat/src/client/chat/ChatGroupSeat.tsx:195-196）：容器根只有
   * data-chat-group-key / data-chat-anchor-key / data-chat-turn，没有 data-chat-node-key，
   * 组头文案（ProcessGroupHeader）来自宿主分组状态。所以成员行全 display:none 后，
   * 「执行了命令，已读取图片」这类旧汇总仍留在流里；整轮被移除时必须按轮号连容器一起隐藏。
   *
   * 判定口径：该轮解析得出的每个节点都已不可见。部分隐藏（如「回退到此」保留同轮
   * 选中消息）的轮次不能收进来，否则按轮号隐藏会连累保留的消息。
   * 我们自己的回退/重试分隔条（MARKER_KIND）被设计成保持可见，不参与判定。
   *
   * 「已不可见」有两种来源：节点 key 在 hiddenKeys 里；或者节点用合成 anchorSeq
   * （宿主 CHAT_SYNTHETIC_SEQ_OFFSETS 的负偏移，如 turn-process 控制行的
   * controlAnchorSeq - 0.1）落在隐藏区间起点之前不足 1 个 seq 的位置——这类行跟着所属
   * 事件走，事件被隐藏时行也不会出现。
   *
   * @param {ReadonlyArray<object>} nodes - useChat 快照节点。
   * @param {ReadonlyArray<string>} hiddenKeys - computeHiddenNodeKeys 的结果。
   * @param {ReadonlyArray<object>} [ranges] - 生效后的隐藏区间（computeEffectiveUiRanges 的结果）。
   * @returns {Set<number>} 整轮隐藏的轮号集合（无命中返回空集合）。
   */
  function computeFullyHiddenTurns(nodes, hiddenKeys, ranges) {
    var turns = new Set()
    if (!Array.isArray(nodes) || nodes.length === 0) return turns
    var hidden = Object.create(null)
    if (Array.isArray(hiddenKeys)) {
      for (var k = 0; k < hiddenKeys.length; k++) hidden[hiddenKeys[k]] = true
    }
    var starts = []
    if (Array.isArray(ranges)) {
      for (var r = 0; r < ranges.length; r++) {
        if (ranges[r] && isFiniteNumber(ranges[r].startSeq)) starts.push(ranges[r].startSeq)
      }
    }
    function nodeHidden(node) {
      if (hidden[node.key] === true) return true
      if (starts.length === 0 || !isFiniteNumber(node.anchorSeq)) return false
      for (var s = 0; s < starts.length; s++) {
        if (node.anchorSeq < starts[s] && starts[s] - node.anchorSeq < 1) return true
      }
      return false
    }
    // every[turn]：该轮每个节点都已被隐藏（出现任一未隐藏节点即置 false）
    var every = Object.create(null)
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      if (!node || typeof node.key !== 'string') continue
      if (node.kind === MARKER_KIND) continue
      var nodeTurn = turnOfViewNode(node)
      if (!isFiniteNumber(nodeTurn)) continue
      if (nodeHidden(node)) {
        if (every[nodeTurn] === undefined) every[nodeTurn] = true
      } else {
        every[nodeTurn] = false
      }
    }
    for (var turn in every) {
      if (every[turn] === true) turns.add(Number(turn))
    }
    return turns
  }

  function markerNodeText(node) {
    if (!node || typeof node !== 'object') return ''
    var d = node.data && typeof node.data === 'object' ? node.data : null
    // 生产形状：buildMarkerState 把文案放进 data.text，buildViewNode 原样挂到节点上（不 reshape），
    // 分隔条渲染器读的也是它。其余形状只作兼容旧快照/测试夹具的兜底。
    if (d && typeof d.text === 'string' && d.text !== '') return d.text
    var blocks = (d && Array.isArray(d.content) && d.content)
      || (d && d.message && Array.isArray(d.message.content) && d.message.content)
      || (Array.isArray(node.content) ? node.content : null)
    if (Array.isArray(blocks)) return blocks.map(function (b) { return (b && b.text) || '' }).join(' ')
    if (typeof node.text === 'string') return node.text
    return ''
  }

  /**
   * 为「删除整轮」标记补充所属回合号与完整日志区间（覆盖 turn/start 到 turn/end 之间所有卡片），
   * 纯客户端渲染层计算，HMR 立即生效，不依赖 sessionProjections apply 换代缓存。
   */
  function computeEffectiveUiRanges(nodes, ranges) {
    if (!Array.isArray(ranges)) return []
    var list = Array.isArray(nodes) ? nodes.filter(function (n) { return n && isFiniteNumber(n.anchorSeq) }) : []
    return ranges.map(function (range) {
      var base = { startSeq: range.startSeq, endSeq: range.endSeq, markerSeq: range.markerSeq }
      if (Array.isArray(range.seqs)) base.seqs = range.seqs
      if (!isFiniteNumber(range.markerSeq)) return base
      var markerNode = null
      var anchorNode = null
      for (var i = 0; i < list.length; i++) {
        if (list[i].anchorSeq === range.markerSeq) markerNode = list[i]
        if (list[i].anchorSeq === range.startSeq) anchorNode = list[i]
      }
      if (!markerNode) return base
      var txt = markerNodeText(markerNode)
      // 删除整轮 / 删除单条 / 回退 / 重试 四种标记都发生在「标记之前的内容不再属于上下文」的位置上：
      // 抬到 markerSeq - 1 是历史会话（日志里没有 hide-range 记录）的兜底，
      // 否则只靠 projection 的精确区间会漏掉挂在 turn/attempt seq 上的报错卡与过程卡。
      var extendsBackstop = txt.indexOf('此处的一轮对话') === 0
        || txt.indexOf('此前的对话已在此处回退') === 0
        || txt.indexOf('本轮已重试') === 0
      if (!extendsBackstop) return base
      base.endSeq = Math.max(base.endSeq, range.markerSeq - 1)
      var turnNum = turnOfViewNode(anchorNode)
      if (turnNum === undefined) {
        for (var j = 0; j < list.length; j++) {
          if (list[j].anchorSeq >= range.startSeq && list[j].anchorSeq <= range.endSeq) {
            var t = turnOfViewNode(list[j])
            if (t !== undefined) { turnNum = t; break }
          }
        }
      }
      if (turnNum !== undefined) base.turn = turnNum
      return base
    })
  }

  /** projection.handoff → 规范化提示（无效返回 null）。 */
  function extractHandoffPrompt(projection) {
    if (!projection || typeof projection !== 'object') return null
    var raw = projection.handoff
    if (!raw || typeof raw !== 'object') return null
    if (typeof raw.to !== 'string' || raw.to === '') return null
    if (!isFiniteNumber(raw.seq)) return null
    return {
      to: raw.to,
      title: typeof raw.title === 'string' ? raw.title : '',
      seq: raw.seq,
      time: isFiniteNumber(raw.time) ? raw.time : 0,
      open: raw.open === true,
    }
  }

  /** 交接自动打开窗口（毫秒）；超期的记录不再自动跳转（避免刷新后旧记录反复跳）。 */
  var HANDOFF_OPEN_WINDOW_MS = 120000

  /**
   * 是否应自动打开新会话：open=true、未处理过同一 seq、记录在 120 秒窗口内。
   * @param {{to: string, seq: number, time: number, open: boolean} | null} handoff - 提示。
   * @param {number} now - 当前时间戳。
   * @param {number | undefined} lastSeq - 本标签页已处理过的 seq。
   * @returns {boolean} 是否打开。
   */
  function shouldAutoOpenHandoff(handoff, now, lastSeq) {
    if (!handoff || handoff.open !== true) return false
    if (isFiniteNumber(lastSeq) && lastSeq === handoff.seq) return false
    if (!isFiniteNumber(now)) return false
    if (!isFiniteNumber(handoff.time) || handoff.time <= 0) return false
    if (now - handoff.time > HANDOFF_OPEN_WINDOW_MS) return false
    return true
  }

  /** 子代理/侧边会话不提供交接入口（与 host 的 checkHandoffSourceHeader 同口径）。 */
  function isHandoffBlockedOrigin(origin) {
    return origin === 'subagent' || origin === 'side'
  }

  /** 字节数 → 人类可读文本（与宿主 formatBytes 同口径）。 */
  function formatBytesText(bytes) {
    var value = isFiniteNumber(Number(bytes)) ? Math.max(0, Number(bytes)) : 0
    if (value < 1024) return Math.trunc(value) + ' B'
    var units = ['KB', 'MB', 'GB', 'TB']
    var size = value / 1024
    var unit = 0
    while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
    return (size >= 100 ? size.toFixed(0) : size.toFixed(1)) + ' ' + units[unit]
  }

  /** 会话 id / 回收站 id 的短展示。 */
  function shortIdText(id, length) {
    var text = String(id == null ? '' : id).replace(/^session-/, '')
    var n = isFiniteNumber(length) && length > 0 ? Math.floor(length) : 8
    return text.length > n ? text.slice(0, n) + '…' : text
  }

  /** 时间戳 → 本地化短时间文本。 */
  function formatTimeText(ms) {
    if (!isFiniteNumber(ms) || ms <= 0) return '—'
    try {
      var d = new Date(ms)
      var pad = function (n) { return n < 10 ? '0' + n : String(n) }
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    } catch {
      return '—'
    }
  }

  /** CSS 属性选择器字符串值转义（反斜杠 / 引号 / 控制空白）。 */
  function escapeCssAttributeValue(value) {
    return String(value)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\a ')
      .replace(/\r/g, '\\d ')
      .replace(/\f/g, '\\c ')
      .split('\u0000').join('\uFFFD')
  }

  /**
   * 生成隐藏旧行的样式表文本；空列表返回空串。
   * 第二个参数是 computeFullyHiddenTurns 的结果（可选，保持向后兼容）：
   * 每个整轮隐藏的轮号追加一条 ChatGroupSeat 容器规则，把工具过程分组头一起收起。
   */
  function buildHideCss(keys, fullyHiddenTurns) {
    var parts = []
    if (Array.isArray(keys)) {
      for (var i = 0; i < keys.length; i++) {
        if (typeof keys[i] !== 'string' || keys[i] === '') continue
        parts.push('[data-chat-node-key="' + escapeCssAttributeValue(keys[i]) + '"]{display:none !important;}')
      }
    }
    var turns = []
    if (fullyHiddenTurns instanceof Set) {
      fullyHiddenTurns.forEach(function (turn) { turns.push(turn) })
    } else if (Array.isArray(fullyHiddenTurns)) {
      turns = fullyHiddenTurns
    }
    turns = turns.filter(function (turn) { return isFiniteNumber(turn) })
    turns.sort(function (left, right) { return left - right })
    for (var t = 0; t < turns.length; t++) {
      parts.push('[data-chat-group-key][data-chat-turn="' + escapeCssAttributeValue(turns[t]) + '"]{display:none !important;}')
    }
    return parts.join('\n')
  }

  /** 取消息内容里的纯文本（user 的 type:'text' 与 assistant 的 kind:'text' 都兼容）。 */
  function textFromBlocks(blocks) {
    if (!Array.isArray(blocks)) return ''
    var parts = []
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i]
      if (!block || typeof block !== 'object') continue
      if ((block.type === 'text' || block.kind === 'text') && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
    return parts.join('\n').trim()
  }

  /** 从 Chat 节点提取可展示 / 可回填的原文。 */
  function extractNodeText(node) {
    if (!node || typeof node !== 'object') return ''
    var data = node.data || {}
    if (node.kind === 'user' || node.kind === 'steering') return textFromBlocks(data.content)
    if (node.kind === 'assistant-step') {
      if (data.finalNode) return textFromBlocks(data.finalNode.blocks)
      return textFromBlocks(data.blocks)
    }
    if (data.content) return textFromBlocks(data.content)
    if (data.blocks) return textFromBlocks(data.blocks)
    return ''
  }

  /** 单行化 + 截断，仅用于确认弹窗预览。 */
  function previewText(text, maxLen) {
    var limit = isFiniteNumber(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 160
    var normalized = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
    if (normalized.length <= limit) return normalized
    return normalized.slice(0, limit - 1) + '…'
  }

  function previewOfNode(node, maxLen) {
    return previewText(extractNodeText(node), maxLen)
  }

  /** messageId（槽位 owner 给的是 durable id）→ Chat 节点。 */
  function resolveNodeByMessageId(nodes, messageId) {
    if (!Array.isArray(nodes) || typeof messageId !== 'string' || messageId === '') return undefined
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      if (!node || !node.data) continue
      if (node.kind === 'user' && node.data.messageId === messageId) return node
      if (node.kind === 'assistant-step' && node.data.finalNode && node.data.finalNode.messageId === messageId) return node
    }
    return undefined
  }

  /** 节点 → 宿主 remote 需要的事件 seq。 */
  function seqOfNode(node) {
    if (!node || !node.data) return undefined
    if (node.kind === 'user' || node.kind === 'steering') {
      return isFiniteNumber(node.data.seq) ? node.data.seq : undefined
    }
    if (node.kind === 'assistant-step') {
      var finalNode = node.data.finalNode
      return finalNode && isFiniteNumber(finalNode.seq) ? finalNode.seq : undefined
    }
    return undefined
  }

  function resolveMessageSeq(nodes, messageId) {
    return seqOfNode(resolveNodeByMessageId(nodes, messageId))
  }

  function formatRemoteError(error) {
    if (error == null) return '未知错误'
    if (typeof error === 'string') return error
    if (typeof error === 'object') {
      var code = typeof error.code === 'string' ? error.code : ''
      var message = typeof error.message === 'string' ? error.message : ''
      if (code && message) return code + ': ' + message
      if (message) return message
      if (code) return code
      try { return JSON.stringify(error) } catch { return String(error) }
    }
    return String(error)
  }

  /**
   * 归一化两层返回：外层 RemoteResult { ok, value|error }，内层业务
   * { ok:true, affected, text? } | { ok:false, error }。
   */
  function normalizeRemoteOutcome(result) {
    if (result && typeof result === 'object' && result.ok === false) {
      return { ok: false, error: formatRemoteError(result.error) }
    }
    if (!result || typeof result !== 'object' || result.ok !== true) {
      return { ok: false, error: '远端未返回有效结果' }
    }
    var value = result.value
    if (value && typeof value === 'object' && value.ok === false) {
      return { ok: false, error: formatRemoteError(value.error) }
    }
    if (value && typeof value === 'object') return { ok: true, value: value }
    return { ok: true, value: {} }
  }

  /** 回退标记事件 → 节点 payload。 */
  function buildMarkerState(event) {
    if (!isRewindMarkerEvent(event)) return null
    var op = event.surfaceOp || {}
    return {
      seq: isFiniteNumber(event.seq) ? event.seq : 0,
      startSeq: isFiniteNumber(op.startSeq) ? op.startSeq : undefined,
      endSeq: isFiniteNumber(op.endSeq) ? op.endSeq : undefined,
      text: textFromBlocks(event.data && event.data.content),
    }
  }

  /** 压缩交接文档替换事件 → 节点 payload。 */
  function buildCompactDocState(event) {
    if (!isCompactDocEvent(event)) return null
    var op = event.surfaceOp || {}
    return {
      seq: isFiniteNumber(event.seq) ? event.seq : 0,
      startSeq: isFiniteNumber(op.startSeq) ? op.startSeq : undefined,
      endSeq: isFiniteNumber(op.endSeq) ? op.endSeq : undefined,
      text: textFromBlocks(event.data && event.data.content),
    }
  }

  /** 压缩交接文档的自定义会话节点 Definition（让 replace 消息在聊天界面可见）。 */
  function createCompactDocDefinition() {
    return {
      kind: COMPACT_KIND,
      target: 'chat',
      match: function (event) {
        if (!isCompactDocEvent(event) || !isFiniteNumber(event.seq)) return null
        return { id: 'kt-rewind-compact:' + String(event.seq), role: 'start' }
      },
      start: function (_context, match) {
        return buildCompactDocState(match.event)
      },
      update: function (context) {
        return context.state
      },
      buildViewNode: function (context) {
        var state = context.state
        if (!state) return null
        var start = context.start
        return {
          key: context.key,
          kind: COMPACT_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: state.seq,
          location: start ? start.location : { kind: 'unresolved' },
          visibility: 'visible',
          groupTree: 'turn',
          data: state,
        }
      },
    }
  }

  /** 自定义会话节点 Definition（对照 inherited-history.ts 的形状）。 */
  function createMarkerDefinition() {
    return {
      kind: MARKER_KIND,
      target: 'chat',
      match: function (event) {
        if (!isRewindMarkerEvent(event) || !isFiniteNumber(event.seq)) return null
        return { id: 'kt-rewind:' + String(event.seq), role: 'start' }
      },
      start: function (_context, match) {
        return buildMarkerState(match.event)
      },
      update: function (context) {
        return context.state
      },
      buildViewNode: function (context) {
        var state = context.state
        if (!state) return null
        var start = context.start
        return {
          key: context.key,
          kind: MARKER_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: state.seq,
          location: start ? start.location : { kind: 'unresolved' },
          visibility: 'visible',
          groupTree: 'turn',
          data: state,
        }
      },
    }
  }
