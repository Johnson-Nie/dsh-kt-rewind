// index.mjs — dsh-kt-rewind (KT Rewind) 插件薄入口：公开导出 + 配置解析 + 宿主模块组装。
// index.mjs — dsh-kt-rewind (KT Rewind) 插件入口（M1 宿主核心）。
//
// 纯插件、只针对对话消息的原地回退：
// - 自动检查点：监听 session/event，每条 user/message（surfaceOp append，且
//   source.kind 不是本插件标记）自动在存储域 'kt-rewind' 记录一条小检查点
//   {id, short, sessionId, seq, time, kind, preview}；每会话短号从 1 递增、永不复用。
// - /kt-rewind：无参/list 列出检查点；<short> 回退到该用户消息之前（空闲检查 →
//   目标校验 → 确认门 → 归档 → 追加 replace 标记事件）；undo 恢复最近一条未撤销
//   归档；archive clear / archive list；selfcheck 兼容自检。
// - 回退原语：官方 user/message + surfaceOp {op:'replace', startSeq, endSeq}，
//   永不覆盖 surface 节点 0；日志只追加不删；被遮蔽事件归档为 zstd 压缩 blob。
// - session projection：key 'kt-rewind'，{version:1, hidden:[{startSeq,endSeq,markerSeq}]}。
// - 只消费公开服务：sessions / commands（inject 硬依赖）；storageDomain /
//   sessionProjections / userQuestions / approval 可选查找（缺失优雅降级或失败关闭）。
// - 对话交接（M5）：/kt-handoff、kt_handoff 工具、handoffSession remote；摘要失败降级对话节选。
// - 对话整理（M6）：/kt-rewind tidy、tidyGet / tidySavePolicy / tidyCall remote；
//   官方归档 + 插件回收站 + 审计 + 可选自动检查（Go CLI 批处理，JS 兜底）。

import {
  CONFIRM_CHANNELS,
  DEFAULTS,
  LIMITS,
  PLUGIN_NAME,
  SUBAGENT_MODEL_SYNC_MODES,
} from './lib/constants.mjs'
import { badConfig, messageOf } from './lib/errors.mjs'
import {
  ktRewindLegacySettingsSchema,
  ktRewindSettingsNamespace,
  ktRewindSettingsSchema,
  validateKtRewindSettings,
} from './lib/settings-schema.mjs'
import * as archive from './lib/archive.mjs'
import { checkHostCompatibility, readHostDshVersion } from './lib/compat.mjs'
import { collectVolatileRefs, readConfigField, readContextWindowTokens } from './lib/host-core.mjs'
import { createHostServices } from './lib/host-services.mjs'
import { createHostPrecompact } from './lib/host-precompact.mjs'
import { createHostStore } from './lib/host-store.mjs'
import { createHostRewind } from './lib/host-rewind.mjs'
import { createHostSettings } from './lib/host-settings.mjs'
import { createHostCommands } from './lib/host-commands.mjs'
import { registerHostSurface } from './lib/host-register.mjs'

export const name = PLUGIN_NAME

/** 必需服务：缺失即加载失败（响亮）。storageDomain / sessionProjections 可选。 */
export const inject = ['sessions', 'commands']

/** 插件 Config = 设置页表单 schema（最小 settings）。 */
export const Config = ktRewindSettingsSchema

/**
 * 显式补齐默认 + 加载期校验（非法配置响亮失败）。
 * @param {Record<string, any>} [config] - 插件配置。
 * @returns {{enabled: boolean, confirmVia: string, maxArchives: number, maxArchiveBytes: number, dataDir: string}} 校验后的配置。
 */
