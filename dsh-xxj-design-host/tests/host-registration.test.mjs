import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentHostTools, opaqueProvider } from '../host.js'
import { apply } from '../index.js'
import { createSkillContext } from './test-skill-context.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const names = [
  'intake_agent_images',
  'get_agent_task',
  'update_agent_task',
  'analyze_agent_products',
  'plan_agent_skus',
  'sample_agent_directions',
  'plan_agent_delivery',
  'generate_agent_assets',
  'package_agent_assets',
  'delete_agent_task',
]

function config() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-registration-'))
  const allowedSourceRoot = join(root, 'fixtures')
  mkdirSync(allowedSourceRoot, { recursive: true })
  return {
    root,
    value: {
      stateDirectory: join(root, 'state'),
      outputDirectory: join(root, 'output'),
      packageDirectory: join(root, 'packages'),
      storageKey: 'host-registration-storage-key-with-at-least-32-chars',
      allowedSourceRoots: [allowedSourceRoot],
      productUnderstandingMode: 'dsh-llm',
      guiEnabled: false,
    },
  }
}

test('public host surface exposes ten strict business tools', async () => {
  const { root, value } = config()
  let definitions
  try {
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, value)
    assert.deepEqual(definitions.map((definition) => definition.name), names)
    for (const definition of definitions) {
      assert.equal(definition.parameters.type, 'object', definition.name)
      assert.equal(definition.parameters.additionalProperties, false, definition.name)
      assert.equal(typeof definition.output.render, 'function', definition.name)
      assert.ok(definition.timeoutMs > 0, definition.name)
      assert.equal('expectedRevision' in definition.parameters.properties, false, definition.name)
      assert.equal('confirmationRevision' in definition.parameters.properties, false, definition.name)
    }
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    assert.equal('authorization' in byName.get('update_agent_task').parameters.properties.requirements.properties, false)
    assert.deepEqual(byName.get('update_agent_task').parameters.required, ['taskId'])
    assert.deepEqual(byName.get('plan_agent_skus').parameters.required, ['taskId', 'productId'])
    assert.deepEqual(byName.get('sample_agent_directions').parameters.required, ['taskId', 'productId'])
    assert.deepEqual(byName.get('delete_agent_task').parameters.required, ['taskId'])
    assert.equal(byName.get('analyze_agent_products').parameters.properties.candidate.additionalProperties, false)
    assert.deepEqual(byName.get('analyze_agent_products').parameters.properties.candidate.required, ['observations', 'facts', 'grouping', 'conflicts', 'questions'])
    assert.equal(byName.get('sample_agent_directions').timeoutMs, 1_800_000)
    assert.equal(byName.get('generate_agent_assets').timeoutMs, 3_600_000)
    await assert.rejects(definitions.service.execute('unknown_tool', {}, {}), /Unknown xxj-design tool/)
  } finally {
    await definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Cordis registration publishes the ten tools and disposes them once', async () => {
  const { root, value } = config()
  const registered = []
  const disposed = []
  let dispose
  try {
    const ctx = {
      ...createSkillContext(),
      tools: {
        register: (definition) => {
          registered.push(definition.name)
          return () => disposed.push(definition.name)
        },
      },
      userQuestions: { ask: async () => ({ answers: [] }) },
      get: () => undefined,
    }
    dispose = await apply(ctx, value)
    assert.deepEqual(registered, names)
    await dispose()
    assert.deepEqual(disposed, [...names].reverse())
    await dispose()
    assert.deepEqual(disposed, [...names].reverse())
  } finally {
    await dispose?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host configuration serialization removes credentials and keeps the local service contract', async () => {
  const { root, value } = config()
  let definitions
  try {
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, {
      ...value,
      comfyBaseUrl: 'http://user:password@127.0.0.1:8188/?token=secret#fragment',
    })
    const configValue = definitions.service.getConfig()
    assert.deepEqual(definitions.service.listTools().map((tool) => tool.name), names)
    assert.equal(JSON.stringify(configValue).includes('password'), false)
    assert.equal(JSON.stringify(configValue).includes('token=secret'), false)
    assert.equal(configValue.comfyBaseUrl, 'http://127.0.0.1:8188/')
  } finally {
    await definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host package retains the bundled skill and business input modules', () => {
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(packageJson.files.includes('agent-business-tools.js'))
  assert.ok(packageJson.files.includes('user-context.js'))
  assert.ok(packageJson.files.includes('skills/product-page-designer/SKILL.md'))
})

test('opaque providers preserve capabilities and remove alpha pixels', async () => {
  const { root, value } = config()
  try {
    mkdirSync(value.outputDirectory, { recursive: true })
    const outputPath = join(value.outputDirectory, 'alpha.png')
    writeFileSync(outputPath, await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } } }).png().toBuffer())
    const capabilities = { referenceImages: true, imageToImage: true, localOnly: true, maxBatch: 1 }
    const wrapped = opaqueProvider({
      id: 'comfyui',
      capabilities,
      healthcheck: async () => ({ ok: true }),
      generate: async () => ({ outputPaths: [outputPath] }),
    })
    assert.equal(wrapped instanceof Promise, false)
    assert.equal(wrapped.capabilities, capabilities)
    await wrapped.generate({}, {})
    const metadata = await sharp(readFileSync(outputPath)).metadata()
    assert.equal(metadata.hasAlpha, false)
    assert.equal(metadata.width, 2)
    assert.equal(metadata.height, 2)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
