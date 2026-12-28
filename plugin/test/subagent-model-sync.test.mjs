// test/subagent-model-sync.test.mjs — Host 侧子 agent 模型白名单实时同步器（默认 off）。
// 契约：仅当用户显式开启 subagentModelSync 时，才用实时 llm.listProviders()/listModels()
// 算出精确 provider/model 路由并写回 Host 平面 subagent-model-selection-settings；
// 默认 off、未知值、读取异常与空目录均 fail-safe 不写回。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../index.mjs'

const NS = 'subagent-model-selection-settings'

function route(provider, model) {
  return { provider, model }
}

function sortedRoutes(routes) {
  return [...routes].sort((a, b) => (
    a.provider < b.provider ? -1 : a.provider > b.provider ? 1
      : a.model < b.model ? -1 : a.model > b.model ? 1 : 0
  ))
}

function assertRouteSet(actual, expected) {
  assert.deepEqual(sortedRoutes(actual), sortedRoutes(expected))
}

function createSettingsDouble({ allowedModels = [], revision = 0, conflicts = 0, onExternalEdit, externalEmit } = {}) {
  const state = {
    revision,
    allowedModels: allowedModels.map(item => ({ ...item })),
    mutations: [],
    conflictsLeft: conflicts,
    conflictErrors: 0,
  }
  const listeners = new Map()
  const emit = (event, ...args) => {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }
  const service = {
    state,
    emit,
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return () => listeners.get(event)?.delete(listener)
    },
    describe() {
      return [{
        ns: NS,
        revision: state.revision,
        applies: 'live',
        value: { enabled: true, allowedModels: state.allowedModels.map(item => ({ ...item })) },
      }]
    },
    async mutate(ns, ops, expectedRevision) {
      state.mutations.push({ ns, ops: structuredClone(ops), expectedRevision })
      assert.equal(ns, NS)
      if (state.conflictsLeft > 0 && expectedRevision === state.revision) {
        state.conflictsLeft -= 1
        state.conflictErrors += 1
        onExternalEdit?.()
        state.revision += 1
        const conflict = new Error(`settings namespace "${ns}" changed since it was read (expected revision ${expectedRevision}, now ${state.revision})`)
        conflict.name = 'SettingsConflictError'
        conflict.code = 'SETTINGS_CONFLICT'
        conflict.expected = expectedRevision
        conflict.actual = state.revision
        throw conflict
      }
      if (expectedRevision !== undefined && expectedRevision !== state.revision) {
        const conflict = new Error(`settings namespace "${ns}" changed since it was read (expected revision ${expectedRevision}, now ${state.revision})`)
        conflict.name = 'SettingsConflictError'
        conflict.code = 'SETTINGS_CONFLICT'
        conflict.expected = expectedRevision
        conflict.actual = state.revision
        throw conflict
      }
      for (const op of ops) {
        if (op.op === 'set' && op.path.join('.') === 'allowedModels') {
          assert.ok(Array.isArray(op.value), 'allowedModels must be an array')
          for (const row of op.value) {
            assert.equal(typeof row.provider, 'string')
            assert.equal(typeof row.model, 'string')
            assert.ok(row.provider.length > 0 && row.model.length > 0)
          }
          state.allowedModels = op.value.map(item => ({ ...item }))
        }
      }
      state.revision += 1
      // 宿主 SettingsForms.write 末尾调用 describe()，emit settings/document-updated(ns, revision)。
      emit('settings/document-updated', ns, state.revision)
      externalEmit?.('settings/document-updated', ns, state.revision)
    },
  }
  return service
}

function createLlmDouble({ providers, modelsByProvider, failProvider } = {}) {
  const state = {
    providers: providers.map(item => ({ ...item })),
    modelsByProvider: new Map(
      Object.entries(modelsByProvider ?? {}).map(([id, models]) => [id, [...models]]),
    ),
    failProvider,
    listModelsCalls: 0,
  }
  return {
    state,
    listProviders() {
      return state.providers.map(item => ({ ...item }))
    },
    async listModels(providerId) {
      state.listModelsCalls += 1
      if (state.failProvider === providerId) throw new Error(`catalog unavailable for ${providerId}`)
      return (state.modelsByProvider.get(providerId) ?? []).map(id => ({
        provider: providerId,
        id,
        name: id,
      }))
    },
  }
}