export function resolveConfig(config = {}) {
  const raw = config ?? {}
  const resolved = {
    enabled: readConfigField(raw.enabled) ?? DEFAULTS.ENABLED,
    confirmVia: readConfigField(raw.confirmVia) ?? DEFAULTS.CONFIRM_VIA,
    maxArchives: readConfigField(raw.maxArchives) ?? DEFAULTS.MAX_ARCHIVES,
    maxArchiveBytes: readConfigField(raw.maxArchiveBytes) ?? DEFAULTS.MAX_ARCHIVE_BYTES,
    dataDir: readConfigField(raw.dataDir) ?? DEFAULTS.DATA_DIR,
    handoffEnabled: readConfigField(raw.handoffEnabled) ?? DEFAULTS.HANDOFF_ENABLED,
    handoffMaxBytes: readConfigField(raw.handoffMaxBytes) ?? DEFAULTS.HANDOFF_MAX_BYTES,
    handoffAutoOpen: readConfigField(raw.handoffAutoOpen) ?? DEFAULTS.HANDOFF_AUTO_OPEN,
    handoffDialogPrebuild: readConfigField(raw.handoffDialogPrebuild) ?? DEFAULTS.HANDOFF_DIALOG_PREBUILD,
    tidyArchiveAfterDays: readConfigField(raw.tidyArchiveAfterDays) ?? DEFAULTS.TIDY_ARCHIVE_AFTER_DAYS,
    tidyDeleteAfterDays: readConfigField(raw.tidyDeleteAfterDays) ?? DEFAULTS.TIDY_DELETE_AFTER_DAYS,
    tidyTrashRetentionDays: readConfigField(raw.tidyTrashRetentionDays) ?? DEFAULTS.TIDY_TRASH_RETENTION_DAYS,
    tidyAutoArchive: readConfigField(raw.tidyAutoArchive) ?? DEFAULTS.TIDY_AUTO_ARCHIVE,
    tidyAutoDelete: readConfigField(raw.tidyAutoDelete) ?? DEFAULTS.TIDY_AUTO_DELETE,
    tidyCheckIntervalMinutes: readConfigField(raw.tidyCheckIntervalMinutes) ?? DEFAULTS.TIDY_CHECK_INTERVAL_MINUTES,
    goCliPath: readConfigField(raw.goCliPath) ?? DEFAULTS.GO_CLI_PATH,
    compactReplaceNative: readConfigField(raw.compactReplaceNative) ?? DEFAULTS.COMPACT_REPLACE_NATIVE,
    compactThresholdPercent: readConfigField(raw.compactThresholdPercent) ?? DEFAULTS.COMPACT_THRESHOLD_PERCENT,
    compactThresholdTokens: readConfigField(raw.compactThresholdTokens) ?? DEFAULTS.COMPACT_THRESHOLD_TOKENS,
    autoPruneToolResults: readConfigField(raw.autoPruneToolResults) ?? DEFAULTS.AUTO_PRUNE_TOOL_RESULTS,
    toolPruneKeepRecent: readConfigField(raw.toolPruneKeepRecent) ?? DEFAULTS.TOOL_PRUNE_KEEP_RECENT,
    compactKeepTokens: readConfigField(raw.compactKeepTokens) ?? DEFAULTS.COMPACT_KEEP_TOKENS,
    compactSummaryBatchTokens: readConfigField(raw.compactSummaryBatchTokens) ?? DEFAULTS.COMPACT_SUMMARY_BATCH_TOKENS,
    precompactBackground: readConfigField(raw.precompactBackground) ?? DEFAULTS.PRECOMPACT_BACKGROUND,
    pressureWarnSteps: readConfigField(raw.pressureWarnSteps) ?? DEFAULTS.PRESSURE_WARN_STEPS,
    pressureWarnImages: readConfigField(raw.pressureWarnImages) ?? DEFAULTS.PRESSURE_WARN_IMAGES,
    pressureWarnTokens: readConfigField(raw.pressureWarnTokens) ?? DEFAULTS.PRESSURE_WARN_TOKENS,
    handoffPrebuild: readConfigField(raw.handoffPrebuild) ?? DEFAULTS.HANDOFF_PREBUILD,
    toolPruneKeepTokens: readConfigField(raw.toolPruneKeepTokens) ?? DEFAULTS.TOOL_PRUNE_KEEP_TOKENS,
    toolPruneMinPruneTokens: readConfigField(raw.toolPruneMinPruneTokens) ?? DEFAULTS.TOOL_PRUNE_MIN_PRUNE_TOKENS,
    squadModeEnabled: readConfigField(raw.squadModeEnabled) ?? DEFAULTS.SQUAD_MODE_ENABLED,
    squadMonitorEnabled: readConfigField(raw.squadMonitorEnabled) ?? DEFAULTS.SQUAD_MONITOR_ENABLED,
    squadStallMinutes: readConfigField(raw.squadStallMinutes) ?? DEFAULTS.SQUAD_STALL_MINUTES,
    squadMonitorIntervalMinutes: readConfigField(raw.squadMonitorIntervalMinutes) ?? DEFAULTS.SQUAD_MONITOR_INTERVAL_MINUTES,
    squadModelScenarios: readConfigField(raw.squadModelScenarios) ?? DEFAULTS.SQUAD_MODEL_SCENARIOS,
    directorRecoveryEnabled: readConfigField(raw.directorRecoveryEnabled) ?? DEFAULTS.DIRECTOR_RECOVERY_ENABLED,
    subagentModelSync: readConfigField(raw.subagentModelSync) ?? DEFAULTS.SUBAGENT_MODEL_SYNC,
  }
  if (resolved.enabled === false) return resolved
  if (typeof resolved.enabled !== 'boolean') throw badConfig('enabled must be a boolean')
  if (!Object.values(CONFIRM_CHANNELS).includes(/** @type {any} */ (resolved.confirmVia))) {
    throw badConfig(`confirmVia ${JSON.stringify(resolved.confirmVia)} must be one of auto|userQuestions|approval`)
  }
  if (!SUBAGENT_MODEL_SYNC_MODES.includes(/** @type {any} */ (resolved.subagentModelSync))) {
    throw badConfig(`subagentModelSync ${JSON.stringify(resolved.subagentModelSync)} must be one of ${SUBAGENT_MODEL_SYNC_MODES.join('|')}`)
  }
  if (!Number.isInteger(resolved.maxArchives) || resolved.maxArchives < LIMITS.MIN_MAX_ARCHIVES || resolved.maxArchives > LIMITS.MAX_MAX_ARCHIVES) {
    throw badConfig(`maxArchives must be an integer in [${LIMITS.MIN_MAX_ARCHIVES}, ${LIMITS.MAX_MAX_ARCHIVES}]`)
  }
  if (!Number.isInteger(resolved.maxArchiveBytes) || resolved.maxArchiveBytes < LIMITS.MIN_MAX_ARCHIVE_BYTES || resolved.maxArchiveBytes > LIMITS.MAX_MAX_ARCHIVE_BYTES) {
    throw badConfig(`maxArchiveBytes must be an integer in [${LIMITS.MIN_MAX_ARCHIVE_BYTES}, ${LIMITS.MAX_MAX_ARCHIVE_BYTES}]`)
  }
  if (typeof resolved.dataDir !== 'string') throw badConfig('dataDir must be a string')
  try {
    validateKtRewindSettings(resolved)
  } catch (error) {
    throw badConfig(messageOf(error).replace(/^kt-rewind settings: /u, ''))
  }
  return resolved
}

