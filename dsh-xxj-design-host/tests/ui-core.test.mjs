import test from 'node:test'
import assert from 'node:assert/strict'
import { CAPABILITY_MANIFEST, initialState, reducer } from '../client/ui-core.js'

test('UI core advertises only the implemented task home and task list', () => {
  assert.equal(CAPABILITY_MANIFEST.navigation.find((item) => item.id === 'home').availability, 'implemented')
  assert.equal(CAPABILITY_MANIFEST.operations.taskList, 'implemented')
  assert.equal(CAPABILITY_MANIFEST.navigation.find((item) => item.id === 'wizard').availability, 'implemented')
  assert.equal(CAPABILITY_MANIFEST.operations.taskCreation, 'implemented')
  assert.equal(initialState().activeScreen, 'home')
})

test('UI core keeps verified task projections and clears loading on success or failure', () => {
  const result = { tasks: [{ taskId: 'agent_task_' + 'a'.repeat(24), phase: 'production' }], unreadable: [], total: 150, totalReadable: 150, totalRecognized: 150, pageReadable: 1, hasMore: true, unreadableTotal: 120, unreadableTruncated: true, pageUnreadable: [{ taskId: 'page-broken-task' }], pageUnreadableTotal: 1, pageUnreadableTruncated: false }
  const loading = reducer(initialState(), { type: 'tasks-loading' })
  assert.equal(loading.tasksLoading, true)
  const loaded = reducer(loading, { type: 'tasks', result })
  assert.equal(loaded.tasksLoading, false)
  assert.equal(loaded.tasksLoaded, true)
  assert.deepEqual(loaded.tasks, result.tasks)
  assert.deepEqual(loaded.taskListMeta, { total: 150, totalReadable: 150, totalRecognized: 150, pageReadable: 1, hasMore: true, unreadableTotal: 120, unreadableTruncated: true, pageUnreadableTotal: 1, pageUnreadableTruncated: false })
  const reset = reducer(loaded, { type: 'reset' })
  assert.deepEqual(reset.taskListMeta, loaded.taskListMeta)
  const failed = reducer(loading, { type: 'error', message: 'offline' })
  assert.equal(failed.tasksLoading, false)
  assert.equal(failed.tasksLoaded, false)
  assert.equal(failed.error, 'offline')
})

test('UI core tracks image selection, creation progress, success and failure', () => {
  const items = [{ id: 'image-1', name: 'pearl.png', size: 128, type: 'image/png' }]
  const selected = reducer(initialState(), { type: 'create-select', items })
  assert.deepEqual(selected.createItems, items)
  assert.equal(selected.createError, null)
  const loading = reducer(selected, { type: 'create-loading' })
  assert.equal(loading.createLoading, true)
  assert.equal(loading.createError, null)
  const result = reducer(loading, { type: 'create-result' })
  assert.equal(result.createLoading, false)
  assert.deepEqual(result.createItems, [])
  const failed = reducer(loading, { type: 'create-error', message: '上传失败' })
  assert.equal(failed.createLoading, false)
  assert.equal(failed.createError, '上传失败')
  assert.deepEqual(failed.createItems, items)
  const cancelled = reducer(loading, { type: 'create-cancel' })
  assert.equal(cancelled.createLoading, false)
  assert.equal(cancelled.createError, null)
  assert.deepEqual(cancelled.createItems, items)
})