function createFakeCtx({ settings, llm }) {
  const listeners = new Map()
  const warnings = []
  const cleanups = []
  const services = { settings, llm }
  return {
    warnings,
    cleanups,
    get(name) {
      return services[name]
    },
    logger() {
      return { warn: (...args) => warnings.push(args.join(' ')), error: (...args) => warnings.push(args.join(' ')) }
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      const dispose = () => listeners.get(event)?.delete(listener)
      cleanups.push(dispose)
      return dispose
    },
    emit(event, ...args) {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    effect(fn) {
      cleanups.push(fn())
    },
    dispose() {
      for (const dispose of cleanups.reverse()) {
        try { dispose() } catch { /* noop */ }
      }
    },
  }
}

function volatileModeConfig(initialMode) {
  const state = { subagentModelSync: initialMode }
  const volatileRef = {
    get: () => state.subagentModelSync,
    [Symbol.for('cosmokit.volatile.write')]: (value) => { state.subagentModelSync = value },
  }
  return {
    config: { enabled: true, confirmVia: 'auto', subagentModelSync: volatileRef },
    setMode: (value) => { state.subagentModelSync = value },
  }
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail(`waitFor timed out after ${timeoutMs}ms`)
}

async function loadModule() {
  return import('../lib/subagent-model-sync.mjs')
}

describe('Host apply 挂载契约（默认 off + 设置页热开关）', () => {
  it('默认 off 不写回；切换 mirror 后跟随实时目录；切回 off 不再写回', async () => {
    const { config, setMode } = volatileModeConfig(undefined)
    const settings = createSettingsDouble({
      allowedModels: [route('magpie', 'retired/model')],
      externalEmit: (event, ...args) => root.emit(event, ...args),
    })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3'] },
    })
    const root = new Context()
    root.provide('settings', settings)
    root.provide('llm', llm)
    root.provide('sessions', { get() { return undefined } })
    root.provide('commands', { register() {}, list() { return [] }, find() { return undefined } })
    const fiber = await root.plugin({
      ...plugin,
      apply: (ctx) => plugin.apply(ctx, config),
    })

    try {
      root.emit('settings/document-updated', 'llm-pi-ai', 7)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(settings.state.mutations.length, 0)
      assertRouteSet(settings.state.allowedModels, [route('magpie', 'retired/model')])

      // 用户在设置页把 subagentModelSync 切到 mirror，下一次同步立即生效。
      setMode('mirror')
      root.emit('settings/document-updated', 'kt-rewind', 1)
      await waitFor(() => settings.state.allowedModels.some(item => item.model === 'kimi/k3'))
      assertRouteSet(settings.state.allowedModels, [route('magpie', 'kimi/k3')])

      // catalog 新增模型（llm-pi-ai 只改 models[]，无 llm/adapters-updated）。
      llm.state.modelsByProvider.set('magpie', ['kimi/k3', 'kimi/k3.1-pro'])
      root.emit('settings/document-updated', 'llm-pi-ai', 8)
      await waitFor(() => settings.state.allowedModels.some(item => item.model === 'kimi/k3.1-pro'))
      assertRouteSet(settings.state.allowedModels, [
        route('magpie', 'kimi/k3'), route('magpie', 'kimi/k3.1-pro'),
      ])

      // 切回 off：后续目录变化不再写回。
      const before = settings.state.mutations.length
      setMode('off')
      llm.state.modelsByProvider.set('magpie', ['kimi/k3'])
      root.emit('settings/document-updated', 'llm-pi-ai', 9)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(settings.state.mutations.length, before)
      assertRouteSet(settings.state.allowedModels, [
        route('magpie', 'kimi/k3'), route('magpie', 'kimi/k3.1-pro'),
      ])
    } finally {
      await fiber.dispose()
    }
  })

  it('mirror 开启后，settings/document-updated 与 loader/volatile-update 触发新增/下线同步', async () => {
    const { config } = volatileModeConfig('mirror')
    const settings = createSettingsDouble({
      allowedModels: [route('magpie', 'retired/model')],
      externalEmit: (event, ...args) => root.emit(event, ...args),
    })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3'] },
    })
    const root = new Context()
    root.provide('settings', settings)
    root.provide('llm', llm)
    root.provide('sessions', { get() { return undefined } })
    root.provide('commands', { register() {}, list() { return [] }, find() { return undefined } })
    const fiber = await root.plugin({
      ...plugin,
      apply: (ctx) => plugin.apply(ctx, config),
    })

    try {
      await waitFor(() => settings.state.allowedModels.some(item => item.model === 'kimi/k3'))
      llm.state.modelsByProvider.set('magpie', ['kimi/k3', 'kimi/k3.1-pro'])
      root.emit('settings/document-updated', 'llm-pi-ai', 7)
      await waitFor(() => settings.state.allowedModels.some(item => item.model === 'kimi/k3.1-pro'))
      assertRouteSet(settings.state.allowedModels, [
        route('magpie', 'kimi/k3'), route('magpie', 'kimi/k3.1-pro'),
      ])

      llm.state.modelsByProvider.set('magpie', ['kimi/k3.1-pro'])
      root.emit('loader/volatile-update', ['providers'])
      await waitFor(() => settings.state.allowedModels.length === 1)
      assertRouteSet(settings.state.allowedModels, [route('magpie', 'kimi/k3.1-pro')])
    } finally {
      await fiber.dispose()
    }
  })
})