/**
 * 插件挂载。enabled:false 时不注册任何东西；非法配置在加载期响亮抛错。
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文。
 * @param {Record<string, any>} [config] - 插件配置。
 */
export async function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  if (resolved.enabled === false) return

  const logger = ctx.logger(PLUGIN_NAME)
  /** @type {(message: string) => void} */
  const warn = (message) => logger.warn(message)

  // 运行时版本门（Q24）：版本可读且不在已验证清单 → 记录原因并停用，不带着未知差异改会话。
  const hostCompat = checkHostCompatibility(readHostDshVersion())
  if (!hostCompat.ok) {
    warn(hostCompat.detail)
    return
  }

  // 活配置：新宿主把 volatile 字段解析为引用并就地更新，读值一律走 getLive()。
  let liveConfig = resolved
  const volatileRefs = collectVolatileRefs(config)
  let volatileValues = volatileRefs.map(ref => ref.get())
  const getLive = () => {
    if (volatileRefs.length === 0) return liveConfig
    const current = volatileRefs.map(ref => ref.get())
    if (current.some((value, index) => value !== volatileValues[index])) {
      volatileValues = current
      liveConfig = resolveConfig(config)
    }
    return liveConfig
  }
  const dataDirOf = () => archive.resolveDataDir(getLive().dataDir)

  // 宿主运行时按职责分模块组装（各模块行为与原 apply 闭包内同段代码一致，绑定/顺序不变）。
  const { handoffHost, tidyHost, contextGuardGet, contextGuardAction, toolStatus, squadDirectSend, squadBoardHost } = createHostServices({
    ctx, dataDirOf, getLive, getPrecompact: () => precompact, logger, warn,
  })
  const { precompact, buildCompactDocument, compactionOverride, readContextUsage, contextPanelInfo } = createHostPrecompact({
    ctx, dataDirOf, getLive, handoffHost, warn,
  })
  const { getTablePromise, schedule, drain, recordsFor, projectionStatus, setUndoReplay } = createHostStore({ ctx, warn })
  const {
    handleList, runManualCompactionWithLifecycle, archiveAndReplace, appendHideRangeRecord, performTruncation, performUndo,
  } = createHostRewind({
    ctx, dataDirOf, drain, getLive, precompact, readContextUsage, recordsFor, schedule, setUndoReplay, warn,
  })
  const { compactionSettingsInfo, contextUsageInfo, setPreserveDocument, setCompactionSettings } = createHostSettings({
    compactionOverride, ctx, dataDirOf, getLive, readContextUsage,
  })
  const {
    handleCommand, handleHandoff, renderRecallHits, cancelManualCompaction,
  } = createHostCommands({
    buildCompactDocument, compactionOverride, ctx, dataDirOf, drain, getLive, getTablePromise, handleList, handoffHost,
    performTruncation, performUndo, precompact, projectionStatus, recordsFor, runManualCompactionWithLifecycle, schedule, tidyHost, warn,
  })
  await registerHostSurface({
    appendHideRangeRecord, archiveAndReplace, cancelManualCompaction, compactionSettingsInfo, contextGuardAction, contextGuardGet,
    contextPanelInfo, contextUsageInfo, ctx, drain, handleCommand, handleHandoff, handoffHost, performTruncation, performUndo, recordsFor,
    renderRecallHits, schedule, setCompactionSettings, setPreserveDocument, squadBoardHost, squadDirectSend, tidyHost, toolStatus, warn,
  })

  return undefined
}

export { ktRewindLegacySettingsSchema, ktRewindSettingsNamespace }
export { readContextWindowTokens }
