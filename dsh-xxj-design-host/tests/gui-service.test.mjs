import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { link as hardLink, mkdir, mkdtemp, open, opendir, readFile, readdir, rename, rm, rmdir, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { createAgentGuiService, createAgentTaskReader } from '../gui-service.js'
import { registerAgentGui } from '../client/gui-server.js'
import { defaultSettings } from '../client/ui-core.js'
import { FileAgentTaskStateAnchor, FileAgentTaskStateStore } from 'dsh-xxj-design'
import { GUI_TASK_UPLOAD_MAX_BODY_BYTES } from '../gui-task-upload.js'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')

async function workspace(t) {
  const directory = await mkdtemp(join(tmpdir(), 'xxj-gui-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const workflowContent = () => readFile(fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url)), 'utf8')

async function directoryLink(t, target, path) {
  try { await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir'); return true }
  catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') { t.skip('directory links are unavailable'); return false }
    throw error
  }
}

test('GUI settings persist atomically, reject stale revisions and never expose secrets', async (t) => {
  const directory = await workspace(t)
  const settingsPath = join(directory, 'state', 'gui-settings.json')
  const service = createAgentGuiService({ settingsPath })
  const initial = await service.invoke('settings.get', {})
  assert.equal(initial.ok, true)
  assert.equal(initial.result.revision, 0)
  assert.equal(initial.result.settings.mode, 'local')
  assert.equal(initial.result.secrets.cloud.configured, false)
  for (const [settings, code] of [[{ ...defaultSettings(), mode: 'mixed', cloudGrant: true }, 'UNSUPPORTED'], [{ ...defaultSettings(), mode: 'cloud', selectedProvider: 'openai-compat' }, 'UNSUPPORTED'], [{ ...defaultSettings(), mode: 'local', cloudGrant: true, features: { ...defaultSettings().features, cloudEnhancement: true } }, 'VALIDATION']]) {
    const blocked = await service.invoke('settings.save', { expectedRevision: 0, settings })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.error.code, code)
  }
  for (const [settings, code] of [[{ ...defaultSettings(), mode: 'mixed', cloudGrant: true }, 'UNSUPPORTED'], [{ ...defaultSettings(), mode: 'cloud', selectedProvider: 'openai-compat' }, 'UNSUPPORTED']]) {
    const checked = await service.invoke('settings.validate', { settings })
    assert.equal(checked.ok, true)
    assert.equal(checked.result.valid, false)
    assert.equal(checked.result.errors[0].code, code)
    assert.equal(checked.result.errors[0].field, 'mode')
  }
  const validCheck = await service.invoke('settings.validate', { settings: defaultSettings() })
  assert.equal(validCheck.result.valid, true)
  const saved = await service.invoke('settings.save', { expectedRevision: 0, settings: { ...defaultSettings(), mode: 'local', features: { ...defaultSettings().features, cloudEnhancement: false } } })
  assert.equal(saved.ok, true)
  assert.equal(saved.result.revision, 1)
  const stale = await service.invoke('settings.save', { expectedRevision: 0, settings: defaultSettings() })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'CONFLICT')
  const cold = createAgentGuiService({ settingsPath })
  assert.equal((await cold.invoke('settings.get', {})).result.settings.mode, 'local')
  const text = await readFile(settingsPath, 'utf8')
  assert.doesNotMatch(text, /sk-[A-Za-z0-9]|api[_-]?key/i)
})

test('GUI execution settings enforce mixed authorization and keep cloud secrets private', async (t) => {
  const directory = await workspace(t)
  const settingsPath = join(directory, 'state', 'gui-settings.json')
  await mkdir(dirname(settingsPath), { recursive: true })
  await writeFile(settingsPath, JSON.stringify({ schemaVersion: 1, revision: 7, settings: { ...defaultSettings(), mode: 'mixed', cloudGrant: true } }))
  const unauthorized = createAgentGuiService({ settingsPath })
  await assert.rejects(() => unauthorized.getExecutionSettings(), /Mixed execution requires the OpenAI-compatible primary provider/)

  const mixed = {
    ...defaultSettings(),
    mode: 'mixed',
    selectedProvider: 'openai-compat',
    cloudBaseUrl: 'https://cloud.invalid/v1',
    cloudModel: 'doubao-seedream-4-0-20260415',
    cloudSecretRef: 'dsh-xxj-design/cloud-api-key',
    cloudGrant: true,
    features: { ...defaultSettings().features, cloudEnhancement: true },
  }
  await writeFile(settingsPath, JSON.stringify({ schemaVersion: 1, revision: 8, settings: mixed }))
  const service = createAgentGuiService({
    settingsPath,
    readSecret: async (ref) => ref === mixed.cloudSecretRef ? 'test-secret' : undefined,
    cloudCostPerImageCny: 0.8,
    fetchImpl: async () => { throw new Error('unexpected network request') },
  })
  const execution = await service.getExecutionSettings()
  assert.equal(execution.mode, 'mixed')
  assert.equal(execution.cloudModel, 'doubao-seedream-4-0-20260415')
  assert.equal(execution.workflowId, 'product-fidelity-v1')
  assert.doesNotMatch(JSON.stringify(execution), /test-secret/)
  const provider = await service.createCloudProvider(join(directory, 'cloud-output'))
  assert.equal(provider.id, 'openai-compat')
  assert.equal(provider.capabilities.costPerImageCny, 0.8)
  const publicSettings = await service.invoke('settings.get', {})
  assert.equal(publicSettings.ok, true)
  assert.equal(publicSettings.result.settings.cloudSecretRef, mixed.cloudSecretRef)
  assert.doesNotMatch(JSON.stringify(publicSettings), /test-secret/)
  assert.doesNotMatch(await readFile(settingsPath, 'utf8'), /test-secret/)

  const noBroker = createAgentGuiService({ settingsPath })
  await assert.rejects(() => noBroker.createCloudProvider(join(directory, 'cloud-output')), /Credential broker is unavailable/)
  await writeFile(settingsPath, JSON.stringify({ schemaVersion: 1, revision: 9, settings: defaultSettings() }))
  const local = createAgentGuiService({ settingsPath })
  await assert.rejects(() => local.createCloudProvider(join(directory, 'cloud-output')), /Cloud production is only available in mixed mode/)
})

test('GUI model discovery uses only the credential broker and caches normalized catalogs', async (t) => {
  const directory = await workspace(t)
  const calls = []
  const service = createAgentGuiService({ settingsPath: join(directory, 'gui.json'), readSecret: async (ref) => ref === 'dsh-xxj-design/cloud-api-key' ? 'test-secret' : undefined, fetchImpl: async (url, options) => {
    calls.push({ url, authorization: options.headers.authorization })
    return new Response(JSON.stringify({ data: [{ id: 'image-b', owned_by: 'local' }, { id: 'image-a' }, { id: 'image-a' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
  } })
  await service.invoke('settings.save', { expectedRevision: 0, settings: { ...defaultSettings(), cloudSecretRef: 'dsh-xxj-design/cloud-api-key', cloudGrant: true } })
  const first = await service.invoke('models.list', { refresh: true })
  assert.equal(first.ok, true)
  assert.deepEqual(first.result.models.map((x) => x.id), ['image-a', 'image-b'])
  assert.equal(calls[0].authorization, 'Bearer test-secret')
  const second = await service.invoke('models.list', {})
  assert.equal(second.result.freshness, 'cached')
  assert.equal(calls.length, 1)
  const invalid = await service.invoke('models.list', { settings: { ...defaultSettings(), cloudBaseUrl: 'file:///tmp/model', cloudSecretRef: 'dsh-xxj-design/cloud-api-key' } })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'VALIDATION')
  assert.equal(calls.length, 1)
  assert.equal((await service.invoke('not.real', {})).error.code, 'UNSUPPORTED')
})

test('GUI workflow import validates, hashes and limits activation to approved drafts', async (t) => {
  const directory = await workspace(t)
  const service = createAgentGuiService({ settingsPath: join(directory, 'gui.json') })
  const content = await workflowContent()
  const checked = await service.invoke('workflows.validate', { content })
  assert.equal(checked.ok, true)
  assert.equal(checked.result.workflowId, 'product-fidelity-v1')
  const imported = await service.invoke('workflows.import', { content })
  assert.equal(imported.ok, true)
  assert.equal(imported.result.status, 'draft')
  assert.match(imported.result.sha256, /^[a-f0-9]{64}$/)
  const current = await service.invoke('settings.get', {})
  const activated = await service.invoke('settings.save', { expectedRevision: current.result.revision, settings: { ...current.result.settings, workflowPath: imported.result.path } })
  assert.equal(activated.ok, true)
  const execution = await service.getExecutionSettings()
  assert.equal(execution.workflowId, 'product-fidelity-v1')
  assert.equal(execution.workflowPath, imported.result.path)
  const next = await service.invoke('settings.get', {})
  const rejected = await service.invoke('settings.save', { expectedRevision: next.result.revision, settings: { ...next.result.settings, workflowPath: join(directory, 'unapproved.json') } })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.code, 'VALIDATION')
  const invalid = await service.invoke('workflows.import', { content: '{}' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'VALIDATION')
  const list = await service.invoke('workflows.list', {})
  assert.equal(list.ok, true)
  assert.equal(list.result.workflows.length, 2)
})

test('GUI execution keeps the exact verified workflow object after the file changes', async (t) => {
  const directory = await workspace(t)
  const workflowPath = join(directory, 'workflow.json')
  await writeFile(workflowPath, await workflowContent())
  const service = createAgentGuiService({
    settingsPath: join(directory, 'gui.json'),
    workflowPath,
    openFile: async (...args) => {
      const handle = await open(...args)
      const read = handle.readFile.bind(handle)
      handle.readFile = async (...readArgs) => {
        const bytes = await read(...readArgs)
        await writeFile(workflowPath, '{}')
        return bytes
      }
      return handle
    },
  })
  const execution = await service.getExecutionSettings()
  assert.equal(execution.workflowId, 'product-fidelity-v1')
  assert.equal(execution.workflow.meta.id, 'product-fidelity-v1')
  assert.equal(await readFile(workflowPath, 'utf8'), '{}')
})

test('GUI Fetch adapter uses authenticated exact routes and keeps API keys out of settings', async (t) => {
  const directory = await workspace(t)
  const routes = []
  const connection = { fetch: { register: (route) => { routes.push(route); return () => {} } } }
  let serverOrigin = 'http://127.0.0.1:4567'
  const secrets = new Map()
  const credentials = {
    resolve: async (ref) => secrets.has(ref) ? { value: secrets.get(ref) } : undefined,
    set: async (ref, value) => secrets.set(ref, value),
    unset: async (ref) => secrets.delete(ref),
  }
  const gui = await registerAgentGui({ get: (name) => name === 'connection' ? connection : name === 'credentials' ? credentials : undefined }, { stateDirectory: directory }, { html: '<title>商品页设计师</title>' })
  const nodeServer = createServer(async (req, res) => {
    const url = new URL(req.url || '/', serverOrigin)
    const route = routes.find((item) => item.path === url.pathname && item.methods.includes(req.method))
    if (!route) { res.writeHead(404); res.end(); return }
    if (req.headers.cookie !== 'session=ok') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } }))
      return
    }
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
    }
    const init = { method: req.method, headers }
    if (req.method !== 'GET' && req.method !== 'HEAD') { init.body = Readable.toWeb(req); init.duplex = 'half' }
    const result = await route.fetch(new Request(serverOrigin + req.url, init), { signal: new AbortController().signal })
    res.writeHead(result.status, Object.fromEntries(result.headers))
    res.end(Buffer.from(await result.arrayBuffer()))
  })
  await new Promise((resolve) => nodeServer.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => nodeServer.close(resolve)))
  const origin = 'http://127.0.0.1:' + nodeServer.address().port
  serverOrigin = origin
  const authenticated = { origin, cookie: 'session=ok' }
  const page = await fetch(origin + '/api/__dsh_xxj_design/gui', { headers: authenticated })
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-security-policy') || '', /frame-ancestors 'self'/)
  assert.match(page.headers.get('content-security-policy') || '', /script-src 'self'/)
  assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN')
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(page.headers.get('referrer-policy'), 'same-origin')
  assert.match(await page.text(), /商品页设计师/)
  for (const [path, pattern] of [['/tokens.css', /--primary/], ['/components.css', /\.btn/], ['/ui-core.js', /CAPABILITY_MANIFEST/], ['/app.js', /async function boot/]]) {
    const resource = await fetch(origin + '/api/__dsh_xxj_design' + path, { headers: authenticated })
    assert.equal(resource.status, 200, path + ' must be served by the host GUI route')
    assert.match(resource.headers.get('content-security-policy') || '', /frame-ancestors 'self'/)
    assert.equal(resource.headers.get('x-content-type-options'), 'nosniff')
    assert.match(await resource.text(), pattern)
  }
  const capabilitiesDenied = await fetch(origin + '/api/__dsh_xxj_design/api?method=capabilities.get')
  assert.equal(capabilitiesDenied.status, 401)
  const capabilities = await (await fetch(origin + '/api/__dsh_xxj_design/api?method=capabilities.get', { headers: authenticated })).json()
  assert.equal(capabilities.ok, true)
  assert.equal(capabilities.result.schemaVersion, 1)
  assert.ok(Array.isArray(capabilities.result.navigation))
  const denied = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'settings.save', input: { expectedRevision: 0, settings: defaultSettings() } }) })
  assert.equal(denied.status, 401)
  const cross = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers: { origin: 'https://evil.example', cookie: 'session=ok', 'content-type': 'application/json' }, body: '{}' })
  assert.equal(cross.status, 403)
  assert.match(cross.headers.get('content-security-policy') || '', /frame-ancestors 'self'/)
  const saved = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers: { ...authenticated, 'content-type': 'application/json' }, body: JSON.stringify({ method: 'settings.save', input: { expectedRevision: 0, settings: defaultSettings() } }) })
  assert.equal(saved.status, 200)
  const secret = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers: { ...authenticated, 'content-type': 'application/json' }, body: JSON.stringify({ method: 'secrets.set', input: { value: 'sk-test-never-persist' } }) })
  assert.equal(secret.status, 200)
  assert.equal(secrets.get('dsh-xxj-design/cloud-api-key'), 'sk-test-never-persist')
  const unsafeGet = await fetch(origin + '/api/__dsh_xxj_design/api?method=secrets.clear', { headers: authenticated })
  assert.equal(unsafeGet.status, 405)
  assert.match(unsafeGet.headers.get('content-security-policy') || '', /frame-ancestors 'self'/)
  assert.equal(secrets.get('dsh-xxj-design/cloud-api-key'), 'sk-test-never-persist')
  assert.equal((await (await fetch(origin + '/api/__dsh_xxj_design/api?method=settings.get', { headers: authenticated })).json()).result.revision, 2)
  const persisted = await readFile(join(directory, 'gui-settings.json'), 'utf8')
  assert.doesNotMatch(persisted, /sk-test-never-persist/)
  assert.match(persisted, /dsh-xxj-design\/cloud-api-key/)
  const unsafe = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers: { ...authenticated, 'content-type': 'application/json' }, body: JSON.stringify({ method: 'settings.save', input: { expectedRevision: 2, settings: { ...defaultSettings(), workflowPath: 'C:\\unapproved.json' } } }) })
  const unsafeBody = await unsafe.json()
  assert.equal(unsafeBody.ok, false)
  assert.equal(unsafeBody.error.code, 'VALIDATION')
  assert.equal(routes.length, 14)
  assert.ok(routes.every((route) => route.path.startsWith('/api/__dsh_xxj_design/')))
  assert.ok(routes.every((route) => !('auth' in route) && !('handler' in route) && !('kind' in route)))
  const apiRoute = routes.find((route) => route.path === '/api/__dsh_xxj_design/api')
  assert.deepEqual(apiRoute.methods, ['GET', 'POST'])
  assert.equal(apiRoute.requestBody, 'streaming')
  assert.equal(routes.find((route) => route.path === '/api/__dsh_xxj_design/gui').requestBody, 'buffered')
  assert.ok(routes.some((route) => route.path === '/api/__dsh_xxj_design/media'))
  const stale = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers: { ...authenticated, 'content-type': 'application/json' }, body: JSON.stringify({ method: 'settings.save', input: { expectedRevision: 0, settings: defaultSettings() } }) })
  assert.equal(stale.status, 409)
  const settingsReadDenied = await fetch(origin + '/api/__dsh_xxj_design/api?method=settings.get')
  assert.equal(settingsReadDenied.status, 401)
  await gui.dispose()
})

