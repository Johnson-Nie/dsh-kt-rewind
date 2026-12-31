// host-settings.mjs — 从 index.mjs apply 闭包机械下沉的宿主模块（行为不变）。
import { COMPACTION_PRESERVE_FILENAME } from './compaction-host.mjs'
import { DEFAULTS, LIMITS, SETTINGS_NS, SUBAGENT_MODEL_SYNC_MODES } from './constants.mjs'
import fs from 'node:fs/promises'
import { messageOf } from './errors.mjs'
import path from 'node:path'

export function createHostSettings(deps) {
  const { compactionOverride, ctx, dataDirOf, getLive, readContextUsage } = deps
  const PRESERVE_DOC_MAX_BYTES = 128 * 1024
  const PRESERVE_PREVIEW_MAX_CHARS = 64 * 1024

  /**
   * 组装压缩与交接设置载荷（设置页读取与写入后共用同一形状）。
   * @param {{replaceNative?: boolean, thresholdPercent?: number, thresholdTokens?: number, handoffEnabled?: boolean, handoffAutoOpen?: boolean, subagentModelSync?: string}} patch - 本次写入覆盖（用于 mock settings 未刷新 volatile 时回显）。
   */
  async function compactionSettingsPayload(patch = {}, sessionId) {
    const preservePath = path.join(dataDirOf(), COMPACTION_PRESERVE_FILENAME)
    let preserveExists = false
    let raw = ''
    try {
      raw = await fs.readFile(preservePath, 'utf8')
      preserveExists = true
    } catch {
      preserveExists = false
    }
    const preserveTruncated = raw.length > PRESERVE_PREVIEW_MAX_CHARS
    const preserveContent = preserveTruncated ? raw.slice(0, PRESERVE_PREVIEW_MAX_CHARS) : raw
    const live = getLive()
    return {
      replaceNative: patch.replaceNative !== undefined ? patch.replaceNative : live.compactReplaceNative === true,
      thresholdPercent: patch.thresholdPercent !== undefined ? patch.thresholdPercent : (live.compactThresholdPercent ?? 0),
      thresholdTokens: patch.thresholdTokens !== undefined ? patch.thresholdTokens : (live.compactThresholdTokens ?? 0),
      usage: readContextUsage(sessionId),
      preservePath,
      preserveExists,
      preserveContent,
      preserveTruncated,
      activeEngines: compactionOverride.count(),
      handoffEnabled: patch.handoffEnabled !== undefined ? patch.handoffEnabled : live.handoffEnabled !== false,
      handoffAutoOpen: patch.handoffAutoOpen !== undefined ? patch.handoffAutoOpen : live.handoffAutoOpen !== false,
      handoffDialogPrebuild: patch.handoffDialogPrebuild !== undefined ? patch.handoffDialogPrebuild : live.handoffDialogPrebuild === true,
      pressureWarnSteps: patch.pressureWarnSteps !== undefined ? patch.pressureWarnSteps : live.pressureWarnSteps !== false,
      pressureWarnImages: patch.pressureWarnImages !== undefined ? patch.pressureWarnImages : live.pressureWarnImages !== false,
      pressureWarnTokens: patch.pressureWarnTokens !== undefined ? patch.pressureWarnTokens : live.pressureWarnTokens !== false,
      subagentModelSync: patch.subagentModelSync !== undefined ? patch.subagentModelSync : (live.subagentModelSync ?? DEFAULTS.SUBAGENT_MODEL_SYNC),
    }
  }

  /**
   * 读取压缩接管开关、阈值与保留要求文档信息（设置页用）。
   * @returns {Promise<{ok: true, json: string}>} 结果。
   */
  async function compactionSettingsInfo(sessionId) {
    return { ok: true, json: JSON.stringify(await compactionSettingsPayload({}, sessionId)) }
  }

  /** 读取真实上下文用量与生效阈值（设置页用量回显）。 */
  async function contextUsageInfo(sessionId) {
    return { ok: true, json: JSON.stringify(readContextUsage(sessionId)) }
  }

  /**
   * 在线读写保留要求文档（空内容 = 删除该文件、恢复不追加）。
   * @param {{content?: unknown}} input - 写入参数。
   */
  async function setPreserveDocument(input) {
    const content = input?.content
    if (typeof content !== 'string') return { ok: false, error: '保留要求内容必须是字符串' }
    if (Buffer.byteLength(content, 'utf8') > PRESERVE_DOC_MAX_BYTES) {
      return { ok: false, error: '保留要求内容不能超过 128 KB，请精简后再保存' }
    }
    const preservePath = path.join(dataDirOf(), COMPACTION_PRESERVE_FILENAME)
    try {
      if (content.trim() === '') {
        await fs.rm(preservePath, { force: true })
      } else {
        await fs.mkdir(path.dirname(preservePath), { recursive: true })
        const tmp = `${preservePath}.tmp-${process.pid}-${Date.now()}`
        try {
          await fs.writeFile(tmp, content, 'utf8')
          await fs.rename(tmp, preservePath)
        } finally {
          await fs.rm(tmp, { force: true }).catch(() => {})
        }
      }
      return { ok: true, json: JSON.stringify(await compactionSettingsPayload()) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * 写入压缩/交接设置（通过 DSH Settings 持久化，volatile 即时生效）。
   * @param {{replaceNative?: unknown, thresholdPercent?: unknown, thresholdTokens?: unknown, handoffEnabled?: unknown, handoffAutoOpen?: unknown, handoffDialogPrebuild?: unknown, pressureWarnSteps?: unknown, pressureWarnImages?: unknown, pressureWarnTokens?: unknown, subagentModelSync?: unknown}} patch - 要保存的字段。
   * @returns {Promise<{ok: true, json: string} | {ok: false, error: string}>} 结果。
   */
  async function setCompactionSettings(patch) {
    const settings = ctx.get('settings')
    if (settings === undefined || typeof settings.update !== 'function') {
      return { ok: false, error: 'settings 服务不可用，无法保存压缩设置' }
    }
    const fields = {}
    const echo = {}
    if (patch?.replaceNative !== undefined) {
      if (typeof patch.replaceNative !== 'boolean') return { ok: false, error: 'replaceNative 必须是布尔值' }
      fields.compactReplaceNative = patch.replaceNative
      echo.replaceNative = patch.replaceNative
    }
    if (patch?.thresholdPercent !== undefined) {
      const percent = Number(patch.thresholdPercent)
      if (!Number.isInteger(percent) || percent < 0 || percent > 99) {
        return { ok: false, error: '压缩触发阈值必须是 0–99 的整数（百分数；0 或留空 = 使用宿主原生阈值）' }
      }
      fields.compactThresholdPercent = percent
      echo.thresholdPercent = percent
    }
    if (patch?.thresholdTokens !== undefined) {
      const tokens = patch.thresholdTokens === null || patch.thresholdTokens === '' ? 0 : Number(patch.thresholdTokens)
      if (!Number.isInteger(tokens) || tokens < 0 || tokens > LIMITS.MAX_COMPACT_THRESHOLD_TOKENS) {
        return { ok: false, error: `绝对压缩触发阈值必须是 0–${LIMITS.MAX_COMPACT_THRESHOLD_TOKENS} 的整数（0 或留空 = 使用原生/百分比阈值）` }
      }
      fields.compactThresholdTokens = tokens
      echo.thresholdTokens = tokens
    }
    // 互斥/覆盖：绝对阈值优先；设置任一 > 0 时清除另一通道（同次传入两者亦以绝对阈值胜出），0 仅清除对应通道。
    if ((fields.compactThresholdTokens ?? 0) > 0) {
      fields.compactThresholdPercent = 0
      echo.thresholdPercent = 0
    } else if ((fields.compactThresholdPercent ?? 0) > 0) {
      fields.compactThresholdTokens = 0
      echo.thresholdTokens = 0
    }
    for (const key of ['handoffEnabled', 'handoffAutoOpen', 'handoffDialogPrebuild', 'pressureWarnSteps', 'pressureWarnImages', 'pressureWarnTokens']) {
      if (patch?.[key] !== undefined) {
        if (typeof patch[key] !== 'boolean') return { ok: false, error: `${key} 必须是布尔值` }
        fields[key] = patch[key]
        echo[key] = patch[key]
      }
    }
    if (patch?.subagentModelSync !== undefined) {
      if (!SUBAGENT_MODEL_SYNC_MODES.includes(/** @type {any} */ (patch.subagentModelSync))) {
        return { ok: false, error: `subagentModelSync 必须是 ${SUBAGENT_MODEL_SYNC_MODES.join('|')} 之一` }
      }
      fields.subagentModelSync = patch.subagentModelSync
      echo.subagentModelSync = patch.subagentModelSync
    }
    if (Object.keys(fields).length === 0) return { ok: false, error: '没有可保存的压缩设置' }
    try {
      await settings.update(SETTINGS_NS, fields)
      compactionOverride.sync()
      return { ok: true, json: JSON.stringify(await compactionSettingsPayload(echo)) }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
  return { compactionSettingsPayload, compactionSettingsInfo, contextUsageInfo, setPreserveDocument, setCompactionSettings }
}
