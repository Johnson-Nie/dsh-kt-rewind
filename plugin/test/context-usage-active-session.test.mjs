import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { mountPlugin, appendUserMessage, settle } from './helpers/ctx-harness.mjs'

/**
 * DEF-06：设置页「用量/窗口」必须跟随当前正在交互的会话，而不是创建顺序最后的会话。
 * 复现场景：先开会话 A，再开（或回退分叉出）会话 B；用户回到 A 发消息时，A 才是在用的窗口。
 */
describe('DEF-06 用量回显跟随最近活跃会话而非最近创建会话', () => {
  async function setup(t) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-usage-active-'))
    t.after(() => fs.rm(dataDir, { recursive: true, force: true }))
    const bySession = new Map()
    const app = await mountPlugin({
      config: { dataDir },
      projections: false,
      services: {
        sessionProjections: { getProjections: session => bySession.get(session?.id) ?? { error: 'not ready' } },
        tokenMeter: { contextPressure: () => undefined },
      },
    })
    t.after(() => app.dispose())
    const older = app.session
    const newer = (await app.makeSession()).session
    bySession.set(older.id, { values: { contextPressure: { pressureTokens: 50000, contextWindow: 128000 } } })
    bySession.set(newer.id, { values: { contextPressure: { pressureTokens: 7000, contextWindow: 32000 } } })
    return { app, remote: app.root.get('ktRewind'), older, newer }
  }

  it('在较早创建的会话里刚发过消息时，contextUsageGet 返回该会话的用量与窗口', async (t) => {
    const { remote, older, newer } = await setup(t)
    appendUserMessage(newer, '在新会话里先说话')
    await settle()
    appendUserMessage(older, '回到旧会话继续')
    await settle()
    const out = await remote.tidyCall(JSON.stringify({ op: 'contextUsageGet' }))
    assert.equal(out.ok, true, out.error)
    const data = JSON.parse(out.json)
    assert.equal(data.pressureTokens, 50000, '应返回最近活跃的旧会话用量')
    assert.equal(data.contextWindow, 128000, '应返回最近活跃的旧会话窗口')
  })

  it('compactSettingsGet 的 usage 与 active 用量同源；在新会话说话后切到新会话', async (t) => {
    const { remote, older, newer } = await setup(t)
    appendUserMessage(older, '旧会话活跃')
    await settle()
    let data = JSON.parse((await remote.tidyCall(JSON.stringify({ op: 'compactSettingsGet' }))).json)
    assert.equal(data.usage.pressureTokens, 50000)
    assert.equal(data.usage.contextWindow, 128000)

    appendUserMessage(newer, '现在轮到新会话')
    await settle()
    data = JSON.parse((await remote.tidyCall(JSON.stringify({ op: 'compactSettingsGet' }))).json)
    assert.equal(data.usage.pressureTokens, 7000, '最近说话的是新会话，应切到新会话')
    assert.equal(data.usage.contextWindow, 32000)
  })

  it('没有任何会话事件时保持既有回退（不报错，仍返回一个活跃会话的用量）', async (t) => {
    const { remote } = await setup(t)
    const out = await remote.tidyCall(JSON.stringify({ op: 'contextUsageGet' }))
    assert.equal(out.ok, true, out.error)
    const data = JSON.parse(out.json)
    assert.ok(data.pressureTokens === 7000 || data.pressureTokens === 50000)
    assert.ok(data.contextWindow === 32000 || data.contextWindow === 128000)
  })
})