test('GUI workflow paths reject symbolic links before loading or activation', async (t) => {
  const directory = await workspace(t)
  const service = createAgentGuiService({ settingsPath: join(directory, 'gui.json') })
  const imported = await service.invoke('workflows.import', { content: await workflowContent() })
  assert.equal(imported.ok, true)
  const linkedPath = join(dirname(imported.result.path), 'linked-workflow.json')
  try {
    await symlink(imported.result.path, linkedPath, 'file')
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') { await symlink(dirname(imported.result.path), linkedPath, 'junction') }
    else { throw error }
  }
  const beforeActivation = await service.invoke('settings.get', {})
  const activated = await service.invoke('settings.save', { expectedRevision: beforeActivation.result.revision, settings: { ...beforeActivation.result.settings, workflowPath: imported.result.path } })
  assert.equal(activated.ok, true)
  const current = await service.invoke('settings.get', {})
  const rejected = await service.invoke('settings.save', { expectedRevision: current.result.revision, settings: { ...current.result.settings, workflowPath: linkedPath } })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.code, 'VALIDATION')
  assert.match(rejected.error.message, /symbolic link/i)
  const backupPath = imported.result.path + '.original'
  await rename(imported.result.path, backupPath)
  try { await symlink(imported.result.path, imported.result.path, 'file') }
  catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') { await symlink(dirname(imported.result.path), imported.result.path, 'junction') }
    else { throw error }
  }
  await assert.rejects(() => service.getExecutionSettings(), /symbolic link/i)
})

