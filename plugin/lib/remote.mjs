// lib/remote.mjs — ktRewind Typert Remote 宿主服务（方法实现委托 index.mjs 的闭包）。

import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { REWIND_SERVICE } from './wire.mjs'

/**
 * ktRewind Remote 服务：listCheckpoints/rewindTo/retryTurn/deleteMessage/deleteTurn/withdrawMessage/undo/handoffSession/handoffOptions/handoffSessionWithOptions/tidyGet/tidySavePolicy/tidyCall，以及手动压缩取消 compactCancel。
 * compactCancel 已在本类与 index.mjs remoteDeps 实现，客户端当前经既有 tidyCall 通道传 {"op":"compactCancel","sessionId":"…"} 调用同一宿主实现；
 * lib/wire.mjs 的 TYPERT 描述符与 client REWIND_INVOCATIONS 仍为 13 项，未把 compactCancel 加入该显式描述符表（该 Remote 方法保留给直接调用方）。
 * 依赖放普通数据属性（不放 #private）：Remote 调用经 cordis traceable proxy 时
 * this 是 Proxy，私有品牌检查会抛错。
 */
export class KtRewindRemoteService extends TypertRemoteService {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文。
   * @param {Record<string, (...args: any[]) => Promise<any>>} deps - 方法实现闭包。
   */
  constructor(ctx, deps) {
    super(ctx, REWIND_SERVICE)
    this._deps = deps
  }

  /** @param {string} sessionId @returns {Promise<any>} */
  async listCheckpoints(sessionId) {
    return this._deps.listCheckpoints(sessionId)
  }

  /** @param {string} sessionId @param {number} seq @returns {Promise<any>} */
  async rewindTo(sessionId, seq) {
    return this._deps.rewindTo(sessionId, seq)
  }

  async retryTurn(sessionId, seq) {
    return this._deps.retryTurn(sessionId, seq)
  }

  /** @param {string} sessionId @param {number} seq @returns {Promise<any>} */
  async deleteMessage(sessionId, seq) {
    return this._deps.deleteMessage(sessionId, seq)
  }

  /** @param {string} sessionId @param {number} seq @returns {Promise<any>} */
  async withdrawMessage(sessionId, seq) {
    return this._deps.withdrawMessage(sessionId, seq)
  }

  /** @param {string} sessionId @param {number} seq @returns {Promise<any>} */
  async deleteTurn(sessionId, seq) {
    return this._deps.deleteTurn(sessionId, seq)
  }

  /** @param {string} sessionId @returns {Promise<any>} */
  async undo(sessionId) {
    return this._deps.undo(sessionId)
  }

  /** @param {string} sessionId @param {string} focus @returns {Promise<any>} */
  async handoffSession(sessionId, focus) {
    return this._deps.handoffSession(sessionId, focus)
  }

  /** @param {string} sessionId @returns {Promise<any>} */
  async handoffOptions(sessionId) {
    return this._deps.handoffOptions(sessionId)
  }

  /** @param {string} sessionId @param {string} focus @param {string} optionsJson @returns {Promise<any>} */
  async handoffSessionWithOptions(sessionId, focus, optionsJson) {
    return this._deps.handoffSessionWithOptions(sessionId, focus, optionsJson)
  }

  /** @returns {Promise<any>} */
  async tidyGet() {
    return this._deps.tidyGet()
  }

  /** @param {string} policyJson @returns {Promise<any>} */
  async tidySavePolicy(policyJson) {
    return this._deps.tidySavePolicy(policyJson)
  }

  /** @param {string} opJson @returns {Promise<any>} */
  async tidyCall(opJson) {
    return this._deps.tidyCall(opJson)
  }

  /**
   * 取消当前会话进行中的手动压缩：提交前 abort 摘要模型调用并零副作用返回；提交已开始则拒绝「已提交，不可取消」。
   * @param {string} sessionId - 会话 id。
   * @returns {Promise<{ok: true, text: string} | {ok: false, error: string}>} 结果。
   */
  async compactCancel(sessionId) {
    return this._deps.compactCancel(sessionId)
  }

}
