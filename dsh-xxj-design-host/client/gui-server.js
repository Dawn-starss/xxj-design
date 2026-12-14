import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createAgentGuiService, createAgentTaskReader } from '../gui-service.js'
import { GUI_TASK_UPLOAD_MAX_BODY_BYTES } from '../gui-task-upload.js'
import { invokeRegistration, resolveDisposer } from '../lifecycle.js'

const PREFIX = '/api/__dsh_xxj_design'
const SECRET_REF = 'dsh-xxj-design/cloud-api-key'
const GET_METHODS = new Set(['capabilities.get', 'settings.get', 'workflows.list', 'tasks.list'])
const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  'x-frame-options': 'SAMEORIGIN',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
}
const ASSETS = {
  '/tokens.css': ['tokens.css', 'text/css; charset=utf-8'],
  '/components.css': ['components.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/ui-core.js': ['ui-core.js', 'text/javascript; charset=utf-8'],
  '/detail-view.js': ['detail-view.js', 'text/javascript; charset=utf-8'],
  '/create-view.js': ['create-view.js', 'text/javascript; charset=utf-8'],
  '/assets/tokens.css': ['tokens.css', 'text/css; charset=utf-8'],
  '/assets/components.css': ['components.css', 'text/css; charset=utf-8'],
  '/assets/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/assets/detail-view.js': ['detail-view.js', 'text/javascript; charset=utf-8'],
  '/assets/create-view.js': ['create-view.js', 'text/javascript; charset=utf-8'],
}

function sameOrigin(request) {
  if (request.headers.get('sec-fetch-site') === 'cross-site') return false
  const origin = request.headers.get('origin')
  if (!origin) return true
  try {
    const expected = new URL(request.url)
    const actual = new URL(origin)
    return expected.hostname === actual.hostname && expected.port === actual.port && expected.protocol === actual.protocol
  } catch { return false }
}

function response(body, status = 200, headers = {}) {
  const merged = new Headers(SECURITY_HEADERS)
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) merged.set(name, String(value))
  }
  return new Response(body, { status, headers: merged })
}

function jsonResponse(value, status = 200, headers = {}) {
  return response(JSON.stringify(value), status, { 'content-type': 'application/json; charset=utf-8', ...headers })
}

async function body(request) {
  let size = 0
  const chunks = []
  if (request.body) {
    for await (const chunk of request.body) {
      const buffer = Buffer.from(chunk)
      size += buffer.length
      if (size > GUI_TASK_UPLOAD_MAX_BODY_BYTES) throw Object.assign(new Error('Request body exceeds limit'), { status: 413 })
      chunks.push(buffer)
    }
  }
  const text = Buffer.concat(chunks).toString('utf8')
  try { return text ? JSON.parse(text) : {} } catch { throw Object.assign(new Error('Invalid JSON request'), { status: 400 }) }
}

