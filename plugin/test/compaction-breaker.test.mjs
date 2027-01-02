// test/compaction-breaker.test.mjs — issue #42：压缩熔断纯状态机（verify→suspended→再武装三条件/手动复位/估算兜底/跨会话隔离）。
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createCompactionBreaker,
  loadBreakerState,
  reduceCompactionBreaker,
  saveBreakerState,
} from '../lib/compaction-breaker.mjs'

const BUDGET = 100000
const WINDOW = 200000

function submitted(state = createCompactionBreaker(), extra = {}) {
  return reduceCompactionBreaker(state, { type: 'auto-submitted', budgetTokens: BUDGET, windowTokens: WINDOW, at: 1000, ...extra }).state
}
function usage(state, tokens, extra = {}) {
  return reduceCompactionBreaker(state, { type: 'usage', tokens, measured: true, budgetTokens: BUDGET, windowTokens: WINDOW, at: 2000, ...extra })
}

describe('#42 压缩熔断纯状态机', () => {
  it('提交自动压缩置 verify；下次实测 usage 仍≥预算→挂起并通知（用户可见消息）', () => {
    assert.equal(createCompactionBreaker().phase, 'idle')
    const verifying = submitted()
    assert.equal(verifying.phase, 'verify')
    const res = usage(verifying, BUDGET)
    assert.equal(res.state.phase, 'suspended')
    assert.equal(res.notify, true)
    assert.match(res.message, /熔断|挂起/u)
    assert.match(res.message, /手动压缩仍可用/u)
    assert.match(res.message, /实测/u)
  })

  it('verify 阶段 usage 回到预算内→解除 verify 回到 idle，不挂起不通知', () => {
    const res = usage(submitted(), BUDGET - 1)
    assert.equal(res.state.phase, 'idle')
    assert.equal(res.notify, false)
  })

  it('挂起后重复触发只通知一次（持续超预算保持挂起且不再 notify）', () => {
    const first = usage(submitted(), 120000)
    assert.equal(first.notify, true)
    const second = usage(first.state, 130000)
    assert.equal(second.state.phase, 'suspended')
    assert.equal(second.notify, false)
    const third = usage(second.state, 140000)
    assert.equal(third.notify, false)
  })

  it('再武装条件一：当前量 < 85% 预算', () => {
    const suspended = usage(submitted(), 100000).state
    const still = usage(suspended, 85000)
    assert.equal(still.state.phase, 'suspended', '恰好 85% 不再武装')
    const rearmed = usage(suspended, 84999)
    assert.equal(rearmed.state.phase, 'idle')
    assert.equal(rearmed.rearmed, true)
  })

  it('再武装条件二：当前量 ≥ 挂起时量 + max(8192, 窗口 10%)', () => {
    const suspended = usage(submitted(), 100000).state // window 200000 → step 20000
    assert.equal(usage(suspended, 119999).state.phase, 'suspended')
    assert.equal(usage(suspended, 120000).state.phase, 'idle')
    // 小窗口时取 8192 下限（预算 20000、窗口 40000：条件一 17000、条件二 28192、条件三 36000）
    const small = usage(submitted(createCompactionBreaker(), { budgetTokens: 20000, windowTokens: 40000 }), 20000, { budgetTokens: 20000, windowTokens: 40000 }).state
    assert.equal(usage(small, 28191, { budgetTokens: 20000, windowTokens: 40000 }).state.phase, 'suspended')
    assert.equal(usage(small, 28192, { budgetTokens: 20000, windowTokens: 40000 }).state.phase, 'idle')
  })

  it('再武装条件三：当前量 ≥ 90% 窗口', () => {
    const s2 = usage(submitted(), 179000).state
    assert.equal(usage(s2, 179999).state.phase, 'suspended')
    assert.equal(usage(s2, 180000).state.phase, 'idle', '≥90% 窗口即再武装')
    const s3 = usage(submitted(), 100000).state
    // 构造仅条件三成立：挂起时量高、增长步未到、且不低于 85% 预算
    const high = { ...s3, suspendedTokens: 190000 }
    assert.equal(usage(high, 180000).state.phase, 'idle')
    assert.equal(usage(high, 179999).state.phase, 'suspended')
  })

  it('手动压缩不受挂起影响并复位到 idle，不触发通知', () => {
    const suspended = usage(submitted(), 120000).state
    const res = reduceCompactionBreaker(suspended, { type: 'manual-compaction', at: 3000 })
    assert.equal(res.state.phase, 'idle')
    assert.equal(res.notify, false)
    assert.equal(res.state.suspendedTokens, 0)
  })

  it('无实测 usage 时用插件估算兜底并在状态/通知中注明', () => {
    const res = usage(submitted(), 105000, { measured: false })
    assert.equal(res.state.phase, 'suspended')
    assert.equal(res.state.suspendedUsageSource, 'estimate')
    assert.equal(res.state.usageSource, 'estimate')
    assert.equal(res.notify, true)
    assert.match(res.message, /估算/u)
    assert.match(res.message, /无实测/u)
  })

  it('按 sessionId 持久化并跨会话隔离', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-breaker-'))
    try {
      const suspended = usage(submitted(), 120000).state
      saveBreakerState(dir, 'sess-A', suspended)
      saveBreakerState(dir, 'sess-B', createCompactionBreaker())
      assert.equal(loadBreakerState(dir, 'sess-A').phase, 'suspended')
      assert.equal(loadBreakerState(dir, 'sess-B').phase, 'idle')
      assert.equal(loadBreakerState(dir, 'sess-C').phase, 'idle')
      // 再次写入另一会话不覆盖 A
      saveBreakerState(dir, 'sess-B', submitted())
      assert.equal(loadBreakerState(dir, 'sess-A').phase, 'suspended')
      assert.equal(loadBreakerState(dir, 'sess-B').phase, 'verify')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('#5 breaker 状态目录缺失时不污染进程 cwd', () => {
  it('saveBreakerState(undefined/"") 为 no-op 不建目录文件，load 返回 idle 默认状态', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-breaker-cwd-'))
    const prev = process.cwd()
    try {
      process.chdir(dir)
      const state = usage(submitted(), 120000).state
      saveBreakerState(undefined, 'sess-A', state)
      saveBreakerState('', 'sess-A', state)
      saveBreakerState(null, 'sess-A', state)
      assert.deepEqual(await fs.readdir(dir), [], 'cwd 不应出现 undefined/ 或 compaction-breaker.json')
      assert.equal(loadBreakerState(undefined, 'sess-A').phase, 'idle')
      assert.equal(loadBreakerState('', 'sess-A').phase, 'idle')
      assert.equal(loadBreakerState(null, 'sess-A').phase, 'idle')
    } finally {
      process.chdir(prev)
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
