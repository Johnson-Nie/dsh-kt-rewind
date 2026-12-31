  // ============================================================================
  // client/src/06-context-guard-model.js — 上下文守护纯逻辑（横幅/状态/已关闭记录持久化）
  // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
  // ============================================================================
  /** token 估算值格式化：51900 → '51.9K'，950 → '950'。 */
  function formatTokenCount(value) {
    var n = Number(value)
    if (!isFinite(n) || n < 0) return '0'
    n = Math.round(n)
    if (n < 1000) return String(n)
    if (n < 1000000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K'
    return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
  }

  function contextGuardMinTools(data) {
    if (data == null || data.minTools == null || data.minTools === '') return 10
    var m = Number(data.minTools)
    return isFinite(m) && m >= 0 ? m : 10
  }

  function contextGuardDismissed(dismissedMap, serverName) {
    if (!dismissedMap) return false
    if (typeof dismissedMap.has === 'function') return dismissedMap.has(serverName)
    if (Array.isArray(dismissedMap)) return dismissedMap.indexOf(serverName) !== -1
    return dismissedMap[serverName] === true
  }

  /** 挑出当前对话需要展示询问/确认横幅的 server 列表（纯函数）。仅 confirm 项，已确认的 auto 不再返回。 */
  function contextGuardBannerItems(data, dismissedMap) {
    if (!data || typeof data !== 'object' || data.enabled !== true || data.askOnSession !== true) return []
    if (!Array.isArray(data.servers)) return []
    var minTools = contextGuardMinTools(data)
    var out = []
    for (var i = 0; i < data.servers.length; i++) {
      var s = data.servers[i]
      if (!s || typeof s !== 'object' || typeof s.serverName !== 'string' || !s.serverName) continue
      if (contextGuardDismissed(dismissedMap, s.serverName)) continue
      var tc = Number(s.toolCount)
      var qualifies = isFinite(tc) && tc >= minTools
      if (s.mode === 'ask') {
        if (s.canManage !== false && qualifies) out.push(s)
      } else if (s.mode === 'auto' && !s.acknowledged && qualifies) {
        out.push(s)
      }
    }
    return out
  }

  /** 挑出当前对话需要展示按需挂载状态条（loading/connected/error）的已确认 auto server（纯函数）。只受总开关控制。 */
  function contextGuardStatusItems(data, dismissedMap) {
    if (!data || typeof data !== 'object' || data.enabled !== true) return []
    if (!Array.isArray(data.servers)) return []
    var out = []
    for (var i = 0; i < data.servers.length; i++) {
      var s = data.servers[i]
      if (!s || typeof s !== 'object' || typeof s.serverName !== 'string' || !s.serverName) continue
      if (s.mode !== 'auto' || s.acknowledged !== true) continue
      if (s.mountedStatus === 'loading') {
        if (!contextGuardDismissed(dismissedMap, s.serverName + ':loading')) out.push(s)
      } else if (s.mountedStatus === 'connected' && s.activeForSession !== false) {
        if (!contextGuardDismissed(dismissedMap, s.serverName + ':connected')) out.push(s)
      } else if (s.mountedStatus === 'error') {
        if (!contextGuardDismissed(dismissedMap, s.serverName + ':error')) out.push(s)
      }
    }
    return out
  }

  /** 状态条按钮集合（纯函数）：connected/loading 可关闭，error 可重试/忽略。 */
  function contextGuardStatusActions(status) {
    if (status === 'connected') return ['unload', 'dismiss']
    if (status === 'loading') return ['dismiss']
    if (status === 'error') return ['retry', 'dismiss']
    return []
  }

  /** 恢复全局挂载但当前进程 loader 无法热启用时的重启提示（纯函数）。 */
  function contextGuardRestartNotice(data, dismissedMap) {
    if (!data || typeof data !== 'object' || data.enabled !== true) return ''
    if (contextGuardDismissed(dismissedMap, '__restartRequired__')) return ''
    var needed = data.restartRequired === true
      || (Array.isArray(data.servers) && data.servers.some(function (s) { return s && s.restartRequired === true }))
    return needed ? '已恢复全局挂载，重启 DSH 后生效' : ''
  }

  /** 参与「已挂载成功」5 秒自动隐藏的 serverName 指纹串（排序去重，轮询刷新不重置计时）。 */
  function contextGuardConnectedAutoHideKey(statusItems, dismissedMap) {
    if (!Array.isArray(statusItems)) return ''
    var seen = Object.create(null)
    var names = []
    for (var i = 0; i < statusItems.length; i++) {
      var s = statusItems[i]
      if (!s || s.mountedStatus !== 'connected' || typeof s.serverName !== 'string') continue
      if (seen[s.serverName] || contextGuardDismissed(dismissedMap, s.serverName + ':connected')) continue
      seen[s.serverName] = true
      names.push(s.serverName)
    }
    names.sort()
    return names.join(',')
  }

  /** 关闭某条状态提示（纯函数），key 为 `${serverName}:${status}`。 */
  function contextGuardDismissStatus(dismissedMap, serverName, status) {
    var next = Object.assign({}, dismissedMap || {})
    next[serverName + ':' + status] = true
    return next
  }

  /** 清理已失效的状态条关闭记录：server 当前状态不再是该状态时删除对应 key（纯函数）。 */
  function contextGuardPruneDismissed(dismissedMap, servers) {
    if (!dismissedMap || typeof dismissedMap !== 'object' || !Array.isArray(servers)) return dismissedMap
    var next = null
    var statuses = ['loading', 'connected', 'error']
    for (var i = 0; i < servers.length; i++) {
      var s = servers[i]
      if (!s || !s.serverName) continue
      for (var j = 0; j < statuses.length; j++) {
        var k = s.serverName + ':' + statuses[j]
        var active = s.mountedStatus === statuses[j] && !(statuses[j] === 'connected' && s.activeForSession === false)
        if (dismissedMap[k] && !active) {
          if (!next) next = Object.assign({}, dismissedMap)
          delete next[k]
        }
      }
    }
    return next || dismissedMap
  }

  /** 设置页 context 页签徽标：待确认（ask 或未 acknowledged）的 server 数。 */
  function contextGuardPendingCount(data) {
    if (!data || !Array.isArray(data.servers)) return 0
    var count = 0
    for (var i = 0; i < data.servers.length; i++) {
      var s = data.servers[i]
      if (s && typeof s === 'object' && (s.mode === 'ask' || !s.acknowledged)) count++
    }
    return count
  }

  /** 触发词输入（逗号/中文逗号/换行分隔）→ 去重小写非空数组。 */
  function parseContextGuardTriggers(text) {
    var parts = String(text == null ? '' : text).split(/[,，\n]/u)
    var out = []
    for (var i = 0; i < parts.length; i++) {
      var kw = parts[i].trim().toLowerCase()
      if (kw && out.indexOf(kw) === -1) out.push(kw)
    }
    return out
  }

  /** 请求序号闸门：只有最新一次请求的 token 有效（切会话 / 新请求后旧响应自动作废）。 */
  function createRequestGate() {
    var seq = 0
    return {
      next: function () { seq += 1; return seq },
      current: function () { return seq },
      isCurrent: function (token) { return token === seq },
      invalidate: function () { seq += 1 },
    }
  }

  /** 响应是否属于当前会话且是最新请求（纯函数）。 */
  function contextGuardResponseCurrent(token, gate, responseSessionId, currentSessionId) {
    if (!gate || typeof gate.isCurrent !== 'function' || !gate.isCurrent(token)) return false
    return String(responseSessionId) === String(currentSessionId)
  }

  var CONTEXT_GUARD_CLOSED_PREFIX = 'kt-rewind:cg-dismissed:'
  var CONTEXT_GUARD_CLOSED_LEGACY_PREFIX = 'kt-rewind:cg-connected:'

  function contextGuardClosedStorageKey(sessionId) {
    return CONTEXT_GUARD_CLOSED_PREFIX + String(sessionId == null ? '' : sessionId)
  }

  function resolveContextGuardStorage(storage) {
    if (storage) return storage
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage
    } catch {}
    return null
  }

  /** 读取某会话已关闭的状态条记录，key 为 `${serverName}:${status}`。损坏 JSON / 不可用存储回退空对象。 */
  function readContextGuardClosed(sessionId, storage) {
    var store = resolveContextGuardStorage(storage)
    if (!store) return {}
    var out = {}
    try {
      var raw = store.getItem(contextGuardClosedStorageKey(sessionId))
      if (raw == null) raw = store.getItem(CONTEXT_GUARD_CLOSED_LEGACY_PREFIX + String(sessionId == null ? '' : sessionId))
      var parsed = raw ? JSON.parse(raw) : null
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
      for (var key in parsed) {
        if (parsed[key] !== true || typeof key !== 'string' || !key) continue
        out[key.indexOf(':') > 0 ? key : key + ':connected'] = true
      }
    } catch {}
    return out
  }

  /** 写入某会话已关闭的状态条记录；空记录移除 key；setItem 抛错（如 quota）返回 false。 */
  function writeContextGuardClosed(sessionId, dismissedMap, storage) {
    var store = resolveContextGuardStorage(storage)
    if (!store) return false
    try {
      var out = {}
      var map = dismissedMap && typeof dismissedMap === 'object' ? dismissedMap : {}
      for (var key in map) {
        if (map[key] === true && typeof key === 'string' && key.indexOf(':') > 0) out[key] = true
      }
      var storeKey = contextGuardClosedStorageKey(sessionId)
      if (Object.keys(out).length === 0) store.removeItem(storeKey)
      else store.setItem(storeKey, JSON.stringify(out))
      try { store.removeItem(CONTEXT_GUARD_CLOSED_LEGACY_PREFIX + String(sessionId == null ? '' : sessionId)) } catch {}
      return true
    } catch {
      return false
    }
  }

  /** 删除某会话的关闭记录（会话永久清理后调用）。 */
  function removeContextGuardClosed(sessionId, storage) {
    var store = resolveContextGuardStorage(storage)
    if (!store) return false
    try {
      store.removeItem(contextGuardClosedStorageKey(sessionId))
      store.removeItem(CONTEXT_GUARD_CLOSED_LEGACY_PREFIX + String(sessionId == null ? '' : sessionId))
      return true
    } catch {
      return false
    }
  }

  /** 清理不在 activeSessionIds 中的孤儿关闭记录，返回被删除的 storage key 列表。 */
  function pruneContextGuardClosedStorage(activeSessionIds, storage) {
    var store = resolveContextGuardStorage(storage)
    if (!store) return []
    var keep = {}
    if (activeSessionIds && typeof activeSessionIds.forEach === 'function') {
      activeSessionIds.forEach(function (id) { keep[String(id)] = true })
    }
    var removed = []
    try {
      var keys = []
      for (var i = 0; i < store.length; i++) {
        var key = store.key(i)
        if (typeof key !== 'string') continue
        if (key.indexOf(CONTEXT_GUARD_CLOSED_PREFIX) === 0 || key.indexOf(CONTEXT_GUARD_CLOSED_LEGACY_PREFIX) === 0) keys.push(key)
      }
      for (var j = 0; j < keys.length; j++) {
        var prefix = keys[j].indexOf(CONTEXT_GUARD_CLOSED_PREFIX) === 0 ? CONTEXT_GUARD_CLOSED_PREFIX : CONTEXT_GUARD_CLOSED_LEGACY_PREFIX
        var sid = keys[j].slice(prefix.length)
        if (!keep[sid]) {
          store.removeItem(keys[j])
          removed.push(keys[j])
        }
      }
    } catch {}
    return removed
  }
