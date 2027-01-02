// lib/squad-status.mjs — 成员状态行解析与完成 gating（#46）。
//
// 成员最终回答首行写状态行：`[done] <reason>` / `[partial] <reason>` / `[blocked] <reason>`。
// 取舍：无状态行视为完成（fail-open）——旧成员或未按契约回报时不能让任务永远卡在 in_progress；
// 只有显式 [partial]/[blocked] 才拦截完成并恢复 claim 前状态（pending、无 owner）。
import { lastAssistantText } from './squad-receipt.mjs'

const STATUS_LINE_RE = /^\[(done|partial|blocked)\]\s*(.*)$/iu

/** 解析答案首行状态行；无状态行返回 null。 */
export function parseMemberStatusLine(answer) {
  const text = String(answer ?? '').replace(/^\uFEFF/u, '')
  const first = text.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? ''
  const match = STATUS_LINE_RE.exec(first)
  if (!match) return null
  return { status: match[1].toLowerCase(), reason: match[2].trim() }
}

/**
 * 判定成员把任务置 complete 是否放行。
 * @returns {{allow: boolean, status: 'done'|'partial'|'blocked', reason: string, failOpen: boolean, restore: {status: 'pending', ownerId: null, ownerName: null}|null}}
 */
export function gateMemberCompletion({ answer } = {}) {
  const parsed = parseMemberStatusLine(answer)
  if (!parsed) {
    return { allow: true, status: 'done', reason: '', failOpen: true, restore: null }
  }
  if (parsed.status === 'done') {
    return { allow: true, status: 'done', reason: parsed.reason, failOpen: false, restore: null }
  }
  return {
    allow: false,
    status: parsed.status,
    reason: parsed.reason,
    failOpen: false,
    restore: { status: 'pending', ownerId: null, ownerName: null },
  }
}

/** 成员回报文本：优先成员会话末条 assistant 文本，其次 team_task_update 的 description。 */
export function memberGateAnswer(agent, exec) {
  const fromAgent = lastAssistantText(agent)
  if (parseMemberStatusLine(fromAgent)) return fromAgent
  const desc = exec?.arguments?.description
  if (typeof desc === 'string' && parseMemberStatusLine(desc)) return desc
  return fromAgent || (typeof desc === 'string' ? desc : '')
}
