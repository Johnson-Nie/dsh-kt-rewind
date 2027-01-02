// lib/squad-completion.mjs — #53 异步 completion 回执：改写宿主 subagent-settled / agent-message 通知。
// 宿主 subagent 是异步 activation：派单工具当场返回时成员尚未写完，答案在成员 settle 后由
// 宿主以 user 消息（source.kind=subagent-settled / agent-message）经 followup 投给队长；
// 该消息在队长下一步 agent/pre-step 进入模型前被本模块改写为 ≤4KiB 回执（超限落盘报告）。
import { buildMemberReceipt, lastAssistantText } from './squad-receipt.mjs'
import { anySquadMemberRunning, buildTeamHint, listRootTasks } from './squad-team-hint.mjs'

const COMPLETION_KINDS = new Set(['subagent-settled', 'agent-message'])
const CLOSING_LABEL = 'Its closing message:'
const RECEIPT_MARK = '[squad-receipt]'
const HINT_MARK = '<team-hint>'

function textBlocks(message) {
  return Array.isArray(message?.content) ? message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string') : []
}

function findMember(ctx, senderId) {
  try {
    const agents = ctx?.get?.('agents')
    const direct = typeof agents?.get === 'function' ? agents.get(senderId) : undefined
    if (direct?.session?.header) return direct
    if (typeof agents?.list === 'function') return agents.list().find((a) => a?.id === senderId || a?.session?.header?.id === senderId)
  } catch { /* ignore */ }
  return undefined
}

/** 提取成员答案：settled 取成员会话末条 assistant 文本（缺失回退 closing 文本块）；relay 取署名块之后的正文。 */
export function extractCompletionAnswer(message, member) {
  const blocks = textBlocks(message)
  if (message?.source?.kind === 'agent-message') {
    const body = /^Agent .+ sent a message: /u.test(blocks[0]?.text ?? '') ? blocks.slice(1) : blocks
    return body.map((b) => b.text).join('\n')
  }
  const labelAt = blocks.findIndex((b) => b.text.trim() === CLOSING_LABEL)
  if (labelAt < 0) return ''
  const closing = blocks.slice(labelAt + 1).map((b) => b.text).join('\n')
  if (!closing.trim()) return ''
  const fromSession = lastAssistantText(member)
  return fromSession.trim() ? fromSession : closing
}

/** 改写一条宿主 completion/relay 消息为小队回执；不需要改写返回 null。 */
export async function rewriteSquadCompletion({ ctx, rootAgent, message, dataDir } = {}) {
  const source = message?.source
  if (!COMPLETION_KINDS.has(source?.kind)) return null
  const senderId = typeof source.senderSessionId === 'string' ? source.senderSessionId : ''
  if (!senderId) return null
  if (textBlocks(message).some((b) => b.text.includes(RECEIPT_MARK) || b.text.includes(HINT_MARK))) return null
  const answer = extractCompletionAnswer(message, findMember(ctx, senderId))
  if (!answer.trim()) return null
  const tasks = await listRootTasks(ctx, rootAgent)
  const owned = tasks.find((t) => t && t.ownerId === senderId)
  const taskId = typeof owned?.id === 'string' && owned.id.trim() ? owned.id.trim() : senderId
  const hint = anySquadMemberRunning(ctx, rootAgent) ? '' : buildTeamHint(tasks)
  const reserveBytes = hint ? Buffer.byteLength(`\n\n${hint}`, 'utf8') : 0
  const receipt = buildMemberReceipt({ taskId, answer, dataDir, reserveBytes, unique: taskId === senderId ? undefined : senderId })
  if (!receipt.truncated && !hint) return null
  const text = hint ? `${receipt.text}\n\n${hint}` : receipt.text
  return { ...message, content: [{ type: 'text', text }] }
}

/** 改写 pre-step 消息列表；无改动返回原数组（保持引用不变）。 */
export async function rewriteCompletionMessages({ ctx, rootAgent, messages, dataDir } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  let changed = false
  const out = []
  for (const message of messages) {
    const rewritten = await rewriteSquadCompletion({ ctx, rootAgent, message, dataDir })
    if (rewritten) { out.push(rewritten); changed = true } else out.push(message)
  }
  return changed ? out : messages
}
