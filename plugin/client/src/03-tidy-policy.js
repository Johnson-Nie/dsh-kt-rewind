  // ============================================================================
  // client/src/03-tidy-policy.js — 「对话整理」策略、预设与草稿校验（纯逻辑）
  // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
  // ============================================================================
  // --- 设置页「对话整理」纯逻辑（Node 可测，无 DOM 依赖）。---
  var DAY_MS = 86400000
  var TIDY_POLICY_KEYS = Object.freeze([
    'archiveAfterDays', 'deleteAfterDays', 'trashRetentionDays', 'checkIntervalMinutes', 'autoArchive', 'autoDelete',
  ])
  var TIDY_FIELD_META = Object.freeze({
    archiveAfterDays: { label: '归档阈值', unit: '天', min: 1, max: 3650, summary: function (v) { return '闲置 ' + v + ' 天归档' } },
    deleteAfterDays: { label: '回收站阈值', unit: '天', min: 1, max: 3650, summary: function (v) { return '闲置 ' + v + ' 天入站' } },
    trashRetentionDays: { label: '回收站保留', unit: '天', min: 1, max: 3650, summary: function (v) { return '保留 ' + v + ' 天' } },
    checkIntervalMinutes: { label: '检查间隔', unit: '分钟', min: 1, max: 1440, summary: function (v) { return '每 ' + v + ' 分钟巡检' } },
    autoArchive: { label: '自动归档', bool: true, summary: function (v) { return v ? '自动归档开' : '自动归档关' } },
    autoDelete: { label: '自动入站清理', bool: true, summary: function (v) { return v ? '自动入站/清站开' : '自动入站/清站关' } },
  })

  var TIDY_PRESETS = Object.freeze([
    Object.freeze({
      id: 'balanced',
      label: '均衡省心',
      tagline: '自动归档 · 手动清站',
      badge: '推荐',
      policy: Object.freeze({ archiveAfterDays: 30, deleteAfterDays: 30, trashRetentionDays: 7, checkIntervalMinutes: 60, autoArchive: true, autoDelete: false }),
    }),
    Object.freeze({
      id: 'auto',
      label: '全自动托管',
      tagline: '归档清站全自动',
      badge: '',
      policy: Object.freeze({ archiveAfterDays: 14, deleteAfterDays: 45, trashRetentionDays: 7, checkIntervalMinutes: 30, autoArchive: true, autoDelete: true }),
    }),
    Object.freeze({
      id: 'manual',
      label: '全手动掌控',
      tagline: '绝不自动处理',
      badge: '',
      policy: Object.freeze({ archiveAfterDays: 60, deleteAfterDays: 60, trashRetentionDays: 14, checkIntervalMinutes: 120, autoArchive: false, autoDelete: false }),
    }),
  ])

  var PRESERVE_TEMPLATES = Object.freeze([
    Object.freeze({
      id: 'acceptance',
      label: '验收与关键数字',
      content: '- 必须逐字保留用户明确提出的验收标准、阈值数字与关键约束。\n- 必须保留所有配置键名、端口号、命令与文件绝对路径。\n',
    }),
    Object.freeze({
      id: 'git',
      label: '分支与未提交状态',
      content: '- 必须保留当前 git 分支名、未提交/未跟踪文件清单与最近一次测试结果。\n- 必须保留当前正在修改的文件路径与未解决的报错原文。\n',
    }),
    Object.freeze({
      id: 'rules',
      label: '项目规则与禁令',
      content: '- 必须逐字保留 AGENTS.md / 项目规则中的工程约束与禁止事项（如不自动 commit）。\n- 必须保留用户说过的“不要 / 禁止 / 千万别”类指令原文。\n',
    }),
  ])

  /** 生成「让 Agent 帮我写」跳转新对话时预填的准备语（不发送）。 */
  function buildPreserveAgentPrompt(preservePath) {
    var target = typeof preservePath === 'string' && preservePath.trim() !== '' ? preservePath.trim() : '~/.dsh/kt-rewind/compaction-preserve.md'
    return [
      '这是 KT Rewind 插件的「必须保留的内容」规则文档，用来规定对话压缩时必须保留的内容。',
      '',
      '目标文件：' + target,
      '这个文件保存后，每次压缩都会把它的内容逐字追加到交接指南末尾。',
      '请直接用文件写入工具写入上面的路径（如果 KT Rewind 的 preserveDocSet 能力/工具可用，也可以调用它）；不要只把规则贴在聊天里。',
      '',
      '要求：',
      '- 先读取该文件现有内容，保留已有规则，不要删除无关内容；',
      '- 把要保留的规则按「每行一条」整理后写入；',
      '- 写入后回读确认，再告诉用户具体改了哪些内容。',
      '',
      '我想加入的规则：',
      '',
    ].join('\n')
  }

  /** 预设选项显示：主名 + 副 id（不重复拼接、不把“当前”塞进名字）。 */
  function presetOptionParts(entry) {
    var e = entry || {}
    var id = String(e.id || '')
    var name = typeof e.name === 'string' && e.name.trim() !== '' ? e.name.trim() : id
    return { label: name, sub: name !== id ? id : '' }
  }

  /** 模型选项显示：主名为模型名，副信息为 provider（用于触发器右侧展示来源）。 */
  function modelOptionParts(entry, groupId) {
    var e = entry || {}
    var id = String(e.id || '')
    var name = typeof e.name === 'string' && e.name.trim() !== '' ? e.name.trim() : id
    var prefix = groupId ? String(groupId) + '/' : ''
    var label = prefix && name.indexOf(prefix) === 0 ? name.slice(prefix.length) : name
    var sub = name !== id ? id : ''
    if (sub === label) sub = ''
    return { label: label, sub: sub }
  }

  /** 初始/切换模型时的推理等级：优先当前合法值，其次模型默认，最后取列表中间档，保证必有明确选中项。 */
  function pickInitialEffort(efforts, currentEffort, defaultEffort) {
    var list = Array.isArray(efforts) ? efforts.filter(function (e) { return e && e.id }) : []
    if (list.length === 0) return ''
    var ids = list.map(function (e) { return e.id })
    if (currentEffort && ids.indexOf(currentEffort) !== -1) return currentEffort
    if (defaultEffort && ids.indexOf(defaultEffort) !== -1) return defaultEffort
    return list[Math.floor(list.length / 2)].id
  }

  /** 推理等级选项显示：只保留一个干净的等级名。 */
  function effortLabelText(entry) {
    var e = entry || {}
    return String((typeof e.name === 'string' && e.name !== '' ? e.name : e.id) || '')
  }

  function tabSwitchDirection(fromKey, toKey, order) {
    var list = Array.isArray(order) ? order : []
    var from = list.indexOf(fromKey)
    var to = list.indexOf(toKey)
    if (from < 0 || to < 0 || from === to) return 1
    return to > from ? 1 : -1
  }

  function matchTidyPreset(policy) {
    if (!policy || typeof policy !== 'object') return 'custom'
    for (var i = 0; i < TIDY_PRESETS.length; i++) {
      var p = TIDY_PRESETS[i].policy
      var same = true
      for (var j = 0; j < TIDY_POLICY_KEYS.length; j++) {
        var k = TIDY_POLICY_KEYS[j]
        if (policy[k] !== p[k]) { same = false; break }
      }
      if (same) return TIDY_PRESETS[i].id
    }
    return 'custom'
  }

  function isSamePolicy(a, b) {
    if (!a || !b) return false
    for (var i = 0; i < TIDY_POLICY_KEYS.length; i++) {
      var k = TIDY_POLICY_KEYS[i]
      if (a[k] !== b[k]) return false
    }
    return true
  }

  function validateTidyPolicyDraft(rawValues) {
    var values = rawValues && typeof rawValues === 'object' ? rawValues : {}
    var errors = {}
    var policy = {}
    for (var i = 0; i < TIDY_POLICY_KEYS.length; i++) {
      var key = TIDY_POLICY_KEYS[i]
      var meta = TIDY_FIELD_META[key]
      var raw = values[key]
      if (meta.bool) {
        if (typeof raw !== 'boolean') {
          errors[key] = '开关值无效'
        } else {
          policy[key] = raw
        }
        continue
      }
      var text = typeof raw === 'string' ? raw.trim() : (raw === undefined || raw === null ? '' : String(raw))
      if (text === '' || !/^\d+$/.test(text)) {
        errors[key] = '请输入 ' + meta.min + '–' + meta.max + ' 的整数'
        continue
      }
      var n = Number(text)
      if (!Number.isInteger(n) || n < meta.min || n > meta.max) {
        errors[key] = '范围是 ' + meta.min + '–' + meta.max + ' ' + meta.unit
        continue
      }
      policy[key] = n
    }
    return { ok: Object.keys(errors).length === 0, errors: errors, policy: policy }
  }

  function parseCompactThreshold(raw) {
    var text = typeof raw === 'string' ? raw.trim() : (raw === undefined || raw === null ? '' : String(raw))
    if (text === '' || text === '0') return { ok: true, percent: 0 }
    if (!/^\d+$/.test(text)) return { ok: false, error: '请输入 0–99 的整数（0 或留空 = 跟随原生/绝对阈值）' }
    var n = Number(text)
    if (!Number.isInteger(n) || n < 0 || n > 99) return { ok: false, error: '请输入 0–99 的整数（0 或留空 = 跟随原生/绝对阈值）' }
    return { ok: true, percent: n }
  }

  function compactThresholdMeta(percent) {
    var p = Number(percent)
    if (!isFiniteNumber(p) || p <= 0) {
      return {
        percent: 0,
        isNative: true,
        sliderValue: 80,
        badge: '原生',
        tone: 'neutral',
        headline: '跟随宿主原生触发时机',
        detail: '由 DSH 默认策略决定何时自动压缩；手动 /compact 随时可用。',
      }
    }
    var clamped = Math.max(1, Math.min(99, Math.round(p)))
    var sliderValue = Math.max(20, Math.min(95, clamped))
    if (clamped < 40) {
      return {
        percent: clamped, isNative: false, sliderValue: sliderValue, badge: '激进省流', tone: 'warn',
        headline: '上下文用到 ' + clamped + '% 即压缩',
        detail: '最省空间、长任务更轻快；原文更早折叠，细节可用 kt_recall 取回。',
      }
    }
    if (clamped <= 60) {
      return {
        percent: clamped, isNative: false, sliderValue: sliderValue, badge: '均衡区间', tone: 'good',
        headline: '上下文用到 ' + clamped + '% 时压缩',
        detail: '空间余量与上下文完整度较均衡，适合大多数日常开发会话。',
      }
    }
    return {
      percent: clamped, isNative: false, sliderValue: sliderValue, badge: '晚压保真', tone: 'neutral',
      headline: '上下文用到 ' + clamped + '% 才压缩',
      detail: '尽量保留更多原文上下文，但单次压缩前占用的上下文更长。',
    }
  }
