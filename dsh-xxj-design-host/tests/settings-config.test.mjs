import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSettings } from '../client/ui-core.js'
import { SettingsConfig, createConfigSettingsAdapter } from '../settings-config.js'
import { CREDENTIAL_KEY, createCredentialRecordAdapter } from '../credentials.js'

test('settings config supplies volatile defaults and enum validation', () => {
  const parsed = SettingsConfig({ mode: 'mixed', features: { samples: false } }).get()
  assert.equal(parsed.mode, 'mixed')
  assert.equal(parsed.features.samples, false)
  assert.equal(parsed.features.copy, true)
  assert.throws(() => SettingsConfig({ mode: 'invalid' }))
  const checked = SettingsConfig({ unknown: true }).get()
  assert.equal(checked.mode, 'local')
})

test('config settings adapter reads and writes through configEditor with revision checks', async () => {
  let stored = {}
  let revision = 0
  const config = {
    settings: { get: () => stored },
    settingsRevision: { get: () => revision },
    settingsInitialized: { get: () => revision > 0 },
  }
  const editor = {
    async edit(entry, update) {
      assert.equal(entry.id, 'host')
      const next = update({
        ...stored,
        settingsRevision: { get: () => revision },
    settingsInitialized: { get: () => revision > 0 },
        unrelated: 'keep',
      })
      stored = next.settings
      revision = next.settingsRevision
    },
  }
  const ctx = { fiber: { entry: { id: 'host' } }, get: () => editor }
  const adapter = createConfigSettingsAdapter(ctx, config)
  assert.equal((await adapter.read()).revision, 0)
  const saved = await adapter.write({ schemaVersion: 1, revision: 1, settings: { ...defaultSettings(), mode: 'mixed' } }, 0)
  assert.equal(saved.revision, 1)
  assert.equal(saved.settings.mode, 'mixed')
  await assert.rejects(adapter.write({ schemaVersion: 1, revision: 2, settings: saved.settings }, 0), (error) => error.status === 409)
})

test('config settings adapter imports a valid legacy file only before explicit config exists', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'xxj-settings-migration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'gui-settings.json')
  await writeFile(path, JSON.stringify({ schemaVersion: 1, revision: 4, settings: { ...defaultSettings(), mode: 'mixed' } }))
  let stored = {}
  let revision = 0
  const config = { settings: { get: () => stored }, settingsRevision: { get: () => revision } }
  const editor = { async edit(_entry, update) { const next = update({}); stored = next.settings; revision = next.settingsRevision } }
  const adapter = createConfigSettingsAdapter({ fiber: { entry: {} }, get: () => editor }, config, path)
  const migrated = await adapter.read()
  assert.equal(migrated.revision, 4)
  assert.equal(migrated.settings.mode, 'mixed')
  await adapter.write({ schemaVersion: 1, revision: 5, settings: { ...migrated.settings, mode: 'local' } }, 4)
  assert.equal((await adapter.read()).settings.mode, 'local')
})

test('explicit initialized settings are authoritative at revision zero', async () => {
  let stored = { mode: 'mixed' }
  let revision = 0
  let initialized = true
  const config = {
    settings: { get: () => stored },
    settingsRevision: { get: () => revision },
    settingsInitialized: { get: () => initialized },
  }
  const adapter = createConfigSettingsAdapter({ fiber: { entry: {} }, get: () => undefined }, config)
  const current = await adapter.read()
  assert.equal(current.revision, 0)
  assert.equal(current.settings.mode, 'mixed')
})

test('legacy settings and cloud credential migrate together before the first save', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'xxj-settings-credential-migration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'gui-settings.json')
  await writeFile(path, JSON.stringify({ schemaVersion: 1, revision: 2, settings: { ...defaultSettings(), cloudSecretRef: 'legacy-key' } }))
  const records = new Map()
  const credentials = {
    async readRecord(key) { return records.get(key) },
    async describeRecord(key) { return { configured: records.has(key), writable: true } },
    async modifyRecord(key, update) { records.set(key, update(records.get(key))) },
    async deleteRecord(key) { records.delete(key) },
  }
  const recordAdapter = createCredentialRecordAdapter(credentials)
  let stored = {}
  let revision = 0
  let initialized = false
  const config = {
    settings: { get: () => stored },
    settingsRevision: { get: () => revision },
    settingsInitialized: { get: () => initialized },
  }
  const editor = { async edit(_entry, update) { const next = update({}); stored = next.settings; revision = next.settingsRevision; initialized = next.settingsInitialized } }
  let migrations = 0
  const adapter = createConfigSettingsAdapter(
    { fiber: { entry: {} }, get: () => editor },
    config,
    path,
    async (legacyRef) => {
      migrations += 1
      assert.equal(legacyRef, 'legacy-key')
      await recordAdapter.set('migrated-secret')
    },
  )
  assert.equal((await adapter.read()).settings.cloudSecretRef, CREDENTIAL_KEY)
  assert.equal(await recordAdapter.read(), 'migrated-secret')
  assert.equal(migrations, 1)
  await recordAdapter.set('newer-user-secret')
  await adapter.read()
  assert.equal(await recordAdapter.read(), 'newer-user-secret')
  await adapter.write({ schemaVersion: 1, revision: 3, settings: (await adapter.read()).settings }, 2)
  assert.equal(initialized, true)
  assert.equal(migrations, 1)
})

test('credential migration never replaces an existing or concurrently updated record', async () => {
  let current = { kind: 'api-key', key: 'already-newer' }
  const credentials = {
    async readRecord() { return current },
    async describeRecord() { return { configured: true, writable: true } },
    async modifyRecord(_key, update) { current = await update(current) },
    async deleteRecord() { current = undefined },
  }
  const adapter = createCredentialRecordAdapter(credentials)
  await adapter.migrate('legacy-secret')
  assert.equal(await adapter.read(), 'already-newer')
  await Promise.all([adapter.migrate('legacy-a'), adapter.migrate('legacy-b')])
  assert.equal(await adapter.read(), 'already-newer')
})

test('credential record adapter uses the owner-scoped key and never returns secrets from describe', async () => {
  const records = new Map()
  let writes = 0
  const credentials = {
    async readRecord(key) { assert.equal(key, CREDENTIAL_KEY); return records.get(key) },
    async describeRecord(key) { assert.equal(key, CREDENTIAL_KEY); return { configured: records.has(key), writable: true } },
    async modifyRecord(key, update) { writes += 1; records.set(key, await update(records.get(key))) },
    async deleteRecord(key) { records.delete(key) },
  }
  const adapter = createCredentialRecordAdapter(credentials)
  assert.equal(adapter.available, true)
  assert.equal((await adapter.describe()).configured, false)
  await adapter.set('secret-value')
  assert.equal(await adapter.read(), 'secret-value')
  const description = await adapter.describe()
  assert.equal(description.configured, true)
  assert.equal(JSON.stringify(description).includes('secret-value'), false)
  assert.equal(writes, 1)
  await adapter.clear()
  assert.equal(await adapter.read(), undefined)
})
