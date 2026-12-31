  // ============================================================================
  // client/src/07-action-models.js — 交接图片校验、工具状态与批量结果的纯逻辑
  // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
  // ============================================================================
  /** 批量操作结果摘要：全失败或部分失败给错误文案并列出失败数；0 成功且 0 总数返回 null；成功才给 ok 文案。 */
  function summarizeBatchOutcome(kind, total, okCount, errors) {
    var n = isFiniteNumber(total) ? total : 0
    var ok = isFiniteNumber(okCount) ? okCount : 0
    var errs = Array.isArray(errors) ? errors.filter(function (e) { return typeof e === 'string' && e }) : []
    var fail = Math.max(n - ok, errs.length)
    if (fail > 0) {
      var label = kind === 'restore' ? '恢复' : kind === 'unarchive' ? '找回' : '清理'
      var msg = label + '失败 ' + fail + ' 个'
      if (ok > 0) msg += '（成功 ' + ok + ' 个）'
      if (errs.length > 0) msg += '：' + errs[0]
      return { ok: false, okCount: ok, failCount: fail, message: msg }
    }
    if (ok > 0) {
      var success = kind === 'restore'
        ? '已从回收站恢复 ' + ok + ' 个对话'
        : kind === 'unarchive'
          ? '已撤销归档，找回 ' + ok + ' 个对话'
          : kind === 'purgeExpired'
            ? '已永久清理 ' + ok + ' 个到期条目'
            : '已永久清理 ' + ok + ' 个回收站条目'
      return { ok: true, okCount: ok, failCount: 0, message: success }
    }
    return null
  }

  var HANDOFF_MAX_IMAGES = 6
  var HANDOFF_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

  /** 归一化图片 MIME；不支持返回 null。 */
  function normalizeHandoffImageType(type) {
    if (typeof type !== 'string') return null
    var t = type.trim().toLowerCase()
    if (t === 'image/jpg') t = 'image/jpeg'
    return HANDOFF_IMAGE_MEDIA_TYPES.indexOf(t) !== -1 ? t : null
  }

  /** 校验交接图片列表并清洗 name/base64，估算体积不超过单张 12MB、总计 30MB。 */
  function validateHandoffImageList(list) {
    if (!Array.isArray(list)) return { ok: true, images: [] }
    if (list.length > HANDOFF_MAX_IMAGES) return { ok: false, error: '最多只能添加 ' + HANDOFF_MAX_IMAGES + ' 张图片' }
    var images = []
    var totalBytes = 0
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i]
      var label = item && typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : ('第 ' + (i + 1) + ' 张')
      if (!item || typeof item !== 'object') return { ok: false, error: '图片「' + label + '」数据无效' }
      var mediaType = normalizeHandoffImageType(item.mediaType)
      if (!mediaType) return { ok: false, error: '图片「' + label + '」格式不支持，仅支持 PNG、JPEG、WebP 或 GIF' }
      var data = typeof item.data === 'string' ? item.data.replace(/\s+/g, '') : ''
      if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) {
        return { ok: false, error: '图片「' + label + '」的 base64 数据无效' }
      }
      var bytes = Math.floor(data.length * 0.75)
      if (bytes > 12 * 1024 * 1024) return { ok: false, error: '图片「' + label + '」超过 12MB，请先压缩' }
      totalBytes += bytes
      if (totalBytes > 30 * 1024 * 1024) return { ok: false, error: '图片总大小超过 30MB，请减少图片数量或压缩图片' }
      var rawName = typeof item.name === 'string' ? item.name : ''
      var keptChars = []
      for (var ci = 0; ci < rawName.length; ci++) {
        var code = rawName.charCodeAt(ci)
        if (code > 31 && (code < 127 || code > 159)) keptChars.push(rawName[ci])
      }
      var name = keptChars.join('').trim().slice(0, 80)
      images.push({ name: name || ('image-' + (i + 1)), mediaType: mediaType, data: data })
    }
    return { ok: true, images: images }
  }

  /** 按内容指纹合并图片，超过上限时保留前 maxCount 张并给出提示。 */
  function mergeHandoffImages(current, additions, maxCount) {
    var limit = maxCount || HANDOFF_MAX_IMAGES
    var merged = Array.isArray(current) ? current.slice() : []
    var adds = Array.isArray(additions) ? additions : []
    var seen = {}
    for (var i = 0; i < merged.length; i += 1) {
      var d = merged[i] && typeof merged[i].data === 'string' ? merged[i].data : ''
      seen[d.length + ':' + d.slice(0, 80)] = true
    }
    for (var j = 0; j < adds.length; j += 1) {
      var item = adds[j]
      if (!item || typeof item.data !== 'string' || !item.data) continue
      var key = item.data.length + ':' + item.data.slice(0, 80)
      if (seen[key]) continue
      seen[key] = true
      merged.push(item)
    }
    if (merged.length > limit) {
      return { images: merged.slice(0, limit), error: '最多只能添加 ' + limit + ' 张图片' }
    }
    return { images: merged }
  }

  function toolStatusPillInfo(data) {
    if (!data || typeof data !== 'object') {
      return { label: '工具现状', dotKind: 'idle', title: '查看当前对话可用的工具与 MCP 状态' }
    }
    const active = typeof data.mcpActiveCount === 'number' ? data.mcpActiveCount : 0
    const errors = typeof data.mcpErrorCount === 'number' ? data.mcpErrorCount : 0
    if (errors > 0) return { label: active > 0 ? '工具现状 ' + active : '工具现状', dotKind: 'error', title: '有 MCP 挂载异常，点击查看详情' }
    if (active > 0) return { label: '工具现状 ' + active, dotKind: 'active', title: '当前对话可用 ' + active + ' 个 MCP，点击查看或收回' }
    return { label: '工具现状', dotKind: 'idle', title: '当前对话未挂载 MCP，点击查看工具现状' }
  }

  /**
   * 胶囊是否该出现在输入框下方的 dock 行。
   * 正常态（MCP 全可用、没有待处理的挂载动作）不占位：这一行归 DSH 的上下文环形表，
   * 胶囊常驻会把 ContextMeter 挤掉、还会改变 composer 高度。只有异常和需要用户收尾的
   * 状态（挂载失败 / 挂载中 / 本会话收回 MCP 或禁用工具）才显示，保留恢复入口。
   */
  function toolStatusPillVisible(data) {
    if (!data || typeof data !== 'object') return false
    if (typeof data.mcpErrorCount === 'number' && data.mcpErrorCount > 0) return true
    const servers = Array.isArray(data.servers) ? data.servers : []
    for (const row of servers) {
      if (!row || typeof row !== 'object') continue
      if (row.mountError) return true
      if (row.mountedStatus === 'mounting' || row.mountedStatus === 'loading' || row.mountedStatus === 'error') return true
      if (row.sessionDenied === true) return true
    }
    const tools = Array.isArray(data.tools) ? data.tools : []
    for (const tool of tools) {
      if (tool && tool.enabled === false) return true
    }
    return false
  }

  function toolServerStatusText(row) {
    const r = row || {}
    if (r.mountedStatus === 'mounting' || r.mountedStatus === 'loading') return { text: '挂载中', tone: 'warn' }
    if (r.mountedStatus === 'error') return { text: '挂载失败', tone: 'danger' }
    if (r.sessionDenied) return { text: '本会话已收回', tone: 'muted' }
    if (r.activeForSession) return { text: '本会话可用', tone: 'ok' }
    return { text: r.mode === 'auto' ? '未挂载' : '未启用', tone: 'muted' }
  }

  function filterToolList(list, query) {
    const arr = Array.isArray(list) ? list : []
    const q = String(query || '').trim().toLowerCase()
    if (!q) return arr
    return arr.filter(t => t && (String(t.name || '').toLowerCase().includes(q) || String(t.description || '').toLowerCase().includes(q)))
  }

  function computeOverlayStackBottom(anchorTop, siblingRects, viewportHeight) {
    const base = Math.max(8, viewportHeight - (anchorTop - 8))
    let bottom = base
    const list = Array.isArray(siblingRects) ? siblingRects : []
    for (const r of list) {
      if (!r || !(r.height >= 4) || !(r.width >= 4)) continue
      if (r.top <= anchorTop + 4 && r.bottom >= anchorTop - 360) {
        bottom = Math.max(bottom, viewportHeight - (r.top - 8))
      }
    }
    return Math.round(bottom)
  }

  // 会话忙闲判定：DSH 0.4.1-alpha.1 起 SessionSnapshot.pendingSubmissions 移除，改读 inbox.hasUnsettled；
  // 旧宿主仍用 pendingSubmissions，两条路径都保留。
  function sessionBusyOf(snapshot) {
    if (!snapshot) return false
    var inbox = snapshot.inbox
    var inboxUnsettled = !!(inbox && (inbox.hasUnsettled === true
      || (Array.isArray(inbox.queue) && inbox.queue.length > 0)
      || (Array.isArray(inbox.steering) && inbox.steering.length > 0)))
    var legacyPending = Array.isArray(snapshot.pendingSubmissions) && snapshot.pendingSubmissions.length > 0
    return !!(snapshot.running === true || inboxUnsettled || legacyPending || snapshot.awaitingFirstTurn === true)
  }
