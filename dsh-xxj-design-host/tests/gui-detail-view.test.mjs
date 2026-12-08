import test from 'node:test'
import assert from 'node:assert/strict'
import { renderDetailScreen } from '../client/detail-view.js'

const task = { taskId: 'agent_task_' + 'b'.repeat(24), revision: 2, phase: 'completed', updatedAt: '2026-12-03T00:00:00.000Z' }
const media = { mediaId: 'media_' + 'c'.repeat(24), key: '<img src=x onerror=alert(1)>', width: 8, height: 8 }
const detail = {
  task,
  sourceImages: [{ id: 'source-1', media }],
  products: [{ productId: 'product-1', group: { id: 'group-1', status: 'analyzed' }, selectedDirection: { candidateId: 'candidate-1', selectionMethod: 'auto', totalScore: 90 }, directions: [{ id: 'candidate-1', directionId: 'soft', name: '<script>alert(1)</script>', status: 'selected', selected: true, rationale: 'safe', palette: ['#FFFFFF'], sample: { scores: { productFidelity: 90 }, media } }] }],
  assets: [], delivery: null, review: null, package: { available: false },
}

test('detail view escapes task content and uses authenticated media URLs', () => {
  const html = renderDetailScreen({ detail, screen: 'compare', activeTaskId: task.taskId, loading: false, error: '', tasks: [task] })
  assert.match(html, /方向对比/)
  assert.match(html, /只读视图/)
  assert.match(html, /\/api\/__dsh_xxj_design\/media\?taskId=/)
  assert.match(html, /&amp;mediaId=/)
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/)
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.match(html, /productFidelity/)
})

test('detail view shows explicit loading and failure states without stale detail', () => {
  const loading = renderDetailScreen({ detail, screen: 'review', activeTaskId: task.taskId, loading: true, error: '', tasks: [task] })
  assert.match(loading, /正在读取任务详情/)
  assert.doesNotMatch(loading, /已生成资产|暂无交付计划/)
  const failed = renderDetailScreen({ detail, screen: 'review', activeTaskId: task.taskId, loading: false, error: '<bad>', tasks: [task] })
  assert.match(failed, /任务详情读取失败/)
  assert.match(failed, /&lt;bad&gt;/)
  assert.doesNotMatch(failed, /<bad>/)
})

test('detail view asks for a verified task when none is selected', () => {
  const html = renderDetailScreen({ detail: null, screen: 'compare', activeTaskId: '', loading: false, error: '', tasks: [] })
  assert.match(html, /还没有已验证任务/)
  assert.match(html, /不显示本地路径/)
})
