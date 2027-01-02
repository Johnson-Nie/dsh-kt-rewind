// lib/shrink-before-summary.mjs — #44/#7 自动压缩前旧工具结果收缩的统一策略入口。
// 供 compaction-engine（agent/pre-step）与 host-precompact（precompactTick）共用，避免两份逻辑漂移。
import { resolveCompactionPolicy } from './compaction-engine.mjs'
import { shrinkOldToolResults } from './tool-prune.mjs'

/** 读取会话当前路由（与宿主请求头口径一致；失败返回空路由）。 */
export function readShrinkRoute(session) {
  try {
    const hdr = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
    const cfg = hdr?.config ?? hdr ?? {}
    const provider = typeof cfg.provider === 'string' ? cfg.provider : ''
    const model = typeof cfg.model === 'string' ? cfg.model : ''
    const maxTokens = Number.isFinite(cfg.maxTokens) && cfg.maxTokens >= 0 ? cfg.maxTokens : undefined
    return { provider, model, maxTokens }
  } catch {
    return { provider: '', model: '', maxTokens: undefined }
  }
}

/** 收缩目标触发线与两处调用方共用的策略输入（reserved 取路由 maxTokens，缺省 0；与模型默认预留解耦）。 */
export function resolveShrinkPolicy({ live, contextWindow, route, baseConfig }) {
  const r = route && typeof route === 'object' ? route : {}
  return resolveCompactionPolicy({
    thresholdTokens: live?.compactThresholdTokens,
    thresholdPercent: live?.compactThresholdPercent,
    contextWindow,
    reservedCompletionTokens: Number.isFinite(r.maxTokens) ? r.maxTokens : 0,
    baseConfig,
    provider: typeof r.provider === 'string' ? r.provider : '',
    model: typeof r.model === 'string' ? r.model : '',
  })
}

/**
 * 仅在插件自动压缩启用（compactReplaceNative === true）、未关闭自动工具裁剪（autoPruneToolResults !== false）
 * 且 contextTokens 达到真实触发线（effectiveThresholdTokens，不再用 trigger-60k 带）时，
 * 按 requiredSavings 收缩旧工具结果；返回收缩后的估算与是否已回落到触发线下。
 */
export function shrinkBeforeSummary({ session, tokenMeter, live, contextWindow, contextTokens, route, baseConfig, policy, warn } = {}) {
  const base = {
    changed: 0, shrunk: 0, cleared: 0, tokensBefore: 0, tokensAfter: 0, shrunkSeqs: [], clearedSeqs: [], events: [],
    saved: 0, contextTokensAfter: contextTokens, triggerTokens: 0, belowTriggerAfter: false, skipped: '',
  }
  if (!session || !Number.isFinite(contextTokens) || contextTokens <= 0) return { ...base, skipped: 'no-context' }
  if (live?.autoPruneToolResults === false) return { ...base, skipped: 'auto-prune-disabled' }
  if (live?.compactReplaceNative !== true) return { ...base, skipped: 'auto-compaction-disabled' }
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return { ...base, skipped: 'no-window' }
  const resolved = policy ?? resolveShrinkPolicy({ live, contextWindow, route, baseConfig })
  const triggerTokens = resolved?.effectiveThresholdTokens
  if (!Number.isFinite(triggerTokens) || triggerTokens <= 0) return { ...base, triggerTokens: 0, skipped: 'no-trigger' }
  if (contextTokens < triggerTokens) return { ...base, triggerTokens, skipped: 'below-trigger' }
  const requiredSavings = Math.max(1, Math.ceil(contextTokens - triggerTokens))
  try {
    const shrink = shrinkOldToolResults({
      session,
      tokenMeter,
      requiredSavings,
      modelContextWindow: contextWindow,
      keepRecent: live?.toolPruneKeepRecent,
      keepTokens: live?.toolPruneKeepTokens,
      warn,
    })
    const saved = Math.max(0, shrink.tokensBefore - shrink.tokensAfter)
    const contextTokensAfter = Math.max(0, contextTokens - saved)
    return {
      ...base, ...shrink, saved, contextTokensAfter, triggerTokens,
      belowTriggerAfter: contextTokensAfter < triggerTokens,
      skipped: shrink.changed > 0 ? '' : 'nothing-to-shrink',
    }
  } catch (error) {
    warn?.(`kt-rewind: pre-compaction tool shrink failed: ${error && typeof error.message === 'string' ? error.message : String(error)}`)
    return { ...base, triggerTokens, skipped: 'shrink-failed' }
  }
}