test('GUI workflow paths reject linked roots and linked parents before activation', async (t) => {
  const directory = await workspace(t)
  const content = await workflowContent()
  const outside = join(directory, 'outside')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'draft.json'), content)

  const linkedRoot = join(directory, 'gui-workflows')
  if (!await directoryLink(t, outside, linkedRoot)) return
  const rootService = createAgentGuiService({ settingsPath: join(directory, 'root-case.json') })
  const rootRejected = await rootService.invoke('settings.save', { expectedRevision: 0, settings: { ...defaultSettings(), workflowPath: join(linkedRoot, 'draft.json') } })
  assert.equal(rootRejected.ok, false)
  assert.equal(rootRejected.error.code, 'VALIDATION')
  assert.match(rootRejected.error.message, /symbolic link|junction/i)
  const importRejected = await rootService.invoke('workflows.import', { content })
  assert.equal(importRejected.ok, false)
  assert.equal(importRejected.error.code, 'VALIDATION')
  assert.match(importRejected.error.message, /symbolic link|junction/i)
  assert.deepEqual(await readdir(outside), ['draft.json'], 'linked-root import must not write outside the approved directory')

  const actualState = join(directory, 'actual-state')
  await mkdir(join(actualState, 'gui-workflows'), { recursive: true })
  await writeFile(join(actualState, 'gui-workflows', 'draft.json'), content)
  const linkedParent = join(directory, 'linked-state')
  if (!await directoryLink(t, actualState, linkedParent)) return
  const parentService = createAgentGuiService({ settingsPath: join(linkedParent, 'gui.json') })
  const parentRejected = await parentService.invoke('settings.save', { expectedRevision: 0, settings: { ...defaultSettings(), workflowPath: join(linkedParent, 'gui-workflows', 'draft.json') } })
  assert.equal(parentRejected.ok, false)
  assert.equal(parentRejected.error.code, 'VALIDATION')
  assert.match(parentRejected.error.message, /symbolic link|junction/i)
})

