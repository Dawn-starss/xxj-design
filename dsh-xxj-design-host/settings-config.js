import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { DEFAULT_SETTINGS, FEATURE_IDS, defaultSettings, validateSettings } from './client/ui-core.js'

export const SettingsConfig = z.object({
  mode: z.union([z.const('mixed'), z.const('local'), z.const('cloud')]).default(DEFAULT_SETTINGS.mode),
  selectedProvider: z.union([z.const('comfyui'), z.const('openai-compat')]).default(DEFAULT_SETTINGS.selectedProvider),
  comfyBaseUrl: z.string().default(DEFAULT_SETTINGS.comfyBaseUrl),
  workflowPath: z.string().default(DEFAULT_SETTINGS.workflowPath),
  workflowMode: z.union([z.const('fixed'), z.const('adaptive')]).default(DEFAULT_SETTINGS.workflowMode),
  cloudBaseUrl: z.string().default(DEFAULT_SETTINGS.cloudBaseUrl),
  cloudModel: z.string().default(DEFAULT_SETTINGS.cloudModel),
  cloudSecretRef: z.string().default(DEFAULT_SETTINGS.cloudSecretRef),
  cloudGrant: z.boolean().default(DEFAULT_SETTINGS.cloudGrant),
  fallbackPolicy: z.union([z.const('pause'), z.const('local')]).default(DEFAULT_SETTINGS.fallbackPolicy),
  features: z.object(Object.fromEntries(FEATURE_IDS.map((id) => [id, z.boolean().default(DEFAULT_SETTINGS.features[id])]))).default(defaultSettings().features),
}).volatile()

async function validateLegacyDirectory(path) {
  let current = resolve(path)
  while (true) {
    const stat = await lstat(current)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('Legacy GUI settings directory must contain only real directories')
    const canonical = await realpath(current)
    const same = process.platform === 'win32' ? canonical.toLowerCase() === current.toLowerCase() : canonical === current
    if (!same) throw new Error('Legacy GUI settings directory must not traverse a symbolic link or junction')
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function readLegacySettings(path) {
  return (async () => {
    let stat
    try { stat = await lstat(path) } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) throw new Error('Legacy GUI settings must be a regular single-link file')
    await validateLegacyDirectory(dirname(path))
    const canonical = await realpath(path)
    const rel = relative(await realpath(dirname(path)), canonical)
    if (rel !== resolve(path).split(/[\\/]/).at(-1)) throw new Error('Legacy GUI settings path is unsafe')
    const value = JSON.parse(await readFile(canonical, 'utf8'))
    if (value?.schemaVersion !== 1 || !Number.isSafeInteger(value.revision) || !value.settings) throw new Error('Legacy GUI settings are invalid')
    const checked = validateSettings(value.settings)
    if (!checked.valid) throw new Error('Legacy GUI settings are invalid')
    return { schemaVersion: 1, revision: value.revision, settings: checked.settings }
  })()
}

export const defaultStateDirectory = () => join(homedir(), '.dsh', 'data', 'dsh-xxj-design-host', 'state')

export function createConfigSettingsAdapter(ctx, config, legacySettingsPath, migrateLegacyCredential) {
  let legacyPromise
  const legacy = () => legacySettingsPath
    ? legacyPromise ??= readLegacySettings(legacySettingsPath)
    : Promise.resolve(undefined)
  let migrationPromise
  const read = async () => {
    const current = config.settings.get()
    const revision = config.settingsRevision.get()
    const initialized = config.settingsInitialized?.get?.() === true
    if (initialized || revision > 0) {
      const checked = validateSettings(current)
      if (!checked.valid) throw new Error('DSH plugin settings are invalid')
      return { schemaVersion: 1, revision, settings: checked.settings }
    }
    const imported = (await legacy()) ?? { schemaVersion: 1, revision: 0, settings: defaultSettings() }
    if (imported.settings.cloudSecretRef) {
      if (!migrationPromise && migrateLegacyCredential) migrationPromise = migrateLegacyCredential(imported.settings.cloudSecretRef)
      if (migrationPromise) await migrationPromise
    }
    return imported.settings.cloudSecretRef
      ? { ...imported, settings: { ...imported.settings, cloudSecretRef: 'dsh-xxj-design-host/cloud-api-key' } }
      : imported
  }

  return {
    read,
    async write(next, expectedRevision) {
      const editor = ctx.get?.('configEditor')
      const entry = ctx.fiber?.entry
      if (!editor || !entry) throw Object.assign(new Error('DSH configEditor is unavailable'), { status: 503, code: 'UNSUPPORTED' })
      const current = await read()
      if (current.revision !== expectedRevision) {
        throw Object.assign(new Error('GUI settings revision conflict'), { status: 409, code: 'CONFLICT' })
      }
      await editor.edit(entry, (candidate) => {
        const configuredRevision = candidate.settingsRevision?.get?.() ?? candidate.settingsRevision ?? 0
        const initialized = candidate.settingsInitialized?.get?.() ?? candidate.settingsInitialized ?? false
        const revision = !initialized && configuredRevision === 0 ? current.revision : configuredRevision
        if (revision !== expectedRevision) {
          throw Object.assign(new Error('GUI settings revision conflict'), { status: 409, code: 'CONFLICT' })
        }
        return {
          ...candidate,
          settings: { ...next.settings, features: { ...next.settings.features } },
          settingsRevision: revision + 1,
          settingsInitialized: true,
        }
      })
      return read()
    },
  }
}
