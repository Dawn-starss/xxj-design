import { createServer } from 'node:http'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Readable } from 'node:stream'
import { FileAgentTaskStateAnchor, FileAgentTaskStateStore } from 'dsh-xxj-design'
import { registerAgentGui } from '../client/gui-server.js'

const directory = resolve(process.env.GUI_E2E_STATE || '.tmp-gui-browser')
const storageKey = 'browser-sidebar-storage-key-with-at-least-32-chars'
const anchor = new FileAgentTaskStateAnchor({ directory })
const taskStore = new FileAgentTaskStateStore({ directory, storageKey, anchor })
const workflowPath = resolve('../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json')
await rm(directory, { recursive: true, force: true })
await mkdir(directory, { recursive: true })
const routes = []
let origin = ''
const credentials = new Map()
const modelCalls = []
const connection = {
  fetch: {
    register(route) {
      routes.push(route)
      return () => { const index = routes.indexOf(route); if (index >= 0) routes.splice(index, 1) }
    },
  },
}
const modelServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  modelCalls.push({ method: req.method, path: url.pathname, authorized: req.headers.authorization === 'Bearer browser-test-secret' })
  await writeFile(resolve(directory, 'model-calls.json'), JSON.stringify(modelCalls, null, 2) + '\n')
  res.writeHead(url.pathname === '/v1/models' ? 200 : 404, { 'content-type': 'application/json' })
  res.end(JSON.stringify(url.pathname === '/v1/models' ? { object: 'list', data: [{ id: 'image-alpha', owned_by: 'local-fixture' }, { id: 'image-beta', owned_by: 'local-fixture' }] } : { error: 'not found' }))
})
const comfyServer = createServer((req, res) => {
  res.writeHead(req.url === '/system_stats' ? 200 : 404, { 'content-type': 'application/json' })
  res.end(JSON.stringify(req.url === '/system_stats' ? { system: { comfyui_version: 'browser-fixture', python_version: '3.12' }, devices: [] } : { error: 'not found' }))
})
await new Promise((done) => modelServer.listen(0, '127.0.0.1', done))
await new Promise((done) => comfyServer.listen(0, '127.0.0.1', done))
const modelOrigin = 'http://127.0.0.1:' + modelServer.address().port
const comfyOrigin = 'http://127.0.0.1:' + comfyServer.address().port
const ctx = { get(name) {
  if (name === 'connection') return connection
  if (name === 'credentials') return {
    async resolve(ref) { return credentials.has(ref) ? { value: credentials.get(ref) } : undefined },
    async set(ref, value) { credentials.set(ref, value) },
    async unset(ref) { credentials.delete(ref) },
  }
} }
const html = await readFile(new URL('../client/gui.html', import.meta.url), 'utf8')
const gui = await registerAgentGui(ctx, { stateDirectory: directory, storageKey, workflowPath }, { html, taskStore })
const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const route = routes.find((item) => item.path === url.pathname && item.methods.includes(req.method))
  if (!route) { res.writeHead(404); res.end(); return }
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
  }
  const init = { method: req.method, headers }
  if (req.method !== 'GET' && req.method !== 'HEAD') { init.body = Readable.toWeb(req); init.duplex = 'half' }
  const result = await route.fetch(new Request(origin + req.url, init), { signal: new AbortController().signal })
  res.writeHead(result.status, Object.fromEntries(result.headers))
  res.end(Buffer.from(await result.arrayBuffer()))
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))
origin = 'http://127.0.0.1:' + server.address().port
await writeFile(resolve(directory, 'endpoints.json'), JSON.stringify({ gui: origin + '/api/__dsh_xxj_design/gui', model: modelOrigin + '/v1', comfy: comfyOrigin, directory }, null, 2) + '\n')
console.log(JSON.stringify({ gui: origin + '/api/__dsh_xxj_design/gui', model: modelOrigin + '/v1', comfy: comfyOrigin, directory }))
let closing = false
async function close() {
  if (closing) return
  closing = true
  await gui.dispose()
  await anchor.close()
  await new Promise((done) => server.close(done))
  await new Promise((done) => modelServer.close(done))
  await new Promise((done) => comfyServer.close(done))
  process.exit(0)
}
process.on('SIGINT', close)
process.on('SIGTERM', close)
