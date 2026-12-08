import test from 'node:test'
import assert from 'node:assert/strict'

const nodes = new Map([
  ['#notice', { hidden: true, textContent: '', className: 'notice' }],
  ['#panel', { innerHTML: '' }],
  ['#pageTitle', { textContent: '' }],
  ['#pageSub', { textContent: '' }],
  ['#modeText', { textContent: '' }],
  ['#connection', { textContent: '' }],
  ['#nav', { innerHTML: '' }],
  ['#tabs', { innerHTML: '', hidden: false }],
  ['#layout', { classList: { toggle() {} } }],
  ['#refreshTasks', { addEventListener() {} }],
])
let clickHandler
globalThis.document = {
  addEventListener(type, handler) { if (type === 'click') clickHandler = handler },
  querySelector(selector) { return nodes.get(selector) || null },
  querySelectorAll() { return [] },
}
globalThis.__XXJ_GUI_AUTOBOOT__ = false

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
function success(result) { return { json: async () => ({ ok: true, result }) } }
function detail(taskId) {
  return { task: { taskId, revision: 1, phase: 'completed', updatedAt: '2026-12-03T00:00:00.000Z' }, sourceImages: [], products: [], assets: [], delivery: null, review: null, package: { available: false } }
}

test('detail screen ignores an older response after another task is selected', async () => {
  const older = deferred(), newer = deferred()
  let call = 0
  globalThis.fetch = () => [older.promise, newer.promise][call++]
  const app = await import('../client/app.js?detail-race')
  clickHandler({ target: { closest: (selector) => selector === '[data-screen]' ? { dataset: { screen: 'compare' } } : null } })
  const first = app.selectTask('agent_task_' + '1'.repeat(24))
  assert.match(nodes.get('#panel').innerHTML, /正在读取任务详情/)
  const second = app.selectTask('agent_task_' + '2'.repeat(24))
  newer.resolve(success(detail('agent_task_' + '2'.repeat(24))))
  await second
  older.resolve(success(detail('agent_task_' + '1'.repeat(24))))
  await first
  assert.match(nodes.get('#panel').innerHTML, /agent_task_222222222222222222222222/)
  assert.doesNotMatch(nodes.get('#panel').innerHTML, /agent_task_111111111111111111111111/)
})