describe('createSubagentModelSync 契约', () => {
  it('normalizeSyncMode 严格 fail-safe：未识别值一律 off', async () => {
    const { normalizeSyncMode, DEFAULT_SYNC_MODE } = await loadModule()
    assert.equal(DEFAULT_SYNC_MODE, 'off')
    for (const value of [undefined, null, '', false, 'off', 'OFF', 'disabled', 'disable', 'no', 'none', 'false', '0', 'mirorr', 'mirrorr', 42, {}, []]) {
      assert.equal(normalizeSyncMode(value), 'off', String(value))
    }
    for (const value of [true, 'mirror', 'MIRROR', 'full', 'all', 'on', 'true']) {
      assert.equal(normalizeSyncMode(value), 'mirror', String(value))
    }
    for (const value of ['prune-only', 'PRUNE-ONLY', 'prune_only', 'prune']) {
      assert.equal(normalizeSyncMode(value), 'prune-only', String(value))
    }
  })

  it('默认 off、显式 off、未知值与 getMode 抛错均不写回 allowedModels', async () => {
    const { createSubagentModelSync } = await loadModule()
    const cases = [
      ['默认 undefined', undefined],
      ['显式 off', 'off'],
      ['未知值 disable', 'disable'],
      ['未知值 mirorr', 'mirorr'],
      ['数字', 123],
    ]
    for (const [label, mode] of cases) {
      const settings = createSettingsDouble({ allowedModels: [route('magpie', 'kimi/k3')] })
      const llm = createLlmDouble({
        providers: [{ id: 'magpie', name: 'Magpie' }],
        modelsByProvider: { magpie: ['kimi/k3', 'kimi/k3.1-pro'] },
      })
      const ctx = createFakeCtx({ settings, llm })
      const sync = createSubagentModelSync({ ctx, getMode: () => mode })
      try {
        assert.equal((await sync.sync()).mode, 'off', label)
        assert.equal(settings.state.mutations.length, 0, label)
        ctx.emit('settings/document-updated', 'llm-pi-ai', 1)
        ctx.emit('llm/models-updated', 'magpie')
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.equal(settings.state.mutations.length, 0, label)
        assertRouteSet(settings.state.allowedModels, [route('magpie', 'kimi/k3')], label)
      } finally {
        sync.dispose()
        ctx.dispose()
      }
    }

    const settings = createSettingsDouble({ allowedModels: [route('magpie', 'kimi/k3')] })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3', 'kimi/k3.1-pro'] },
    })
    const ctx = createFakeCtx({ settings, llm })
    const warnings = []
    const sync = createSubagentModelSync({
      ctx,
      getMode: () => { throw new Error('broken volatile ref') },
      warn: line => warnings.push(line),
    })
    try {
      const result = await sync.sync()
      assert.equal(result.mode, 'off')
      assert.equal(settings.state.mutations.length, 0)
      assert.ok(warnings.some(line => line.includes('failed to read sync mode')))
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('mirror 模式：全量镜像实时 providers × models 路由', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({ allowedModels: [route('magpie', 'old/model')] })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }, { id: 'deepseek', name: 'DeepSeek' }],
      modelsByProvider: {
        magpie: ['kimi/k3', 'glm-5.3-flash'],
        deepseek: ['deepseek-chat'],
      },
    })
    const ctx = createFakeCtx({ settings, llm })
    const sync = createSubagentModelSync({ ctx, getMode: () => 'mirror' })
    try {
      const result = await sync.sync()
      assert.equal(result.changed, true)
      assert.equal(settings.state.mutations.length, 1)
      assert.equal(settings.state.mutations[0].expectedRevision, 0)
      assertRouteSet(settings.state.allowedModels, [
        route('magpie', 'kimi/k3'),
        route('magpie', 'glm-5.3-flash'),
        route('deepseek', 'deepseek-chat'),
      ])
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('desired 与 current 相等时不写回，打断 settings/document-updated 自触发循环', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({
      allowedModels: [route('magpie', 'kimi/k3'), route('deepseek', 'deepseek-chat')],
    })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }, { id: 'deepseek', name: 'DeepSeek' }],
      modelsByProvider: { magpie: ['kimi/k3'], deepseek: ['deepseek-chat'] },
    })
    const ctx = createFakeCtx({ settings, llm })
    const sync = createSubagentModelSync({ ctx, getMode: () => 'mirror' })
    try {
      const result = await sync.sync()
      assert.equal(result.changed, false)
      assert.equal(settings.state.mutations.length, 0)
      ctx.emit('settings/document-updated', NS, 0)
      ctx.emit('settings/document-updated', 'llm-pi-ai', 1)
      await new Promise(resolve => setTimeout(resolve, 30))
      assert.equal(settings.state.mutations.length, 0)
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('revision 冲突时重读最新 revision 并重试', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({ allowedModels: [], conflicts: 1 })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3'] },
    })
    const ctx = createFakeCtx({ settings, llm })
    const sync = createSubagentModelSync({ ctx, getMode: () => 'mirror' })
    try {
      const result = await sync.sync()
      assert.equal(result.changed, true)
      assert.equal(settings.state.conflictErrors, 1)
      assert.equal(settings.state.mutations.length, 2)
      assert.deepEqual(settings.state.mutations.map(item => item.expectedRevision), [0, 1])
      assertRouteSet(settings.state.allowedModels, [route('magpie', 'kimi/k3')])
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('持续 revision 冲突时不向事件发射器抛异常，后续事件可恢复', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({ allowedModels: [], conflicts: 99 })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3'] },
    })
    const ctx = createFakeCtx({ settings, llm })
    const warnings = []
    const sync = createSubagentModelSync({ ctx, getMode: () => 'mirror', warn: line => warnings.push(line) })
    try {
      const result = await sync.sync()
      assert.equal(result.ok, false)
      assert.ok(warnings.some(line => line.includes('conflict')))
      settings.state.conflictsLeft = 0
      ctx.emit('llm/adapters-updated')
      await waitFor(() => settings.state.allowedModels.length === 1)
      assertRouteSet(settings.state.allowedModels, [route('magpie', 'kimi/k3')])
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('四类事件均触发实时目录同步：settings/document-updated、loader/volatile-update、llm/adapters-updated、llm/models-updated', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({ allowedModels: [route('magpie', 'kimi/k3')] })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3'] },
    })
    const ctx = createFakeCtx({ settings, llm })
    const sync = createSubagentModelSync({ ctx, getMode: () => 'mirror' })
    try {
      const triggers = [
        ['settings/document-updated', ['llm-pi-ai', 1], 'm1'],
        ['loader/volatile-update', [['providers']], 'm2'],
        ['llm/adapters-updated', [], 'm3'],
        ['llm/models-updated', ['magpie'], 'm4'],
      ]
      for (const [event, args, model] of triggers) {
        const before = llm.state.listModelsCalls
        llm.state.modelsByProvider.set('magpie', ['kimi/k3', ...llm.state.modelsByProvider.get('magpie').slice(1), model])
        ctx.emit(event, ...args)
        await waitFor(() => settings.state.allowedModels.some(item => item.model === model))
        assert.ok(llm.state.listModelsCalls > before, `${event} 应重新读取实时目录`)
      }
      assertRouteSet(settings.state.allowedModels, [
        route('magpie', 'kimi/k3'),
        route('magpie', 'm1'),
        route('magpie', 'm2'),
        route('magpie', 'm3'),
        route('magpie', 'm4'),
      ])
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('prune-only 只清理已下线路由，不新增目录里的新模型', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({
      allowedModels: [route('magpie', 'offline/model'), route('magpie', 'kimi/k3')],
    })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3', 'kimi/k3.1-pro'] },
    })
    const ctx = createFakeCtx({ settings, llm })
    const sync = createSubagentModelSync({ ctx, getMode: () => 'prune-only' })
    try {
      const result = await sync.sync()
      assert.equal(result.changed, true)
      assert.deepEqual(settings.state.allowedModels, [route('magpie', 'kimi/k3')])
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('空目录保护：整体为空或任一 provider 返回 [] 时不调用 mutate', async () => {
    const { createSubagentModelSync } = await loadModule()
    const catalogs = [
      ['无 provider', [], {}],
      ['某 provider 空 models', [{ id: 'magpie', name: 'Magpie' }, { id: 'deepseek', name: 'DeepSeek' }], { magpie: ['kimi/k3'], deepseek: [] }],
      ['唯一 provider 空 models', [{ id: 'magpie', name: 'Magpie' }], { magpie: [] }],
    ]
    for (const mode of ['mirror', 'prune-only']) {
      for (const [label, providers, modelsByProvider] of catalogs) {
        const settings = createSettingsDouble({ allowedModels: [route('magpie', 'kimi/k3')] })
        const llm = createLlmDouble({ providers, modelsByProvider })
        const ctx = createFakeCtx({ settings, llm })
        const warnings = []
        const sync = createSubagentModelSync({ ctx, getMode: () => mode, warn: line => warnings.push(line) })
        try {
          ctx.emit('settings/document-updated', 'llm-pi-ai', 1)
          await new Promise(resolve => setTimeout(resolve, 20))
          assert.equal(settings.state.mutations.length, 0, `${label} / ${mode}`)
          assertRouteSet(settings.state.allowedModels, [route('magpie', 'kimi/k3')], `${label} / ${mode}`)
          assert.ok(warnings.some(line => line.includes('failed to read live LLM catalog')), `${label} / ${mode}`)
        } finally {
          sync.dispose()
          ctx.dispose()
        }
      }
    }
  })

  it('目录读取抛错时不写回，避免误清空既有授权', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({ allowedModels: [route('magpie', 'kimi/k3')] })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }, { id: 'flaky', name: 'Flaky' }],
      modelsByProvider: { magpie: ['kimi/k3'] },
      failProvider: 'flaky',
    })
    const ctx = createFakeCtx({ settings, llm })
    const sync = createSubagentModelSync({ ctx, getMode: () => 'mirror' })
    try {
      const result = await sync.sync()
      assert.equal(result.ok, false)
      assert.equal(settings.state.mutations.length, 0)
      assertRouteSet(settings.state.allowedModels, [route('magpie', 'kimi/k3')])
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('运行中切换模式后下一次同步生效', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({ allowedModels: [route('magpie', 'kimi/k3')] })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3'] },
    })
    const ctx = createFakeCtx({ settings, llm })
    let mode = 'off'
    const sync = createSubagentModelSync({ ctx, getMode: () => mode })
    try {
      llm.state.modelsByProvider.set('magpie', ['kimi/k3', 'kimi/k3.1-pro'])
      ctx.emit('settings/document-updated', 'llm-pi-ai', 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(settings.state.mutations.length, 0)

      mode = 'mirror'
      ctx.emit('settings/document-updated', 'kt-rewind', 2)
      await waitFor(() => settings.state.allowedModels.some(item => item.model === 'kimi/k3.1-pro'))
      assert.equal(settings.state.mutations.length, 1)

      mode = 'off'
      llm.state.modelsByProvider.set('magpie', ['kimi/k3'])
      ctx.emit('settings/document-updated', 'llm-pi-ai', 3)
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(settings.state.mutations.length, 1)
    } finally {
      sync.dispose()
      ctx.dispose()
    }
  })

  it('dispose 后不再响应事件', async () => {
    const { createSubagentModelSync } = await loadModule()
    const settings = createSettingsDouble({ allowedModels: [route('magpie', 'kimi/k3')] })
    const llm = createLlmDouble({
      providers: [{ id: 'magpie', name: 'Magpie' }],
      modelsByProvider: { magpie: ['kimi/k3'] },
    })
    const ctx = createFakeCtx({ settings, llm })
    const sync = createSubagentModelSync({ ctx, getMode: () => 'mirror' })
    sync.dispose()
    llm.state.modelsByProvider.set('magpie', ['kimi/k3.1-pro'])
    ctx.emit('settings/document-updated', 'llm-pi-ai', 1)
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(settings.state.mutations.length, 0)
    ctx.dispose()
  })
})
