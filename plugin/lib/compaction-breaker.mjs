// lib/compaction-breaker.mjs — #42 压缩熔断纯状态机 + 按 sessionId 持久化（插件数据目录）。
// idle → (auto-submitted) verify → (usage ≥ budget) suspended → (三条件任一/手动压缩) idle。
import fs from 'node:fs'
import path from 'node:path'

const FILE = 'compaction-breaker.json'
const PHASES = new Set(['idle', 'verify', 'suspended'])
const num = (v, d = 0) => (Number.isFinite(v) ? v : d)

export function createCompactionBreaker(initial = {}) {
  const s = initial && typeof initial === 'object' ? initial : {}
  return {
    phase: PHASES.has(s.phase) ? s.phase : 'idle',
    budgetTokens: num(s.budgetTokens),
    windowTokens: num(s.windowTokens),
    verifyAt: num(s.verifyAt),
    suspendedAt: num(s.suspendedAt),
    suspendedTokens: num(s.suspendedTokens),
    usageSource: s.usageSource === 'estimate' ? 'estimate' : 'measured',
    suspendedUsageSource: s.suspendedUsageSource === 'estimate' ? 'estimate' : 'measured',
  }
}

function rearmReasons(state, tokens, budget, window) {
  const reasons = []
  if (budget > 0 && tokens < budget * 0.85) reasons.push('below-85-budget')
  const step = Math.max(8192, window > 0 ? Math.floor(window * 0.1) : 0)
  if (state.suspendedTokens > 0 && tokens >= state.suspendedTokens + step) reasons.push('growth-step')
  if (window > 0 && tokens >= window * 0.9) reasons.push('above-90-window')
  return reasons
}

/**
 * 纯归约：返回 { state, notify, message?, rearmed?, reasons? }。
 * @param {any} stateInput - 当前状态。
 * @param {{type: string, tokens?: number, measured?: boolean, budgetTokens?: number, windowTokens?: number, at?: number}} action - 动作。
 */
export function reduceCompactionBreaker(stateInput, action = {}) {
  const state = createCompactionBreaker(stateInput)
  const at = num(action.at, Date.now())
  const budget = num(action.budgetTokens) > 0 ? num(action.budgetTokens) : state.budgetTokens
  const window = num(action.windowTokens) > 0 ? num(action.windowTokens) : state.windowTokens
  if (action.type === 'auto-submitted') {
    if (state.phase === 'suspended') return { state, notify: false, message: '' }
    return { state: { ...state, phase: 'verify', budgetTokens: budget, windowTokens: window, verifyAt: at }, notify: false, message: '' }
  }
  if (action.type === 'manual-compaction' || action.type === 'reset') {
    return { state: createCompactionBreaker({ budgetTokens: budget, windowTokens: window }), notify: false, rearmed: true, message: '' }
  }
  if (action.type !== 'usage') return { state, notify: false, message: '' }
  const tokens = num(action.tokens)
  const source = action.measured === false ? 'estimate' : 'measured'
  const base = { ...state, budgetTokens: budget, windowTokens: window, usageSource: source }
  if (state.phase === 'verify') {
    if (budget > 0 && tokens >= budget) {
      const next = { ...base, phase: 'suspended', suspendedAt: at, suspendedTokens: tokens, suspendedUsageSource: source }
      const sourceNote = source === 'estimate' ? '（用量为插件估算，无实测 usage）' : '（用量为实测 usage）'
      const message = `kt-rewind: 自动压缩已熔断挂起 — 上次自动压缩后用量 ${tokens}/${budget} tokens 仍 ≥ 预算${sourceNote}；手动压缩仍可用；当前量低于预算 85%、或增长 ≥ max(8192, 窗口 10%)、或达到窗口 90% 时自动恢复。`
      return { state: next, notify: true, message }
    }
    return { state: { ...base, phase: 'idle', verifyAt: 0 }, notify: false, message: '' }
  }
  if (state.phase === 'suspended') {
    const reasons = rearmReasons(state, tokens, budget, window)
    if (reasons.length > 0) {
      return { state: { ...base, phase: 'idle', suspendedAt: 0, suspendedTokens: 0, verifyAt: 0 }, notify: false, rearmed: true, reasons, message: '' }
    }
    return { state: { ...base, suspendedAt: state.suspendedAt, suspendedTokens: state.suspendedTokens, suspendedUsageSource: state.suspendedUsageSource, phase: 'suspended' }, notify: false, message: '' }
  }
  return { state: base, notify: false, message: '' }
}

function validDataDir(dataDir) {
  return typeof dataDir === 'string' && dataDir !== ''
}

function breakerFile(dataDir) {
  return path.join(dataDir, FILE)
}

export function loadBreakerState(dataDir, sessionId) {
  if (!validDataDir(dataDir)) return createCompactionBreaker()
  try {
    const map = JSON.parse(fs.readFileSync(breakerFile(dataDir), 'utf8'))
    return createCompactionBreaker(map && typeof map === 'object' ? map[String(sessionId)] : undefined)
  } catch {
    return createCompactionBreaker()
  }
}

export function saveBreakerState(dataDir, sessionId, state) {
  if (!validDataDir(dataDir)) return
  try {
    fs.mkdirSync(dataDir, { recursive: true })
    let map = {}
    try {
      const parsed = JSON.parse(fs.readFileSync(breakerFile(dataDir), 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed
    } catch { /* 首次写入或损坏时重建 */ }
    map[String(sessionId)] = createCompactionBreaker(state)
    fs.writeFileSync(breakerFile(dataDir), JSON.stringify(map))
  } catch { /* 持久化失败不影响内存状态机 */ }
}