test('GUI workflow paths reject directories, traversal and hard-linked drafts', async (t) => {
  const directory = await workspace(t)
  const service = createAgentGuiService({ settingsPath: join(directory, 'gui.json') })
  const imported = await service.invoke('workflows.import', { content: await workflowContent() })
  assert.equal(imported.ok, true)
  const workflowRoot = dirname(imported.result.path)
  const current = await service.invoke('settings.get', {})
  const expectedRevision = current.result.revision

  const directoryPath = join(workflowRoot, 'directory.json')
  await mkdir(directoryPath)
  const nonRegular = await service.invoke('settings.save', { expectedRevision, settings: { ...current.result.settings, workflowPath: directoryPath } })
  assert.equal(nonRegular.ok, false)
  assert.equal(nonRegular.error.code, 'VALIDATION')
  assert.match(nonRegular.error.message, /regular file/i)

  const outside = join(directory, 'outside.json')
  await writeFile(outside, await workflowContent())
  const traversal = await service.invoke('settings.save', { expectedRevision, settings: { ...current.result.settings, workflowPath: join(workflowRoot, '..', '..', 'outside.json') } })
  assert.equal(traversal.ok, false)
  assert.equal(traversal.error.code, 'VALIDATION')

  const hardLinkedPath = join(workflowRoot, 'hard-linked.json')
  await hardLink(outside, hardLinkedPath)
  const hardLinked = await service.invoke('settings.save', { expectedRevision, settings: { ...current.result.settings, workflowPath: hardLinkedPath } })
  assert.equal(hardLinked.ok, false)
  assert.equal(hardLinked.error.code, 'VALIDATION')
  assert.match(hardLinked.error.message, /hard link/i)
})

test('GUI built-in workflow validation rejects linked parents and non-regular files', async (t) => {
  const directory = await workspace(t)
  const actual = join(directory, 'actual-builtins')
  await mkdir(actual, { recursive: true })
  await writeFile(join(actual, 'workflow.json'), await workflowContent())
  const linkedParent = join(directory, 'linked-builtins')
  if (!await directoryLink(t, actual, linkedParent)) return
  const linkedService = createAgentGuiService({ settingsPath: join(directory, 'linked.json'), workflowPath: join(linkedParent, 'workflow.json') })
  await assert.rejects(() => linkedService.getExecutionSettings(), /symbolic link|junction/i)

  const nonRegular = createAgentGuiService({ settingsPath: join(directory, 'directory.json'), workflowPath: actual })
  await assert.rejects(() => nonRegular.getExecutionSettings(), /regular file/i)
})

test('GUI secret writes compensate failed persistence and report unknown state when compensation fails', async (t) => {
  const directory = await workspace(t)
  const settingsPath = join(directory, 'state', 'gui.json')
  const ref = 'dsh-xxj-design/cloud-api-key'
  const secrets = new Map([[ref, 'old-secret']])
  let failCompensation = false
  const service = createAgentGuiService({
    settingsPath,
    readSecret: async (key) => secrets.get(key),
    setSecret: async (key, value) => { if (failCompensation && value === 'old-secret') throw new Error('injected-set-failure'); secrets.set(key, value) },
    unsetSecret: async (key) => { if (failCompensation) throw new Error('injected-unset-failure'); secrets.delete(key) },
  })
  const seeded = await service.invoke('settings.save', { expectedRevision: 0, settings: { ...defaultSettings(), cloudSecretRef: ref } })
  assert.equal(seeded.ok, true)
  await rm(settingsPath)
  await mkdir(settingsPath, { recursive: true })
  const compensated = await service.invoke('secrets.set', { value: 'new-secret' })
  assert.equal(compensated.ok, false)
  assert.equal(compensated.error.code, 'IO')
  assert.equal(secrets.get(ref), 'old-secret')
  assert.equal((await service.invoke('settings.get', {})).result.revision, 1)

  failCompensation = true
  const unknown = await service.invoke('secrets.set', { value: 'uncertain-secret' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'STATE_UNKNOWN')
  assert.equal(unknown.error.status, 500)
  assert.equal(secrets.get(ref), 'uncertain-secret')

  await rm(settingsPath, { recursive: true, force: true })
  failCompensation = false
  const saved = await service.invoke('secrets.set', { value: 'persisted-secret' })
  assert.equal(saved.ok, true)
  assert.equal(saved.result.revision, 2)
  assert.equal(secrets.get(ref), 'persisted-secret')
  assert.equal(saved.result.settings.cloudSecretRef, ref)
  const cleared = await service.invoke('secrets.clear', {})
  assert.equal(cleared.ok, true)
  assert.equal(cleared.result.revision, 3)
  assert.equal(cleared.result.settings.cloudSecretRef, '')
  assert.equal(secrets.has(ref), false)
})

test('GUI secret clearing restores the previous credential or reports unknown state', async (t) => {
  const directory = await workspace(t)
  const settingsPath = join(directory, 'state', 'gui.json')
  const ref = 'dsh-xxj-design/cloud-api-key'
  const secrets = new Map([[ref, 'old-secret']])
  let failCompensation = false
  const service = createAgentGuiService({
    settingsPath,
    readSecret: async (key) => secrets.get(key),
    setSecret: async (key, value) => { if (failCompensation) throw new Error('injected-set-failure'); secrets.set(key, value) },
    unsetSecret: async (key) => { if (failCompensation && !secrets.has(key)) throw new Error('injected-unset-failure'); secrets.delete(key) },
  })
  const seeded = await service.invoke('settings.save', { expectedRevision: 0, settings: { ...defaultSettings(), cloudSecretRef: ref } })
  assert.equal(seeded.ok, true)
  await rm(settingsPath)
  await mkdir(settingsPath, { recursive: true })

  const compensated = await service.invoke('secrets.clear', {})
  assert.equal(compensated.ok, false)
  assert.equal(compensated.error.code, 'IO')
  assert.equal(secrets.get(ref), 'old-secret')
  assert.equal((await service.invoke('settings.get', {})).result.revision, 1)
  assert.equal((await service.invoke('settings.get', {})).result.settings.cloudSecretRef, ref)

  failCompensation = true
  const unknown = await service.invoke('secrets.clear', {})
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'STATE_UNKNOWN')
  assert.equal(unknown.error.status, 500)
  assert.equal(secrets.has(ref), false)

  await rm(settingsPath, { recursive: true, force: true })
  failCompensation = false
  const cleared = await service.invoke('secrets.clear', {})
  assert.equal(cleared.ok, true)
  assert.equal(cleared.result.revision, 2)
  assert.equal(cleared.result.settings.cloudSecretRef, '')
  assert.equal(secrets.has(ref), false)
})