export async function registerAgentGui(ctx, config = {}, dependencies = {}) {
  const connection = dependencies.connection || ctx.get('connection')
  if (!connection?.fetch || typeof connection.fetch.register !== 'function') throw new Error('DSH connection.fetch is unavailable')
  const credentials = dependencies.credentials || ctx.get('credentials')
  const readSecret = typeof credentials?.resolve === 'function' ? async (ref) => {
    if (ref !== SECRET_REF) return undefined
    const value = await credentials.resolve(ref)
    return value?.value
  } : undefined
  const hostService = dependencies.hostService
  const service = dependencies.service || createAgentGuiService({
    settingsPath: resolve(config.stateDirectory || '.', 'gui-settings.json'),
    workflowPath: config.workflowPath,
    cloudCostPerImageCny: config.cloudCostPerImageCny,
    cloudDownloadHosts: config.cloudDownloadHosts,
    cloudMaxDownloadBytes: config.cloudMaxDownloadBytes,
    fetchImpl: dependencies.fetchImpl,
    readSecret,
    setSecret: typeof credentials?.set === 'function' ? async (ref, value) => { await credentials.set(ref, value) } : undefined,
    unsetSecret: typeof credentials?.unset === 'function' ? async (ref) => { await credentials.unset(ref) } : undefined,
    taskReader: dependencies.taskReader || (dependencies.taskStore ? createAgentTaskReader({ taskStore: dependencies.taskStore }) : undefined),
    taskStore: dependencies.taskStore,
    settingsStore: dependencies.settingsStore,
    credentialRecord: dependencies.credentialRecord,
    stateDirectory: config.stateDirectory,
    storageKey: config.storageKey,
    mediaAllowedRoots: [...(Array.isArray(config.allowedSourceRoots) ? config.allowedSourceRoots : []), config.stateDirectory ? resolve(config.stateDirectory, 'gui-uploads') : undefined, config.outputDirectory, config.packageDirectory].filter(Boolean),
  })
  if (hostService && !Object.isFrozen(service)) Object.defineProperty(service, 'hostService', { value: hostService, enumerable: false })
  const html = dependencies.html
  const disposers = []
  const register = (route) => {
    disposers.push(resolveDisposer(connection.fetch.register(route)))
  }

  const guiHandler = async (request) => {
    if (!sameOrigin(request)) return jsonResponse({ ok: false, error: { code: 'ORIGIN', message: 'Cross-origin request rejected' } }, 403)
    if (request.method !== 'GET') return response(null, 405, { allow: 'GET' })
    return response(html, 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  }

  const assetHandler = (asset) => async (request) => {
    if (!sameOrigin(request)) return jsonResponse({ ok: false, error: { code: 'ORIGIN', message: 'Cross-origin request rejected' } }, 403)
    if (request.method !== 'GET') return response(null, 405, { allow: 'GET' })
    try {
      const content = await readFile(new URL(asset[0], import.meta.url), 'utf8')
      return response(content, 200, { 'content-type': asset[1], 'cache-control': 'no-store' })
    } catch {
      return jsonResponse({ ok: false, error: { code: 'IO', message: 'Unable to read GUI asset' } }, 500)
    }
  }

  const mediaHandler = async (request) => {
    if (!sameOrigin(request)) return jsonResponse({ ok: false, error: { code: 'ORIGIN', message: 'Cross-origin request rejected' } }, 403)
    if (request.method !== 'GET') return response(null, 405, { allow: 'GET' })
    const url = new URL(request.url)
    let media
    try {
      media = await service.readMedia({ taskId: url.searchParams.get('taskId'), mediaId: url.searchParams.get('mediaId') })
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500
      const safe = status === 500 ? { code: 'INTERNAL', message: 'Unable to read task media', status } : { code: error.code || 'MEDIA_ERROR', message: error.message, status }
      return jsonResponse({ ok: false, error: safe }, status, { 'cache-control': 'no-store' })
    }
    return response(media.buffer, 200, { 'content-type': media.mime, 'content-length': media.buffer.length, 'cache-control': media.cacheControl })
  }

  const apiHandler = async (request) => {
    if (!sameOrigin(request)) return jsonResponse({ ok: false, error: { code: 'ORIGIN', message: 'Cross-origin request rejected' } }, 403)
    if (request.method !== 'GET' && request.method !== 'POST') return response(null, 405, { allow: 'GET, POST' })
    const url = new URL(request.url)
    let result
    try {
      if (request.method === 'GET') {
        const method = url.searchParams.get('method') || 'capabilities.get'
        if (!GET_METHODS.has(method)) {
          return jsonResponse({ ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'This GUI operation requires POST', status: 405 } }, 405, { 'cache-control': 'no-store', allow: 'GET, POST' })
        }
        result = await service.invoke(method, {})
      } else {
        const payload = await body(request)
        if (!payload || typeof payload.method !== 'string') throw Object.assign(new Error('method is required'), { status: 400 })
        result = await service.invoke(payload.method, payload.input)
      }
    } catch (error) {
      result = { ok: false, error: { code: 'VALIDATION', message: error?.status === 413 ? 'Request body exceeds limit' : 'Invalid GUI request', status: error?.status || 400 } }
    }
    const status = result.ok ? 200 : (Number.isInteger(result.error?.status) && result.error.status >= 400 && result.error.status <= 599 ? result.error.status : 400)
    return jsonResponse(result, status, { 'cache-control': 'no-store' })
  }

  try {
    register({ path: PREFIX + '/gui', methods: ['GET'], requestBody: 'buffered', fetch: guiHandler })
    for (const [path, asset] of Object.entries(ASSETS)) {
      register({ path: PREFIX + path, methods: ['GET'], requestBody: 'buffered', fetch: assetHandler(asset) })
    }
    register({ path: PREFIX + '/media', methods: ['GET'], requestBody: 'buffered', fetch: mediaHandler })
    register({ path: PREFIX + '/api', methods: ['GET', 'POST'], requestBody: 'streaming', fetch: apiHandler })
  } catch (error) {
    const cleanupErrors = []
    for (const dispose of disposers.splice(0).reverse()) {
      try { await invokeRegistration(dispose) } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    }
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'GUI route registration failed and cleanup failed')
    throw error
  }

  let disposal
  const gui = { service, dispose() {
    if (disposal) return disposal
    disposal = Promise.resolve().then(async () => {
      const errors = []
      const remaining = []
      for (const dispose of disposers) {
        try { await invokeRegistration(dispose) } catch (error) { remaining.push(dispose); errors.push(error) }
      }
      disposers.splice(0, disposers.length, ...remaining)
      if (errors.length > 0) throw new AggregateError(errors, 'Agent GUI route disposal failed')
    }).catch((error) => { disposal = undefined; throw error })
    return disposal
  } }
  Object.defineProperty(gui, 'taskStore', { value: dependencies.taskStore, enumerable: false })
  return gui
}
