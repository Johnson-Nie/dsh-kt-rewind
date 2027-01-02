// test/squad-receipt.test.mjs — #45 成员报告文件模式：回执组装、4KiB 内联、报告落盘权限、契约与 hook 接线。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  RECEIPT_INLINE_LIMIT,
  RECEIPT_REPORT_MAX_BYTES,
  buildMemberReceipt,
  extractMemberAnswer,
  lastAssistantText,
  rewriteResultText,
  sanitizeReceiptTaskId,
} from '../lib/squad-receipt.mjs'
import { memberContractText } from '../lib/squad-mode.mjs'
import { verifierContractText } from '../lib/squad-verifier.mjs'
import { installSquadWorktrees } from '../lib/squad-worktree.mjs'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kt-squad-receipt-'))
}

test('≤4KiB 原样内联：不落盘、不改写文本', () => {
  const dir = tempDir()
  try {
    const answer = '[done] 完成\n结论：全部通过。'
    const receipt = buildMemberReceipt({ taskId: 'task-1', answer, dataDir: dir })
    assert.equal(receipt.text, answer)
    assert.equal(receipt.reportPath, null)
    assert.equal(receipt.truncated, false)
    assert.equal(fs.readdirSync(dir).length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('>4KiB 落盘：回执带路径、回执总长 ≤4KiB、目录 0700 文件 0600', () => {
  const dir = tempDir()
  try {
    const answer = `[done] 长报告\n${'甲'.repeat(3000)}`
    const bytes = Buffer.byteLength(answer, 'utf8')
    assert.ok(bytes > RECEIPT_INLINE_LIMIT)
    const receipt = buildMemberReceipt({ taskId: 'task-42', answer, dataDir: dir })
    assert.equal(receipt.truncated, true)
    assert.equal(path.dirname(receipt.reportPath), dir)
    assert.match(path.basename(receipt.reportPath), /^task-42-[A-Za-z0-9_-]+-report\.md$/u)
    assert.equal(fs.readFileSync(receipt.reportPath, 'utf8'), answer)
    assert.ok(receipt.text.startsWith(receipt.inline))
    assert.ok(Buffer.byteLength(receipt.inline, 'utf8') <= RECEIPT_INLINE_LIMIT)
    assert.ok(Buffer.byteLength(receipt.text, 'utf8') <= RECEIPT_INLINE_LIMIT, '最终回执（内联+note）总字节应 ≤4096')
    assert.ok(receipt.text.includes(receipt.reportPath))
    assert.ok(receipt.text.includes('4KiB'))
    // 内联部分不含 4KiB 之后的正文
    assert.equal(receipt.text.includes('甲'.repeat(3000)), false)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(receipt.reportPath).mode & 0o777, 0o600)
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('#45 回执总长 ≤4KiB：answer 5000 字含完整路径 note；带 hint 预留字节时总长仍 ≤4KiB', () => {
  const dir = tempDir()
  try {
    const answer = `[done] 长回答\n${'乙'.repeat(5000)}`
    const receipt = buildMemberReceipt({ taskId: 'task-4096', answer, dataDir: dir })
    const total = Buffer.byteLength(receipt.text, 'utf8')
    assert.ok(total <= RECEIPT_INLINE_LIMIT, `回执总字节 ${total} 应 ≤ ${RECEIPT_INLINE_LIMIT}`)
    assert.equal(receipt.truncated, true)
    assert.ok(receipt.text.includes(receipt.reportPath))
    assert.ok(receipt.text.includes('4KiB'))
    assert.ok(receipt.text.startsWith(receipt.inline))
    assert.equal(fs.readFileSync(receipt.reportPath, 'utf8'), answer)

    // 带 hint 预留：最终 回执 + "\n\n" + hint ≤ 4096
    const hint = `<team-hint>\n可派发(20): ${Array.from({ length: 8 }, (_, i) => `task-${i}`).join(', ')} …\n</team-hint>`
    const hintBytes = Buffer.byteLength(`\n\n${hint}`, 'utf8')
    const withHint = buildMemberReceipt({ taskId: 'task-4096', answer, dataDir: dir, reserveBytes: hintBytes })
    const finalText = `${withHint.text}\n\n${hint}`
    assert.ok(Buffer.byteLength(finalText, 'utf8') <= RECEIPT_INLINE_LIMIT, '带 hint 时回执总字节仍应 ≤4096')
    assert.ok(withHint.text.includes(withHint.reportPath))
    assert.ok(withHint.text.includes('4KiB'))
    assert.equal(withHint.text.includes('乙'.repeat(3000)), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('≤1MiB 上限：超过 1MiB 的报告截断到 1MiB 并在回执标注', () => {
  const dir = tempDir()
  try {
    const answer = `[done] 超长\n${'x'.repeat(RECEIPT_REPORT_MAX_BYTES + 100)}`
    const receipt = buildMemberReceipt({ taskId: 'task-big', answer, dataDir: dir })
    const size = fs.statSync(receipt.reportPath).size
    assert.ok(size <= RECEIPT_REPORT_MAX_BYTES)
    assert.equal(receipt.reportTruncated, true)
    assert.ok(receipt.text.includes('1MiB'))
    assert.ok(receipt.text.includes(receipt.reportPath))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('task id 文件名安全化：路径分隔与点号不能逃出数据目录', () => {
  const dir = tempDir()
  try {
    const answer = '[done] x\n' + 'y'.repeat(5000)
    const receipt = buildMemberReceipt({ taskId: '../../etc/passwd', answer, dataDir: dir })
    assert.equal(path.dirname(receipt.reportPath), dir)
    assert.equal(path.basename(receipt.reportPath).includes('..'), false)
    assert.equal(path.basename(receipt.reportPath).includes('/'), false)
    assert.ok(path.basename(receipt.reportPath).endsWith('-report.md'))
    assert.equal(sanitizeReceiptTaskId('a b/c'), 'a_b_c')
    assert.equal(sanitizeReceiptTaskId(''), 'member')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('契约文本：成员与验证员提示词均告知结论打头、前 4KiB、长报告写报告文件', () => {
  const stateDir = '/tmp/squad-state-test'
  const cli = '/tmp/kt-squad'
  for (const text of [memberContractText(stateDir, cli), verifierContractText(stateDir, cli)]) {
    assert.ok(text.includes('结论打头'))
    assert.ok(text.includes('4KiB'))
    assert.ok(text.includes('报告文件'))
  }
})

test('成员答案提取：派单结果文本或 activation 后读成员会话末条 assistant 文本', () => {
  assert.equal(extractMemberAnswer({ isError: false, value: { text: '结果A' } }), '结果A')
  assert.equal(extractMemberAnswer({ isError: false, content: [{ type: 'text', text: '结果B' }] }), '结果B')
  const member = {
    name: 'worker-1',
    session: {
      snapshotEvents: () => [
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '较早' }] } } },
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '[done] 最新结论' }] } } },
      ],
    },
  }
  const ctx = { get: (svc) => (svc === 'agents' ? { list: () => [member] } : undefined) }
  const activation = { isError: false, value: { kind: 'activation', name: 'worker-1' }, content: [{ type: 'text', text: '{"kind":"activation"}' }] }
  assert.equal(extractMemberAnswer(activation, { ctx }), '[done] 最新结论')
  assert.equal(extractMemberAnswer({ isError: true, content: [{ type: 'text', text: '失败' }] }), '')
})

test('回归 #45/#46：真实 assistant/message 形状（data.message.content）可读，旧 data.content 夹具仍兼容', () => {
  const real = {
    session: {
      snapshotEvents: () => [
        { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '[partial] 真实形状差回归' }] } } },
      ],
    },
  }
  assert.equal(lastAssistantText(real), '[partial] 真实形状差回归')
  const legacy = {
    session: { snapshotEvents: () => [{ type: 'assistant/message', data: { content: [{ type: 'text', text: '[done] 旧夹具' }] } }] },
  }
  assert.equal(lastAssistantText(legacy), '[done] 旧夹具')
  const mixed = {
    session: {
      snapshotEvents: () => [
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '前一条' }] } } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '[blocked] 真实形状被阻塞' }] } } },
      ],
    },
  }
  assert.equal(lastAssistantText(mixed), '[blocked] 真实形状被阻塞')
})

