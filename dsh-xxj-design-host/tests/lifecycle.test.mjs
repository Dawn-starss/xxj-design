import assert from 'node:assert/strict'
import test from 'node:test'
import { invokeDisposer, invokeRegistration, isCordisEffectDisposer, resolveDisposer } from '../lifecycle.js'
import { registerProductPageSkill } from '../product-page-skill.js'
import { existsSync } from 'node:fs'

const cordisEntry = new URL('../.e2e/native-regression/cordis-lib-reference.js', import.meta.url)
const hasRealCordis = existsSync(cordisEntry)

function cordisDisposer(events, name, options = {}) {
  let active = true
  const dispose = () => {
    if (!active) return
    active = false
    events.push(name)
    if (options.error) throw options.error
  }
  Object.defineProperty(dispose, 'then', {
    value: async (onFulfilled, onRejected) => {
      events.push('then:' + name)
      dispose()
      return Promise.resolve(undefined).then(onFulfilled, onRejected)
    },
  })
  return dispose
}

test('Cordis callable thenable registration is preserved and never awaited', async () => {
  const events = []
  const dispose = cordisDisposer(events, 'tool')
  assert.equal(isCordisEffectDisposer(dispose), true)
  assert.equal(resolveDisposer(dispose), dispose)
  assert.deepEqual(events, [])
  await invokeDisposer(dispose)
  assert.deepEqual(events, ['tool'])
})

test('asynchronous registration results are rejected instead of assimilated', async () => {
  const events = []
  const dispose = cordisDisposer(events, 'wrapped')
  assert.throws(() => resolveDisposer(Promise.resolve(dispose)), /synchronously/)
  assert.deepEqual(events, [])
})

test('ordinary asynchronous disposers are still awaited', async () => {
  const events = []
  await invokeDisposer(async () => {
    await Promise.resolve()
    events.push('async-disposed')
  })
  assert.deepEqual(events, ['async-disposed'])
})

test('skill registration keeps every Cordis effect active until explicit teardown', async () => {
  const events = []
  const provider = cordisDisposer(events, 'provider')
  const prompt = cordisDisposer(events, 'prompt')
  const tool = cordisDisposer(events, 'tool')
  const ctx = {
    skills: { registerProvider: () => provider },
    systemPrompt: { section: () => prompt },
    tools: { register: () => tool },
  }
  const dispose = await registerProductPageSkill(ctx)
  assert.deepEqual(events, [])
  await dispose()
  assert.deepEqual(events, ['tool', 'prompt', 'provider'])
  await dispose()
  assert.deepEqual(events, ['tool', 'prompt', 'provider'])
})

test('real Cordis 4.1.0 effect disposers remain registered until owner teardown', { skip: !hasRealCordis }, async () => {
  const { Context } = await import(cordisEntry.href)
  const events = []
  const ctx = new Context()
  let disposeTool
  const plugin = ctx.plugin((scope) => {
    disposeTool = scope.effect(() => {
      events.push('registered')
      return () => events.push('disposed')
    }, 'test-effect')
  })
  await plugin
  assert.deepEqual(events, ['registered'])
  assert.equal(typeof disposeTool.then, 'function')
  await plugin.dispose()
  assert.deepEqual(events, ['registered', 'disposed'])
})

test('skill registration failure rolls back Cordis effects without thenable deadlock', async () => {
  const events = []
  const ctx = {
    skills: { registerProvider: () => cordisDisposer(events, 'provider') },
    systemPrompt: { section: () => cordisDisposer(events, 'prompt') },
    tools: { register: () => { throw new Error('injected-registration-failure') } },
  }
  await assert.rejects(() => registerProductPageSkill(ctx), /injected-registration-failure/)
  assert.deepEqual(events, ['prompt', 'provider'])
})
