import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { registerHostTools } from './host.js'
import { registerAgentGui } from './client/gui-server.js'
import { createConfigSettingsAdapter, defaultStateDirectory, SettingsConfig } from './settings-config.js'
import { createCredentialRecordAdapter } from './credentials.js'
import { registerProductPageSkill } from './product-page-skill.js'
import { invokeRegistration } from './lifecycle.js'

const guiHtml = await readFile(new URL('./client/gui.html', import.meta.url), 'utf8')
const resolveSettingsPath = (config) => resolve(config.stateDirectory || defaultStateDirectory(), 'gui-settings.json')

export const Config = z.object({
  stateDirectory: z.string().default(''),
  outputDirectory: z.string().default(''),
  packageDirectory: z.string().default(''),
  learningDatabasePath: z.string().default(''),
  workflowPath: z.string().default(''),
  sceneWorkflowPath: z.string().default(''),
  imageRuntimeDirectory: z.string().default(''),
  comfyBaseUrl: z.string().default('http://127.0.0.1:8188'),
  categoryId: z.string().default('general/accessory'),
  cloudCostPerImageCny: z.number().min(0).default(0),
  cloudDownloadHosts: z.array(z.string()).default([]),
  cloudMaxDownloadBytes: z.natural().min(1).default(25 * 1024 * 1024),
  allowedSourceRoots: z.array(z.string()).default([]),
  guiEnabled: z.boolean().default(true),
  productUnderstandingMode: z.union([z.const('native-session'), z.const('dsh-llm')]).default('native-session'),
  settings: SettingsConfig,
  settingsRevision: z.natural().min(0).default(0).volatile(),
  settingsInitialized: z.boolean().default(false).volatile(),
})

export const inject = ['tools', 'userQuestions', 'connection', 'credentials', 'llm', 'attachments', 'skills', 'workingDirectory', 'systemPrompt']

export async function apply(ctx, config = {}, dependencies = {}) {
  const skillServices = {
    skills: dependencies.skills || ctx.skills || ctx.get?.('skills'),
    workingDirectory: dependencies.workingDirectory || ctx.workingDirectory || ctx.get?.('workingDirectory'),
    systemPrompt: dependencies.systemPrompt || ctx.systemPrompt || ctx.get?.('systemPrompt'),
  }
  if (typeof skillServices.skills?.registerProvider !== 'function' || typeof skillServices.workingDirectory?.ensure !== 'function' || typeof skillServices.systemPrompt?.section !== 'function') {
    throw new Error('Product page skill requires skills, workingDirectory and systemPrompt services')
  }
  let gui
  let disposeService
  let disposeProductPageSkill
  const registerGui = dependencies.registerAgentGui || registerAgentGui
  const configEditor = dependencies.configEditor || ctx.get?.('configEditor')
  const disposeTools = await registerHostTools(ctx, { ...config, internalStorageKey: dependencies.storageKey, getGuiService: config.guiEnabled === false ? undefined : () => {
    if (!gui) throw new Error('GUI service is not ready')
    return gui.service
  } })
  try {
    const credentials = dependencies.credentials || ctx.get?.('credentials')
    const credentialRecord = createCredentialRecordAdapter(credentials)
    const settingsStore = configEditor && ctx.fiber?.entry && typeof config?.settings?.get === 'function'
      ? createConfigSettingsAdapter(
        { ...ctx, get: (name) => name === 'configEditor' ? configEditor : ctx.get?.(name) },
        config,
        resolveSettingsPath(disposeTools.resolvedConfig),
        credentialRecord.available && typeof credentials.resolve === 'function' ? async (legacyRef) => {
          const legacySecret = await credentials.resolve(legacyRef)
          if (typeof legacySecret?.value !== 'string' || !legacySecret.value) throw new Error('Legacy cloud credential is unavailable; configure it again before saving settings')
          await credentialRecord.migrate(legacySecret.value)
        } : undefined,
      )
      : undefined
    if (typeof ctx.provide === 'function') {
      const provided = ctx.provide('xxjDesign', disposeTools.service)
      disposeService = typeof provided === 'function' ? provided : undefined
    }
    gui = config.guiEnabled === false ? null : await registerGui(ctx, { ...config, ...disposeTools.resolvedConfig }, { html: guiHtml, taskStore: disposeTools.taskStore, hostService: disposeTools.service, settingsStore, credentialRecord: settingsStore ? credentialRecord : undefined })
    if (gui && gui.taskStore !== disposeTools.taskStore) throw new Error('GUI task store must be the host task store instance')
    disposeProductPageSkill = await (dependencies.registerProductPageSkill || registerProductPageSkill)(ctx, skillServices)
  } catch (error) {
    const cleanupErrors = []
    try { await disposeProductPageSkill?.() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    try { await gui?.dispose() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    try {
      if (typeof disposeService === 'function') await invokeRegistration(disposeService)
    } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    try { await disposeTools() } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'GUI registration failed and cleanup failed')
    throw error
  }
  let disposed = false
  let disposal
  return () => {
    if (disposed) return Promise.resolve()
    if (disposal) return disposal
    disposal = (async () => {
      const errors = []
      try { await disposeProductPageSkill?.() } catch (error) { errors.push(error) }
      try { await gui?.dispose() } catch (error) { errors.push(error) }
      try {
        if (typeof disposeService === 'function') await invokeRegistration(disposeService)
      } catch (error) { errors.push(error) }
      try { await disposeTools() } catch (error) { errors.push(error) }
      if (errors.length > 0) throw new AggregateError(errors, 'Agent host disposal failed')
      disposed = true
    })().catch((error) => {
      disposal = undefined
      throw error
    })
    return disposal
  }
}
