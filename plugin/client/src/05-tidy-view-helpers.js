  // ============================================================================
  // client/src/05-tidy-view-helpers.js — 整理视图辅助函数（按钮 props、效果摘要、时间与标题）
  // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
  // ============================================================================
  function subagentModelSyncCardModel(current) {
    var mode = current === 'mirror' || current === 'prune-only' ? current : 'off'
    return {
      mode: mode,
      options: [
        { value: 'off', label: '关闭（默认）' },
        { value: 'mirror', label: '全量镜像' },
        { value: 'prune-only', label: '仅清理下线' },
      ].map(function (opt) { return Object.assign({}, opt, { selected: mode === opt.value }) }),
      consequence: mode === 'mirror'
        ? '将放宽子 agent 模型授权：目录中所有 provider/model 都会写入 allowedModels 并持久化到 profile patch；关闭同步不会自动恢复原手工白名单。'
        : '',
    }
  }

  function ktBtnProps(props) {
    var p = props || {}
    var cls = 'kt-r-btn'
    var variant = p.variant || 'outline'
    if (variant === 'primary') cls += ' kt-r-btn-primary'
    else if (variant === 'ghost') cls += ' kt-r-btn-ghost'
    else if (variant === 'dangerSolid') cls += ' kt-r-btn-danger-solid'
    else if (variant === 'dangerGhost') cls += ' kt-r-btn-danger-ghost'
    else if (variant === 'warnOutline') cls += ' kt-r-btn-warn-outline'
    if (p.size === 'sm') cls += ' kt-r-btn-sm'
    if (p.className) cls += ' ' + p.className
    var btnProps = {
      type: 'button',
      className: cls,
      disabled: p.disabled || p.loading === true,
      title: p.title,
      'aria-label': p['aria-label'],
      'aria-expanded': p['aria-expanded'],
      'aria-pressed': p['aria-pressed'],
      'data-modal-autofocus': p.modalAutofocus ? true : undefined,
      'data-kt-rewind-tidy-save': p.dataSave ? '' : undefined,
      'data-kt-rewind-tidy-refresh': p.dataRefresh ? '' : undefined,
      style: p.minWidth ? { minWidth: p.minWidth } : undefined,
      onClick: p.onClick,
    }
    Object.keys(p).forEach(function (k) {
      if (k.indexOf('data-') === 0 && btnProps[k] === undefined) btnProps[k] = p[k]
    })
    return btnProps
  }

  function ktGithubLinksRow(createElement) {
    var repoUrl = 'https://github.com/Johnson-Nie/dsh-kt-rewind'
    var entries = [
      { label: 'GitHub', href: repoUrl },
      { label: '反馈 / 提 issue', href: repoUrl + '/issues/new' },
    ]
    return createElement('div', {
      style: { display: 'flex', justifyContent: 'flex-end', gap: '14px', padding: '10px 2px 2px' },
    }, entries.map(function (entry) {
      return createElement('a', {
        key: entry.href,
        href: entry.href,
        target: '_blank',
        rel: 'noopener noreferrer',
        style: { fontSize: '12px', color: 'var(--kt-r-text-dim)', textDecoration: 'none' },
      }, entry.label)
    }))
  }

  function describeTidyEffect(policy) {
    var p = policy || {}
    var a = p.archiveAfterDays
    var d = p.deleteAfterDays
    var t = p.trashRetentionDays
    if (p.autoArchive && p.autoDelete) {
      return '未归档且闲置满 ' + a + ' 天自动归档；已归档且闲置满 ' + d + ' 天自动移入回收站；回收站满 ' + t + ' 天自动物理删除（不可恢复）。'
    }
    if (p.autoArchive && !p.autoDelete) {
      return '未归档且闲置满 ' + a + ' 天自动归档（随时可取消归档）；移入回收站与彻底清理由你手动确认。'
    }
    if (!p.autoArchive && p.autoDelete) {
      return '已归档且闲置满 ' + d + ' 天的对话自动移入回收站，回收站满 ' + t + ' 天后自动物理清理；未归档对话不自动归档。'
    }
    return '插件不会自动归档、移入回收站或清理任何对话，全部由你在本页手动执行。'
  }

  function diffPolicyFields(patch, base) {
    var out = []
    var p = patch && typeof patch === 'object' ? patch : {}
    var b = base && typeof base === 'object' ? base : {}
    for (var i = 0; i < TIDY_POLICY_KEYS.length; i++) {
      var key = TIDY_POLICY_KEYS[i]
      if (!Object.prototype.hasOwnProperty.call(p, key) || p[key] === undefined) continue
      if (p[key] === b[key]) continue
      var meta = TIDY_FIELD_META[key]
      out.push({ key: key, label: meta.label, text: meta.summary(p[key]) })
    }
    return out
  }

  function effectivePolicyFor(state, workspaceId) {
    var s = state && typeof state === 'object' ? state : {}
    var out = Object.assign({}, s.global || {})
    var patch = workspaceId !== undefined && s.workspaces ? s.workspaces[workspaceId] : undefined
    if (patch && typeof patch === 'object') {
      Object.keys(patch).forEach(function (key) {
        if (Object.prototype.hasOwnProperty.call(TIDY_FIELD_META, key)) out[key] = patch[key]
      })
    }
    return out
  }

  function trashDaysLeft(item, state, now) {
    var entry = item || {}
    var policy = effectivePolicyFor(state, entry.workspaceId)
    var retention = Number(policy.trashRetentionDays)
    if (!isFiniteNumber(retention) || retention <= 0) retention = 7
    var at = Number(entry.trashedAt)
    var refNow = isFiniteNumber(now) ? now : Date.now()
    if (!isFiniteNumber(at) || at <= 0) return { expired: entry.expired === true, daysLeft: retention }
    var remainingMs = at + retention * DAY_MS - refNow
    return {
      expired: entry.expired === true || remainingMs <= 0,
      daysLeft: remainingMs <= 0 ? 0 : Math.max(1, Math.ceil(remainingMs / DAY_MS)),
    }
  }

  function formatRelativeTimeText(ms, now) {
    if (!isFiniteNumber(ms) || ms <= 0) return '—'
    var refNow = isFiniteNumber(now) ? now : Date.now()
    var diff = Math.max(0, refNow - ms)
    if (diff < 45000) return '刚刚'
    if (diff < 3600000) return Math.max(1, Math.floor(diff / 60000)) + ' 分钟前'
    if (diff < DAY_MS) return Math.max(1, Math.floor(diff / 3600000)) + ' 小时前'
    if (diff < 30 * DAY_MS) return Math.max(1, Math.floor(diff / DAY_MS)) + ' 天前'
    return formatFullTimeText(ms).slice(0, 10)
  }

  function formatFullTimeText(ms) {
    if (!isFiniteNumber(ms) || ms <= 0) return '—'
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(ms))
    } catch {
      return formatTimeText(ms)
    }
  }

  function sessionDisplayTitle(item, titles) {
    var entry = item || {}
    if (typeof entry.title === 'string' && entry.title.trim() !== '') return entry.title
    var id = String(entry.sessionId || '')
    if (titles && typeof titles[id] === 'string' && titles[id].trim() !== '') return titles[id]
    return id ? '对话 · ' + shortIdText(id) : '未命名对话'
  }

  /**
   * 合并两批标题映射：incoming 按 id 覆盖 current，空值/非字符串不覆盖已有标题。
   * 纯函数：不修改入参，非法入参按空对象兜底。
   */
  function mergeTitles(currentTitles, incomingTitles) {
    var current = currentTitles && typeof currentTitles === 'object' && !Array.isArray(currentTitles) ? currentTitles : {}
    var incoming = incomingTitles && typeof incomingTitles === 'object' && !Array.isArray(incomingTitles) ? incomingTitles : {}
    var out = {}
    Object.keys(current).forEach(function (id) { out[id] = current[id] })
    Object.keys(incoming).forEach(function (id) {
      var value = incoming[id]
      if (typeof value === 'string' && value !== '') out[id] = value
    })
    return out
  }

  /** 把标题请求列表按固定大小切片（默认 100），纯函数不改入参。 */
  function chunkTitleRequests(list, size) {
    var source = Array.isArray(list) ? list : []
    var limit = isFiniteNumber(size) && size >= 1 ? Math.floor(size) : 100
    var chunks = []
    for (var i = 0; i < source.length; i += limit) {
      chunks.push(source.slice(i, i + limit))
    }
    return chunks
  }

  function truncateMiddleText(text, maxChars) {
    var s = String(text || '')
    var limit = isFiniteNumber(maxChars) && maxChars > 8 ? maxChars : 36
    if (s.length <= limit) return s
    return s.slice(0, limit - 1) + '…'
  }

  function describeAuditEntry(entry, titles, now) {
    var e = entry && typeof entry === 'object' ? entry : {}
    var count = isFiniteNumber(e.count) ? e.count : (Array.isArray(e.items) ? e.items.length : 1)
    var action = String(e.action || '')
    var map = {
      policy: { verb: '更新了整理策略', tone: 'info', icon: 'sliders' },
      archive: { verb: '归档了 ' + count + ' 个对话', tone: 'accent', icon: 'archive' },
      'archive-batch': { verb: '批量归档了 ' + count + ' 个对话', tone: 'accent', icon: 'archive' },
      unarchive: { verb: '取消归档了 ' + count + ' 个对话', tone: 'info', icon: 'undo' },
      trash: { verb: '将 ' + count + ' 个对话移入回收站', tone: 'warn', icon: 'trash' },
      'trash-batch': { verb: '将 ' + count + ' 个对话移入回收站', tone: 'warn', icon: 'trash' },
      restore: { verb: '从回收站恢复了 ' + count + ' 个对话', tone: 'good', icon: 'undo' },
      purge: { verb: '永久清理了 ' + count + ' 个回收站条目', tone: 'danger', icon: 'trash' },
    }
    var spec = map[action] || { verb: action || '执行了一次整理操作', tone: 'neutral', icon: 'clock' }
    var preview = ''
    if (Array.isArray(e.items) && e.items.length > 0) {
      var first = e.items[0] || {}
      var firstTitle = (typeof first.title === 'string' && first.title.trim() !== '')
        ? first.title
        : (titles && first.sessionId && titles[first.sessionId] ? titles[first.sessionId] : '')
      if (firstTitle) preview = truncateMiddleText(firstTitle, 28) + (e.items.length > 1 || count > 1 ? ' 等' : '')
    }
    if (!preview && action === 'policy' && isFiniteNumber(e.workspaceOverrides)) {
      preview = e.workspaceOverrides > 0 ? '含 ' + e.workspaceOverrides + ' 个工作区独立规则' : '全局默认策略'
    }
    if (!preview && isFiniteNumber(e.bytes) && e.bytes > 0) preview = formatBytesText(e.bytes)
    return {
      title: spec.verb,
      preview: preview,
      tone: spec.tone,
      icon: spec.icon,
      actorLabel: e.actor === 'auto' ? '自动巡检' : e.actor === 'command' ? '命令' : '',
      timeText: formatRelativeTimeText(e.at, now),
      fullTime: formatFullTimeText(e.at),
    }
  }