test('GUI HTTP adapter preserves service status codes and retries failed route disposal', async () => {
  let disposeCalls = 0
  const routes = []
  const connection = { fetch: { register: (route) => { routes.push(route); return async () => { disposeCalls += 1; if (disposeCalls === 1) throw new Error('injected-dispose-failure') } } } }
  const service = { invoke: async () => ({ ok: false, error: { code: 'INTERNAL', message: 'injected-service-failure', status: 500 } }) }
  const gui = await registerAgentGui({ get: (name) => name === 'connection' ? connection : undefined }, { stateDirectory: '.' }, { html: '<title>test</title>', service })
  assert.equal(routes.length, 14)
  const response = await routes.find((route) => route.path === '/api/__dsh_xxj_design/api').fetch(new Request('http://127.0.0.1:4567/api/__dsh_xxj_design/api', { method: 'POST', headers: { origin: 'http://127.0.0.1:4567', cookie: 'session=ok', 'content-type': 'application/json' }, body: JSON.stringify({ method: 'settings.save', input: {} }) }), { signal: new AbortController().signal })
  assert.equal(response.status, 500)
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'self'/)
  assert.equal((await response.json()).error.code, 'INTERNAL')
  await assert.rejects(() => gui.dispose(), (error) => error instanceof AggregateError && error.errors.some((cause) => cause?.message === 'injected-dispose-failure'))
  await gui.dispose()
  assert.equal(disposeCalls, routes.length + 1)
})

test('GUI route registration rollback awaits sync and async disposer failures', async () => {
  const registrationError = new Error('injected-registration-failure')
  const syncCleanupError = new Error('injected-sync-cleanup-failure')
  const asyncCleanupError = new Error('injected-async-cleanup-failure')
  const disposed = []
  let attempts = 0
  const connection = { fetch: { register: () => {
    attempts += 1
    if (attempts === 3) throw registrationError
    if (attempts === 1) return () => { disposed.push('sync'); throw syncCleanupError }
    if (attempts === 2) return async () => { disposed.push('async'); throw asyncCleanupError }
    return () => {}
  } } }
  await assert.rejects(
    () => registerAgentGui({ get: (name) => name === 'connection' ? connection : undefined }, { stateDirectory: '.' }, { html: '<title>test</title>', service: { invoke: async () => ({ ok: true }) } }),
    (error) => {
      assert.ok(error instanceof AggregateError)
      assert.equal(error.message, 'GUI route registration failed and cleanup failed')
      assert.deepEqual(error.errors, [registrationError, asyncCleanupError, syncCleanupError])
      assert.deepEqual(disposed, ['async', 'sync'])
      return true
    }
  )
  assert.equal(attempts, 3)
})