test('hook：队长收到成员长回答时改写派单结果并落盘报告', async () => {
  const dataDir = tempDir()
  const handlers = new Map()
  const rootAgent = {
    session: { header: { id: 'root-r', delegationDepth: 0 } },
    ctx: { get: () => ({ composedPreset: () => 'squad' }) },
  }
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) || []
      list.push(fn)
      handlers.set(name, list)
      return () => {}
    },
    inject(_deps, cb) { cb({ tools: { register() { return () => {} } } }) },
    get(service) {
      if (service === 'agentPresets') return { composedPreset: () => 'squad' }
      if (service === 'agents') return { get: (id) => (id === 'root-r' ? rootAgent : undefined), list: () => [rootAgent] }
      return undefined
    },
    effect() {},
  }
  const host = installSquadWorktrees({ ctx, dataDirOf: () => dataDir, warn: () => {} })
  try {
    const post = handlers.get('tools/post-execute')[0]
    const answer = `[done] 详细报告\n${'长'.repeat(3000)}`
    const decision = await post(
      { name: 'subagent', agent: rootAgent, arguments: { prompt: '请完成 task-77 并回报', task_id: 'task-77' } },
      { isError: false, value: { text: answer }, content: [{ type: 'text', text: answer }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(decision.kind, 'accept')
    const text = decision.content.map((b) => b.text).join('\n')
    const reportName = text.match(/task-77-[A-Za-z0-9_-]+-report\.md/u)?.[0]
    assert.ok(reportName, '回执 note 应带唯一后缀报告文件名')
    const reportPath = path.join(dataDir, reportName)
    assert.ok(fs.existsSync(reportPath))
    assert.ok(text.includes(reportPath))
    assert.ok(text.startsWith(answer.slice(0, 100)))
    assert.equal(text.includes('长'.repeat(3000)), false)

    // ≤4KiB 原样内联：不改写
    const shortAnswer = '[done] 短结论'
    const shortDecision = await post(
      { name: 'subagent', agent: rootAgent, arguments: { prompt: 'task-78', task_id: 'task-78' } },
      { isError: false, value: { text: shortAnswer }, content: [{ type: 'text', text: shortAnswer }] },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(shortDecision.content, undefined, '≤4KiB 不改写结果，原样内联')
  } finally {
    host.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('#52 同 taskId 两次 >4KiB：报告文件名唯一后缀不互相覆盖，两份都在且路径一致', () => {
  const dir = tempDir()
  try {
    const answerA = `[done] 第一份\n${'甲'.repeat(3000)}`
    const answerB = `[done] 第二份\n${'乙'.repeat(3000)}`
    const first = buildMemberReceipt({ taskId: 'task-same', answer: answerA, dataDir: dir })
    const second = buildMemberReceipt({ taskId: 'task-same', answer: answerB, dataDir: dir })
    assert.equal(first.truncated && second.truncated, true)
    assert.notEqual(first.reportPath, second.reportPath)
    assert.match(path.basename(first.reportPath), /^task-same-[A-Za-z0-9_-]+-report\.md$/u)
    assert.match(path.basename(second.reportPath), /^task-same-[A-Za-z0-9_-]+-report\.md$/u)
    assert.equal(fs.readFileSync(first.reportPath, 'utf8'), answerA)
    assert.equal(fs.readFileSync(second.reportPath, 'utf8'), answerB)
    assert.ok(first.text.includes(first.reportPath))
    assert.ok(second.text.includes(second.reportPath))
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(first.reportPath).mode & 0o777, 0o600)
      assert.equal(fs.statSync(second.reportPath).mode & 0o777, 0o600)
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('#52 4KiB 边界：恰好 4096 字节原样内联不落盘，4097 字节落盘', () => {
  const dir = tempDir()
  try {
    const exact = 'a'.repeat(RECEIPT_INLINE_LIMIT)
    const at = buildMemberReceipt({ taskId: 'task-edge', answer: exact, dataDir: dir })
    assert.equal(at.truncated, false)
    assert.equal(at.reportPath, null)
    assert.equal(at.text, exact)
    assert.deepEqual(fs.readdirSync(dir), [])
    const over = buildMemberReceipt({ taskId: 'task-edge', answer: `${exact}b`, dataDir: dir })
    assert.equal(over.truncated, true)
    assert.ok(fs.existsSync(over.reportPath))
    assert.ok(over.text.includes(over.reportPath))
    assert.ok(Buffer.byteLength(over.text, 'utf8') <= RECEIPT_INLINE_LIMIT)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('#52 value-only 决策改写：字符串与对象文本字段都替换为回执，accept 等字段不变', () => {
  const dir = tempDir()
  try {
    const answer = `[done] value-only 长报告\n${'岗'.repeat(3200)}`
    const receipt = buildMemberReceipt({ taskId: 'task-value', answer, dataDir: dir })
    assert.equal(receipt.truncated, true)
    // value 为字符串
    const strOut = rewriteResultText({ kind: 'accept', value: answer }, { value: { text: answer } }, receipt.text)
    assert.equal(strOut.kind, 'accept')
    assert.equal(strOut.value, receipt.text)
    assert.ok(strOut.value.includes(receipt.reportPath))
    // value 为对象：递归替换文本字段，accept/meta 等其它字段保持
    const objOut = rewriteResultText(
      { kind: 'accept', value: { accept: true, value: answer, meta: { ok: true, n: 2 } } },
      { value: { text: answer } },
      receipt.text,
    )
    assert.equal(objOut.kind, 'accept')
    assert.equal(objOut.value.accept, true)
    assert.equal(objOut.value.value, receipt.text)
    assert.deepEqual(objOut.value.meta, { ok: true, n: 2 })
    assert.ok(objOut.value.value.includes(receipt.reportPath))
    // content 数组形状（text 块）
    const arrOut = rewriteResultText(
      { kind: 'accept', value: { accept: true, content: [{ type: 'text', text: answer }, { type: 'text', text: '尾部短说明' }] } },
      { value: { text: answer } },
      receipt.text,
    )
    assert.equal(arrOut.value.accept, true)
    assert.equal(arrOut.value.content[0].text, receipt.text)
    assert.equal(arrOut.value.content[1].text, '尾部短说明')
    // ≤4KiB：text === 原答案时保持原值不变
    const shortOut = rewriteResultText({ kind: 'accept', value: { accept: true, value: '短答案' } }, { value: { text: '短答案' } }, '短答案')
    assert.equal(shortOut.value.value, '短答案')
    // 非 accept 决策原样透传
    const deny = { kind: 'deny', reason: 'x' }
    assert.equal(rewriteResultText(deny, { value: { text: answer } }, receipt.text), deny)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
