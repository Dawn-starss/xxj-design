import test from 'node:test'
import assert from 'node:assert/strict'

let clickHandler
const nodes = new Map([
  ['#notice', { hidden: true, textContent: '', className: 'notice' }],
  ['#panel', { innerHTML: '', querySelectorAll: () => [] }],
  ['#pageTitle', { textContent: '' }],
  ['#pageSub', { textContent: '' }],
  ['#modeText', { textContent: '' }],
  ['#connection', { textContent: '' }],
  ['#nav', { innerHTML: '' }],
  ['#tabs', { innerHTML: '', hidden: false }],
  ['#layout', { classList: { toggle() {} } }],
  ['#refreshTasks', { addEventListener() {} }],
])
globalThis.document = {
  addEventListener(type, handler) { if (type === 'click') clickHandler = handler },
  querySelector(selector) { return nodes.get(selector) || null },
  querySelectorAll() { return [] },
}
globalThis.__XXJ_GUI_AUTOBOOT__ = false
const { loadTasks } = await import('../client/app.js')

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
function success(result) {
  return { json: async () => ({ ok: true, result }) }
}
function failure(message) {
  return { json: async () => ({ ok: false, error: { message } }) }
}
function task(taskId) {
  return { taskId, phase: 'completed', revision: 1, productCount: 1, sourceImageCount: 1, assetCount: 1, selectedDirectionCount: 1, createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T00:00:00.000Z' }
}
function clickScreen(id) {
  clickHandler({ target: { closest(selector) { return selector === '[data-screen]' ? { dataset: { screen: id } } : null } } })
}
function installControlledFileReader() {
  const readers = []
  globalThis.FileReader = class {
    readAsDataURL(file) { this.file = file; readers.push(this) }
  }
  return { readers, finish(index) { const reader = readers[index]; reader.result = reader.file.dataUrl; reader.onload() } }
}
function imageFile(name, dataUrl = 'data:image/png;base64,AAAA') {
  return { name, size: 4, type: 'image/png', dataUrl }
}

test('task home ignores an older successful response after a newer list is rendered', async () => {
  const older = deferred(), newer = deferred()
  let call = 0
  globalThis.fetch = () => [older.promise, newer.promise][call++]
  const first = loadTasks()
  const second = loadTasks()
  newer.resolve(success({ tasks: [task('new-task')], unreadable: [], limit: 100, offset: 0, total: 1, hasMore: false, unreadableTruncated: false }))
  await second
  older.resolve(success({ tasks: [task('old-task')], unreadable: [], limit: 100, offset: 0, total: 1, hasMore: false, unreadableTruncated: false }))
  await first
  assert.match(nodes.get('#panel').innerHTML, /new-task/)
  assert.doesNotMatch(nodes.get('#panel').innerHTML, /old-task/)
  assert.equal(nodes.get('#notice').hidden, true)
})

test('task home ignores an older error notice after a newer list is rendered', async () => {
  const older = deferred(), newer = deferred()
  let call = 0
  globalThis.fetch = () => [older.promise, newer.promise][call++]
  const first = loadTasks()
  const second = loadTasks()
  newer.resolve(success({ tasks: [task('latest-task')], unreadable: [], limit: 100, offset: 0, total: 1, hasMore: false, unreadableTruncated: false }))
  await second
  older.resolve(failure('stale failure'))
  await first
  assert.match(nodes.get('#panel').innerHTML, /latest-task/)
  assert.equal(nodes.get('#notice').hidden, true)
  assert.equal(nodes.get('#notice').textContent, '')
})

test('task home renders a loading state before the verified list arrives', async () => {
  const pending = deferred()
  globalThis.fetch = () => pending.promise
  const fresh = await import('../client/app.js?loading-state')
  const loading = fresh.loadTasks()
  assert.match(nodes.get('#panel').innerHTML, /正在读取任务/)
  assert.match(nodes.get('#panel').innerHTML, /读取中/)
  pending.resolve(success({ tasks: [], unreadable: [], unreadableTotal: 0, limit: 100, offset: 0, total: 0, hasMore: false, unreadableTruncated: false }))
  await loading
  assert.match(nodes.get('#panel').innerHTML, /还没有已持久化任务/)
  assert.doesNotMatch(nodes.get('#panel').innerHTML, /正在读取任务/)
})

test('task home shows verified totals and bounded unreadable diagnostics', async () => {
  globalThis.fetch = async () => success({ tasks: [task('verified-task')], unreadable: [{ taskId: 'broken-task' }], unreadableTotal: 120, limit: 100, offset: 0, total: 150, totalReadable: 150, hasMore: true, unreadableTruncated: true, pageUnreadable: [{ taskId: 'page-broken-task' }], pageUnreadableTotal: 2, pageUnreadableTruncated: true })
  const fresh = await import('../client/app.js?task-meta')
  await fresh.loadTasks()
  assert.match(nodes.get('#panel').innerHTML, /共 150 个任务文件，其中 150 个可枚举候选，本页验证通过 1 个/)
  assert.match(nodes.get('#panel').innerHTML, /还有更多结果/)
  assert.equal(nodes.get('#notice').hidden, false)
  assert.match(nodes.get('#notice').textContent, /120 个任务文件/)
  assert.match(nodes.get('#notice').textContent, /全局诊断列表仅显示前 100 条/)
  assert.match(nodes.get('#notice').textContent, /本页有 2 个任务无法读取/)
  assert.match(nodes.get('#notice').textContent, /本页诊断仅显示前 100 条/)
})

test('task home renders an explicit failure state and notice when the host read fails', async () => {
  globalThis.fetch = async () => failure('任务读取失败：测试错误')
  const fresh = await import('../client/app.js?failure-state')
  await fresh.loadTasks()
  assert.match(nodes.get('#panel').innerHTML, /任务读取失败/)
  assert.equal(nodes.get('#notice').hidden, false)
  assert.match(nodes.get('#notice').textContent, /测试错误/)
})

test('task home boot hides settings tabs on the implemented home screen', async () => {
  globalThis.fetch = async (url, options) => {
    const method = options?.body ? JSON.parse(options.body).method : 'capabilities.get'
    if (method === 'capabilities.get') return { json: async () => ({ ok: true, result: (await import('../client/ui-core.js')).CAPABILITY_MANIFEST }) }
    if (method === 'tasks.list') return success({ tasks: [], unreadable: [], unreadableTotal: 0, limit: 100, offset: 0, total: 0, hasMore: false, unreadableTruncated: false })
    return success({ settings: (await import('../client/ui-core.js')).defaultSettings(), revision: 0, secrets: { cloud: { configured: false } } })
  }
  const fresh = await import('../client/app.js?boot-hidden-tabs')
  await fresh.boot()
  assert.equal(nodes.get('#tabs').hidden, true)
  assert.match(nodes.get('#nav').innerHTML, /任务首页/)
  assert.match(nodes.get('#panel').innerHTML, /还没有已持久化任务/)
})

test('create wizard keeps the newest image selection when file reads finish out of order', async () => {
  const fresh = await import('../client/app.js?create-selection-race')
  clickScreen('wizard')
  const files = installControlledFileReader()
  const first = fresh.selectCreateImages({ target: { files: [imageFile('first.png')] } })
  const second = fresh.selectCreateImages({ target: { files: [imageFile('second.png')] } })
  files.finish(1)
  await second
  files.finish(0)
  await first
  assert.match(nodes.get('#panel').innerHTML, /second\.png/)
  assert.doesNotMatch(nodes.get('#panel').innerHTML, /first\.png/)
})

test('create wizard uploads verified images then refreshes and opens the created task', async () => {
  const fresh = await import('../client/app.js?create-success')
  clickScreen('wizard')
  const files = installControlledFileReader()
  const selection = fresh.selectCreateImages({ target: { files: [imageFile('product.png')] } })
  files.finish(0)
  await selection
  const methods = []
  globalThis.fetch = async (_url, options) => {
    const method = JSON.parse(options.body).method
    methods.push(method)
    if (method === 'tasks.create') return success({ status: 'created', task: { taskId: 'created-task' } })
    if (method === 'tasks.list') return success({ tasks: [task('created-task')], unreadable: [], unreadableTotal: 0, limit: 100, offset: 0, total: 1, totalReadable: 1, totalRecognized: 1, hasMore: false, unreadableTruncated: false, pageUnreadable: [], pageUnreadableTotal: 0, pageUnreadableTruncated: false })
    if (method === 'tasks.detail') return success({ task: { taskId: 'created-task', phase: 'intake', revision: 1, updatedAt: '2026-12-03T00:00:00.000Z' }, sourceImages: [], products: [], assets: [], delivery: null, review: null, package: null })
    throw new Error('unexpected method: ' + method)
  }
  await fresh.createTask()
  assert.deepEqual(methods, ['tasks.create', 'tasks.list', 'tasks.detail'])
  assert.match(nodes.get('#panel').innerHTML, /created-task/)
  assert.match(nodes.get('#panel').innerHTML, /方向对比/)
  assert.equal(nodes.get('#pageTitle').textContent, '方向对比')
  assert.match(nodes.get('#nav').innerHTML, /方向对比/)
  assert.equal(nodes.get('#notice').hidden, false)
  assert.match(nodes.get('#notice').textContent, /任务已创建：created-task/)
})

test('create wizard ignores a stale upload response after the user leaves the screen', async () => {
  const fresh = await import('../client/app.js?create-cancel-race')
  clickScreen('wizard')
  const files = installControlledFileReader()
  const selection = fresh.selectCreateImages({ target: { files: [imageFile('product.png')] } })
  files.finish(0)
  await selection
  const pending = deferred()
  const methods = []
  globalThis.fetch = async (_url, options) => { methods.push(JSON.parse(options.body).method); return pending.promise }
  const creation = fresh.createTask()
  clickScreen('settings')
  pending.resolve(success({ status: 'created', task: { taskId: 'stale-task' } }))
  await creation
  assert.deepEqual(methods, ['tasks.create'])
  assert.equal(nodes.get('#pageTitle').textContent, '设置')
  assert.doesNotMatch(nodes.get('#panel').innerHTML, /stale-task/)
  assert.equal(nodes.get('#notice').hidden, true)
})

test('GUI RPC aborts after eight seconds and reports a localized timeout', async () => {
  const originalFetch = globalThis.fetch, originalSetTimeout = globalThis.setTimeout, originalClearTimeout = globalThis.clearTimeout
  let timeoutMs, triggerTimeout, rejectFetch
  globalThis.setTimeout = (callback, milliseconds) => { triggerTimeout = callback; timeoutMs = milliseconds; return 123 }
  globalThis.clearTimeout = () => {}
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    rejectFetch = reject
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
  })
  try {
    const { rpc } = await import('../client/app.js?timeout-test')
    const pending = rpc('tasks.list', {})
    assert.equal(timeoutMs, 8000)
    triggerTimeout()
    await assert.rejects(pending, /宿主请求超时，请检查插件连接/)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    void rejectFetch
  }
})