test('GUI task list returns only verified projections and isolates unreadable state files', async (t) => {
  const directory = await workspace(t)
  const stateDirectory = join(directory, 'tasks')
  await mkdir(stateDirectory)
  const validId = 'agent_task_' + 'a'.repeat(24)
  const invalidId = 'agent_task_' + 'b'.repeat(24)
  await writeFile(join(stateDirectory, validId + '.json'), '{}')
  await writeFile(join(stateDirectory, invalidId + '.json'), '{}')
  await utimes(join(stateDirectory, validId + '.json'), new Date('2026-12-03T02:00:00.000Z'), new Date('2026-12-03T02:00:00.000Z'))
  await utimes(join(stateDirectory, invalidId + '.json'), new Date('2026-12-03T01:00:00.000Z'), new Date('2026-12-03T01:00:00.000Z'))
  await writeFile(join(stateDirectory, validId + '.head.json'), '{}')
  await writeFile(join(stateDirectory, 'notes.txt'), 'ignored')
  const taskStore = {
    directory: stateDirectory,
    async peek(taskId) {
      if (taskId === invalidId) throw new Error('bad signature')
      return {
        taskId, revision: 3, phase: 'production', groups: [{ id: 'group-1' }], sourceImages: [{ id: 'source-1' }, { id: 'source-2' }],
        assets: [{ id: 'asset-1' }], selectedDirections: { 'product-1': {} }, createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T01:00:00.000Z',
        sourcePath: 'C:/private/source.png', stateSignature: 'must-not-leak', packagePath: 'C:/private/package',
      }
    },
  }
  const reader = createAgentTaskReader({ taskStore })
  const service = createAgentGuiService({ settingsPath: join(directory, 'gui.json'), taskReader: reader })
  const result = await service.invoke('tasks.list', {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.result.tasks, [{ taskId: validId, revision: 3, phase: 'production', productCount: 1, sourceImageCount: 2, assetCount: 1, selectedDirectionCount: 1, createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T01:00:00.000Z' }])
  assert.deepEqual(result.result.unreadable, [])
  assert.equal(result.result.unreadableTotal, 0)
  assert.equal(result.result.unreadableTruncated, false)
  assert.deepEqual(result.result.pageUnreadable, [{ taskId: invalidId, message: '无法验证已持久化任务' }])
  assert.equal(result.result.pageUnreadableTotal, 1)
  assert.equal(result.result.pageUnreadableTruncated, false)
  assert.equal(result.result.total, 2)
  assert.equal(result.result.totalRecognized, 2)
  assert.equal(result.result.pageReadable, 1)
  assert.equal(result.result.hasMore, false)
  const firstPage = await reader.list({ limit: 1, offset: 0 })
  assert.equal(firstPage.tasks.length, 1)
  assert.equal(firstPage.total, 2)
  assert.equal(firstPage.hasMore, true)
  assert.deepEqual(firstPage.pageUnreadable, [])
  const secondPage = await reader.list({ limit: 1, offset: 1 })
  assert.equal(secondPage.tasks.length, 0)
  assert.deepEqual(secondPage.pageUnreadable, [{ taskId: invalidId, message: '无法验证已持久化任务' }])
  assert.equal(secondPage.total, 2)
  assert.equal(secondPage.hasMore, false)
  assert.doesNotMatch(JSON.stringify(result), /private|must-not-leak|sourcePath|packagePath|stateSignature/)

  const emptyDirectory = join(directory, 'empty')
  const empty = createAgentTaskReader({ taskStore: { directory: emptyDirectory, peek: async () => { throw new Error('must not be called') } } })
  assert.deepEqual(await empty.list(), { tasks: [], unreadable: [], unreadableTotal: 0, unreadableTruncated: false, pageUnreadable: [], pageUnreadableTotal: 0, pageUnreadableTruncated: false, limit: 100, offset: 0, total: 0, totalReadable: 0, totalRecognized: 0, pageReadable: 0, hasMore: false })
  const unavailable = createAgentGuiService({ settingsPath: join(directory, 'other.json') })
  assert.equal((await unavailable.invoke('tasks.list', {})).error.code, 'UNSUPPORTED')

  const connection = { fetch: { register: () => () => {} } }
  const gui = await registerAgentGui({ get: (name) => name === 'connection' ? connection : undefined }, { stateDirectory: directory }, { html: '<title>test</title>', taskStore })
  assert.equal(gui.taskStore, taskStore)
  assert.deepEqual((await gui.service.invoke('tasks.list', {})).result.tasks.map((task) => task.taskId), [validId])
  await gui.dispose()
})

test('GUI task reader bounds unreadable diagnostics without losing the total', async (t) => {
  const directory = await workspace(t)
  const stateDirectory = join(directory, 'tasks')
  await mkdir(stateDirectory)
  const ids = Array.from({ length: 101 }, (_, index) => 'agent_task_' + index.toString(16).padStart(24, '0'))
  for (const taskId of ids) await writeFile(join(stateDirectory, taskId + '.json'), '{}')
  const reader = createAgentTaskReader({ taskStore: { directory: stateDirectory, peek: async () => { throw new Error('bad state') } } })
  const first = await reader.list({ limit: 500 })
  assert.equal(first.total, 101)
  assert.equal(first.unreadableTotal, 0)
  assert.deepEqual(first.unreadable, [])
  assert.equal(first.pageUnreadableTotal, 101)
  assert.equal(first.pageUnreadable.length, 100)
  assert.equal(first.pageUnreadableTruncated, true)
  assert.deepEqual(first.pageUnreadable.map((item) => item.taskId), [...ids].sort().slice(0, 100))
  await rm(join(stateDirectory, ids[100] + '.json'))
  const exact = await reader.list({ limit: 500 })
  assert.equal(exact.unreadableTotal, 0)
  assert.equal(exact.pageUnreadableTotal, 100)
  assert.equal(exact.pageUnreadable.length, 100)
  assert.equal(exact.pageUnreadableTruncated, false)
})

test('GUI task reader rejects non-regular, hard-linked and symbolic-linked task entries', async (t) => {
  const directory = await workspace(t)
  const stateDirectory = join(directory, 'tasks')
  await mkdir(stateDirectory)
  const directoryId = 'agent_task_' + 'c'.repeat(24)
  const hardLinkId = 'agent_task_' + 'd'.repeat(24)
  const symbolicLinkId = 'agent_task_' + 'e'.repeat(24)
  const outside = join(directory, 'outside.json')
  await writeFile(outside, '{}')
  await mkdir(join(stateDirectory, directoryId + '.json'))
  await hardLink(outside, join(stateDirectory, hardLinkId + '.json'))
  let symbolicLinked = false
  try { await symlink(outside, join(stateDirectory, symbolicLinkId + '.json'), 'file'); symbolicLinked = true }
  catch (error) { if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error }
  let peekCalls = 0
  const reader = createAgentTaskReader({ taskStore: { directory: stateDirectory, peek: async () => { peekCalls += 1; throw new Error('must not be called') } } })
  const result = await reader.list({ limit: 500 })
  assert.equal(peekCalls, 0)
  assert.equal(result.total, 0)
  assert.equal(result.unreadableTotal, symbolicLinked ? 3 : 2)
  assert.equal(result.pageUnreadableTotal, 0)
  assert.deepEqual(result.unreadable.map((item) => item.taskId), symbolicLinked ? [directoryId, hardLinkId, symbolicLinkId].sort() : [directoryId, hardLinkId].sort())
})

test('GUI task reader rejects a symlinked task state root', async (t) => {
  const directory = await workspace(t)
  const realRoot = join(directory, 'real')
  const linkedRoot = join(directory, 'linked')
  await mkdir(realRoot)
  if (!await directoryLink(t, realRoot, linkedRoot)) return
  const reader = createAgentTaskReader({ taskStore: { directory: linkedRoot, peek: async () => { throw new Error('must not be called') } } })
  await assert.rejects(() => reader.list(), /symbolic link|junction/i)
})

test('GUI task reader preserves a post-opendir guard failure when directory close also fails', async (t) => {
  const directory = await workspace(t)
  const stateDirectory = join(directory, 'real')
  const alternateRoot = join(directory, 'alternate')
  await mkdir(stateDirectory)
  await mkdir(alternateRoot)
  let directoryReads = 0
  const taskStore = {
    get directory() {
      directoryReads += 1
      return directoryReads >= 5 ? alternateRoot : stateDirectory
    },
    async peek() { throw new Error('must not be called') },
  }
  const reader = createAgentTaskReader({
    taskStore,
    openDirectory: async (path) => {
      const handle = await opendir(path)
      return {
        close: async () => {
          await handle.close()
          throw new Error('injected directory close failure')
        },
        [Symbol.asyncIterator]: () => handle[Symbol.asyncIterator](),
      }
    },
  })
  try {
    await assert.rejects(() => reader.list(), (error) => {
      assert.equal(error.code, 'CONFLICT')
      assert.match(error.message, /root changed/)
      assert.match(String(error.cleanupError), /injected directory close failure/)
      return true
    })
  } finally {
    // The injected opener is scoped to this reader instance.
  }
})

test('GUI task reader rejects enumeration of an unbound alternate directory', async (t) => {
  const directory = await workspace(t)
  const realRoot = join(directory, 'real')
  const alternateRoot = join(directory, 'alternate')
  await mkdir(realRoot)
  await mkdir(alternateRoot)
  const taskId = 'agent_task_' + 'e'.repeat(24)
  await writeFile(join(alternateRoot, taskId + '.json'), '{}')
  let peekCalls = 0
  const taskStore = {
    directory: realRoot,
    async peek() { peekCalls += 1; throw new Error('must not be called') },
  }
  const reader = createAgentTaskReader({
    taskStore,
    openDirectory: async () => opendir(alternateRoot),
  })
  await assert.rejects(() => reader.list(), (error) => {
    assert.equal(error.code, 'CONFLICT')
    assert.match(error.message, /not bound/)
    return true
  })
  assert.equal(peekCalls, 0)
  assert.deepEqual((await readdir(realRoot)).filter((name) => name.startsWith('.gui-task-binding-')), [])
})

test('GUI task reader rejects a task store root change during peek', async (t) => {
  const directory = await workspace(t)
  const realRoot = join(directory, 'real')
  const alternateRoot = join(directory, 'alternate')
  await mkdir(realRoot)
  await mkdir(alternateRoot)
  const taskId = 'agent_task_' + 'f'.repeat(24)
  await writeFile(join(realRoot, taskId + '.json'), '{}')
  await writeFile(join(alternateRoot, taskId + '.json'), '{}')
  let activeDirectory = realRoot
  const taskStore = {
    get directory() { return activeDirectory },
    async peek(_taskId, options) {
      activeDirectory = alternateRoot
      await options.assertRoot()
      return { taskId, revision: 1, phase: 'completed', groups: [], sourceImages: [], assets: [], selectedDirections: {}, createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' }
    },
  }
  const service = createAgentGuiService({ settingsPath: join(directory, 'gui.json'), taskReader: createAgentTaskReader({ taskStore }) })
  const result = await service.invoke('tasks.list', {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'CONFLICT')
  assert.equal(result.error.status, 409)
})

test('GUI settings reject a linked state parent before reading or writing', async (t) => {
  const directory = await workspace(t)
  const outside = join(directory, 'outside')
  const linkedState = join(directory, 'linked-state')
  const outsideSettings = join(outside, 'gui.json')
  const settingsText = JSON.stringify({ schemaVersion: 1, revision: 4, settings: defaultSettings() })
  await mkdir(outside)
  await writeFile(outsideSettings, settingsText)
  if (!await directoryLink(t, outside, linkedState)) return
  try {
    const service = createAgentGuiService({ stateDirectory: linkedState, settingsPath: join(linkedState, 'gui.json') })
    const read = await service.invoke('settings.get', {})
    assert.equal(read.ok, false)
    assert.equal(read.error.code, 'VALIDATION')
    assert.match(read.error.message, /symbolic link|junction/i)
    const save = await service.invoke('settings.save', { expectedRevision: 0, settings: defaultSettings() })
    assert.equal(save.ok, false)
    assert.equal(save.error.code, 'VALIDATION')
    assert.match(save.error.message, /symbolic link|junction/i)
    assert.equal(await readFile(outsideSettings, 'utf8'), settingsText)
    assert.deepEqual(await readdir(outside), ['gui.json'])
  } finally {
    await rmdir(linkedState)
  }
})

test('GUI settings reject hard-linked and non-regular persisted files', async (t) => {
  const directory = await workspace(t)
  const state = join(directory, 'state')
  const settingsPath = join(state, 'gui.json')
  const outside = join(directory, 'outside.json')
  const settingsText = JSON.stringify({ schemaVersion: 1, revision: 3, settings: defaultSettings() })
  await mkdir(state)
  await writeFile(outside, settingsText)
  await hardLink(outside, settingsPath)
  const hardLinked = createAgentGuiService({ settingsPath })
  const hardLinkedResult = await hardLinked.invoke('settings.get', {})
  assert.equal(hardLinkedResult.ok, false)
  assert.equal(hardLinkedResult.error.code, 'VALIDATION')
  assert.match(hardLinkedResult.error.message, /hard link/i)
  assert.equal(await readFile(outside, 'utf8'), settingsText)

  await rm(settingsPath)
  await mkdir(settingsPath)
  await writeFile(join(settingsPath, 'sentinel.txt'), 'directory sentinel')
  const nonRegular = createAgentGuiService({ settingsPath })
  const nonRegularResult = await nonRegular.invoke('settings.get', {})
  assert.equal(nonRegularResult.ok, false)
  assert.equal(nonRegularResult.error.code, 'VALIDATION')
  assert.match(nonRegularResult.error.message, /regular file/i)
  assert.equal(await readFile(join(settingsPath, 'sentinel.txt'), 'utf8'), 'directory sentinel')
})

test('GUI settings save rejects a runtime parent replacement without writing outside', async (t) => {
  const directory = await workspace(t)
  const state = join(directory, 'state')
  const originalState = join(directory, 'state-original')
  const outside = join(directory, 'outside')
  const outsideSentinel = join(outside, 'sentinel.txt')
  await mkdir(state)
  await mkdir(outside)
  await writeFile(outsideSentinel, 'outside sentinel')
  const service = createAgentGuiService({ stateDirectory: state, settingsPath: join(state, 'gui.json') })
  assert.equal((await service.invoke('settings.save', { expectedRevision: 0, settings: defaultSettings() })).ok, true)
  await rename(state, originalState)
  if (!await directoryLink(t, outside, state)) return
  try {
    const saved = await service.invoke('settings.save', { expectedRevision: 1, settings: { ...defaultSettings(), comfyBaseUrl: 'http://127.0.0.1:9999' } })
    assert.equal(saved.ok, false)
    assert.equal(saved.error.code, 'IO')
    assert.equal(await readFile(outsideSentinel, 'utf8'), 'outside sentinel')
    assert.deepEqual(await readdir(outside), ['sentinel.txt'])
  } finally {
    await rmdir(state)
  }
})

test('GUI settings save preserves a real-directory replacement of the settings file', async (t) => {
  const directory = await workspace(t)
  const settingsPath = join(directory, 'state', 'gui.json')
  const service = createAgentGuiService({ settingsPath })
  const seeded = await service.invoke('settings.save', { expectedRevision: 0, settings: defaultSettings() })
  assert.equal(seeded.ok, true)
  const backup = settingsPath + '.backup'
  await rename(settingsPath, backup)
  await mkdir(settingsPath)
  const sentinel = join(settingsPath, 'sentinel.txt')
  await writeFile(sentinel, 'replacement sentinel')
  const saved = await service.invoke('settings.save', { expectedRevision: 1, settings: { ...defaultSettings(), comfyBaseUrl: 'http://127.0.0.1:9999' } })
  assert.equal(saved.ok, false)
  assert.equal(saved.error.code, 'IO')
  assert.equal(await readFile(sentinel, 'utf8'), 'replacement sentinel')
  assert.equal(JSON.parse(await readFile(backup, 'utf8')).revision, 1)
})

test('GUI settings preserve a replaced temporary file instead of deleting it', async (t) => {
  const directory = await workspace(t)
  const settingsPath = join(directory, 'state', 'gui.json')
  const seed = createAgentGuiService({ settingsPath })
  assert.equal((await seed.invoke('settings.save', { expectedRevision: 0, settings: defaultSettings() })).ok, true)
  let injected = false
  const service = createAgentGuiService({
    settingsPath,
    openFile: async (...args) => {
      const handle = await open(...args)
      if (String(args[0]).endsWith('.tmp')) {
        const write = handle.writeFile.bind(handle)
        handle.writeFile = async (...writeArgs) => {
          await write(...writeArgs)
          const temporary = String(args[0])
          await rename(temporary, temporary + '.original')
          await writeFile(temporary, 'replacement temporary file')
          injected = true
        }
      }
      return handle
    },
  })
  const saved = await service.invoke('settings.save', { expectedRevision: 1, settings: { ...defaultSettings(), comfyBaseUrl: 'http://127.0.0.1:9999' } })
  assert.equal(saved.ok, false)
  assert.equal(saved.error.code, 'IO')
  assert.equal(injected, true)
  const files = await readdir(dirname(settingsPath))
  const temporary = files.find((name) => name.endsWith('.tmp'))
  assert.ok(temporary)
  assert.equal(await readFile(join(dirname(settingsPath), temporary), 'utf8'), 'replacement temporary file')
  assert.equal(JSON.parse(await readFile(settingsPath, 'utf8')).revision, 1)
})

test('GUI HTTP adapter creates verified tasks and serves authenticated source media', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'xxj-gui-'))
  let anchor
  let nodeServer
  t.after(async () => {
    anchor?.close()
    if (nodeServer) await new Promise((resolve) => { nodeServer.close(resolve); nodeServer.closeAllConnections() })
    await rm(directory, { recursive: true, force: true })
  })
  let serverOrigin = 'http://127.0.0.1:4567'
  const routes = []
  const connection = { fetch: { register: (route) => { routes.push(route); return () => {} } } }
  await mkdir(join(directory, 'state'), { recursive: true })
  anchor = new FileAgentTaskStateAnchor({ directory: join(directory, 'state') })
  const taskStore = new FileAgentTaskStateStore({ directory: join(directory, 'state'), storageKey: 'gui-http-upload-storage-key-with-at-least-32-chars', anchor })
  const gui = await registerAgentGui({ get: (name) => name === 'connection' ? connection : undefined }, { stateDirectory: join(directory, 'state'), storageKey: 'gui-http-upload-storage-key-with-at-least-32-chars' }, { html: '<title>商品页设计师</title>', taskStore })
  nodeServer = createServer(async (req, res) => {
    const url = new URL(req.url || '/', serverOrigin)
    const route = routes.find((item) => item.path === url.pathname && item.methods.includes(req.method))
    if (!route) { res.writeHead(404); res.end(); return }
    if (req.headers.cookie !== 'session=ok') {
      res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } })); return
    }
    const requestHeaders = new Headers()
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) requestHeaders.set(name, Array.isArray(value) ? value.join(', ') : value)
    }
    const init = { method: req.method, headers: requestHeaders }
    if (req.method !== 'GET' && req.method !== 'HEAD') { init.body = Readable.toWeb(req); init.duplex = 'half' }
    const result = await route.fetch(new Request(serverOrigin + req.url, init), { signal: new AbortController().signal })
    res.writeHead(result.status, Object.fromEntries(result.headers))
    res.end(Buffer.from(await result.arrayBuffer()))
  })
  await new Promise((resolve) => nodeServer.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + nodeServer.address().port
  serverOrigin = origin
  const headers = { origin, cookie: 'session=ok', 'content-type': 'application/json', connection: 'close' }
  const createAsset = await fetch(origin + '/api/__dsh_xxj_design/create-view.js', { headers: { cookie: 'session=ok' } })
  assert.equal(createAsset.status, 200)
  assert.match(await createAsset.text(), /renderCreateScreen/)
  const deniedCreate = await fetch(origin + '/api/__dsh_xxj_design/api?method=tasks.create', { headers: { origin, cookie: 'session=ok' } })
  assert.equal(deniedCreate.status, 405)
  const unauthorizedCreate = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ method: 'tasks.create', input: {} }) })
  assert.equal(unauthorizedCreate.status, 401)
  const sourceBytes = await sharp({ create: { width: 16, height: 12, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
  const created = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers, body: JSON.stringify({ method: 'tasks.create', input: { images: [{ id: 'image-1', dataBase64: sourceBytes.toString('base64') }] } }) })
  assert.equal(created.status, 200, await created.clone().text())
  const createdBody = await created.json()
  assert.equal(createdBody.ok, true, JSON.stringify(createdBody))
  assert.equal(createdBody.result.status, 'created')
  assert.equal(createdBody.result.task.phase, 'intake')
  assert.equal(createdBody.result.task.sourceImageCount, 1)
  const taskId = createdBody.result.task.taskId
  const list = await (await fetch(origin + '/api/__dsh_xxj_design/api?method=tasks.list', { headers: { origin, cookie: 'session=ok' } })).json()
  assert.equal(list.result.total, 1)
  assert.equal(list.result.tasks[0].taskId, taskId)
  const detailResponse = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers, body: JSON.stringify({ method: 'tasks.detail', input: { taskId } }) })
  const detail = (await detailResponse.json()).result
  assert.equal(detail.sourceImages[0].width, 16)
  assert.equal(detail.sourceImages[0].height, 12)
  const mediaId = detail.sourceImages[0].media.mediaId
  const media = await fetch(origin + '/api/__dsh_xxj_design/media?taskId=' + encodeURIComponent(taskId) + '&mediaId=' + encodeURIComponent(mediaId), { headers: { cookie: 'session=ok' } })
  assert.equal(media.status, 200)
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), sourceBytes)
  const oversized = await fetch(origin + '/api/__dsh_xxj_design/api', { method: 'POST', headers, body: Buffer.alloc(GUI_TASK_UPLOAD_MAX_BODY_BYTES + 1) })
  assert.equal(oversized.status, 413)
  await gui.dispose()
})
