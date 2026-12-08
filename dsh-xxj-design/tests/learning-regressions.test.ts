import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { AssetSpec, GenerationResult, ReviewReport, StructuredPrompt } from '../src/core/types.ts'
import { openLearningStore, type LearningStore } from '../src/learning/store.ts'
import { recordDirectionChoice, recordPipelineLearning } from '../src/learning/service.ts'

function withStore(run: (store: LearningStore, dataDir: string) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-learning-regression-'))
  const store = openLearningStore({ dataDir })
  try { run(store, dataDir) } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

function query<T>(store: LearningStore, sql: string, ...params: string[]): T {
  const db = new DatabaseSync(store.databasePath)
  try { return db.prepare(sql).get(...params) as T } finally { db.close() }
}

function all<T>(store: LearningStore, sql: string): T[] {
  const db = new DatabaseSync(store.databasePath)
  try { return (db.prepare(sql).all() as T[]).map(row => ({ ...row })) } finally { db.close() }
}

const generationInput = {
  productId: 'product-1', assetId: 'asset-1', providerId: 'sharp', promptRunId: 'prompt-1',
  seed: 7, status: 'completed' as const, usage: { attempts: 1, successes: 1, cloudCalls: 0 },
}

test('direction choices and feedback write idempotent, attributable appearance rows', () => withStore(store => {
  store.recordGenerationRun({ id: 'generation-1', ...generationInput })
  const direction = { id: 'direction-1', productId: 'product-1', candidateId: 'warm', selected: true, feedback: 'keep' }
  store.recordDirectionChoice(direction)
  store.recordDirectionChoice({ ...direction, selected: false, feedback: 'changed' })
  const feedback = { id: 'feedback-1', assetId: 'asset-1', styleId: 'warm', outcome: 'accepted' as const, note: 'matches photo' }
  store.recordStyleFeedback(feedback)
  store.recordStyleFeedback({ ...feedback, outcome: 'rejected' })
  assert.equal(store.getLearningSummary().appearanceEntries, 2)
  assert.deepEqual(all<{ product_id: string; direction_id: string; choice: string; reason: string }>(store,
    'SELECT product_id, direction_id, choice, reason FROM appearance_ledger ORDER BY id'), [
      { product_id: 'product-1', direction_id: 'warm', choice: 'selected', reason: 'keep' },
      { product_id: 'product-1', direction_id: 'warm', choice: 'selected', reason: 'matches photo' },
    ])
  const pref = query<{ weight: number }>(store, "SELECT weight FROM design_preferences WHERE scope = 'global' AND key = 'style_direction' AND value = 'warm'")
  assert.equal(pref.weight, 1)
}))

test('all feedback outcomes map to appearance choices and omitted IDs are retry-stable', () => withStore(store => {
  const accepted = { assetId: 'a', styleId: 'minimal', outcome: 'accepted' as const, productId: 'p' }
  const first = store.recordStyleFeedback(accepted)
  assert.deepEqual(store.recordStyleFeedback(accepted), first)
  store.recordStyleFeedback({ assetId: 'b', styleId: 'minimal', outcome: 'rejected', productId: 'p' })
  store.recordStyleFeedback({ assetId: 'c', styleId: 'minimal', outcome: 'needs-work', productId: 'p' })
  assert.equal(store.getLearningSummary().styleFeedback, 3)
  assert.equal(store.getLearningSummary().appearanceEntries, 3)
  assert.deepEqual(all<{ choice: string }>(store, 'SELECT choice FROM appearance_ledger ORDER BY choice').map(row => row.choice),
    ['rejected', 'selected', 'shortlisted'])
  assert.equal(query<{ weight: number }>(store, "SELECT weight FROM design_preferences WHERE value = 'minimal'").weight, -0.25)
}))

test('selected direction insertion, ledger write and first weighting roll back together', () => withStore(store => {
  const db = new DatabaseSync(store.databasePath)
  try {
    db.exec("CREATE TRIGGER fail_appearance BEFORE INSERT ON appearance_ledger BEGIN SELECT RAISE(ABORT, 'ledger unavailable'); END")
    assert.throws(() => recordDirectionChoice(store, {
      id: 'atomic-direction', productId: 'p', candidateId: 'warm', selected: true,
    }), /ledger unavailable/)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_appearance')
    db.close()
  }
  assert.equal(store.getLearningSummary().directionChoices, 0)
  assert.equal(store.getLearningSummary().appearanceEntries, 0)
  assert.equal(store.getLearningSummary().preferences, 0)
  recordDirectionChoice(store, { id: 'atomic-direction', productId: 'p', candidateId: 'warm', selected: true })
  assert.equal(store.getLearningSummary().directionChoices, 1)
  assert.equal(store.getLearningSummary().appearanceEntries, 1)
  assert.equal(store.getStylePlanningContext().preferredStyleDirectionId, 'warm')
  assert.equal(query<{ weight: number }>(store, "SELECT weight FROM design_preferences WHERE value = 'warm'").weight, 1)
}))

test('pipeline generation status changes reuse one stable generation row', () => withStore(store => {
  const asset: AssetSpec = {
    id: 'asset-main', kind: 'main', role: 'main-square', salesTask: 'identify', width: 100, height: 100,
    sourceImageId: 'source-1', requiredFacts: [], styleDirectionId: 'sharp-clean-editorial', priority: 0,
  }
  const prompt: StructuredPrompt = {
    positivePrompt: 'product', negativePrompt: 'distortion', subjectLocks: ['product'], sceneBrief: 'clean',
    lightingBrief: 'soft', compositionBrief: 'center', colorBrief: 'natural', controlHints: [],
    textExclusion: ['text'], uncertaintyFlags: [], workflowRoute: 'sharp-layout', confidence: 0.9,
    reasoningSummary: 'facts first',
  }
  const baseGeneration: GenerationResult = {
    assetId: asset.id, providerId: 'sharp', outputPaths: ['/tmp/main.png'], editableLayers: [],
    usage: { attempts: 1, successes: 0, cloudCalls: 0 }, warnings: [],
    provenance: { inputHashes: ['b'.repeat(64)], promptVersion: 'v1', createdAt: '2026-12-01T00:00:00.000Z' },
  }
  const review: ReviewReport = { status: 'passed', issues: [], checkedAt: '2026-12-01T00:00:00.000Z', reviewer: 'local-rules' }
  const failedAttempt = {
    productId: 'product-1', assetId: asset.id, providerId: 'sharp', attemptNumber: 1, status: 'failed' as const,
    usage: { attempts: 1, successes: 0, cloudCalls: 1, tokens: 17 }, error: { code: 'TRANSIENT_PROVIDER_ERROR' },
  }
  const input = {
    store, productId: 'product-1', categoryId: 'necklace', assets: [asset], prompts: [prompt],
    generations: [baseGeneration], generationAttempts: [failedAttempt], reviews: [review], sourceHash: 'b'.repeat(64), createdAt: '2026-12-01T00:00:00.000Z',
  }
  recordPipelineLearning(input)
  const failedId = query<{ id: string }>(store, 'SELECT id FROM generation_runs').id
  recordPipelineLearning({ ...input, generations: [{ ...baseGeneration, usage: { attempts: 1, successes: 1, cloudCalls: 0 } }] })
  assert.equal(store.getLearningSummary().generationRuns, 1)
  assert.equal(query<{ id: string; status: string }>(store, 'SELECT id, status FROM generation_runs').id, failedId)
  assert.equal(query<{ status: string }>(store, 'SELECT status FROM generation_runs').status, 'completed')
  assert.equal(store.getLearningSummary().events, 2)
  const attempts = all<{ usage_json: string; status: string }>(store, 'SELECT usage_json, status FROM generation_attempts')
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0]?.status, 'failed')
  assert.deepEqual(JSON.parse(attempts[0]!.usage_json), failedAttempt.usage)
}))

function runChild(dataDir: string): Promise<void> {
  const storeUrl = pathToFileURL(resolve('src/learning/store.ts')).href
  const serviceUrl = pathToFileURL(resolve('src/learning/service.ts')).href
  const source = [
    'import { openLearningStore } from ' + JSON.stringify(storeUrl),
    'import { recordDirectionChoice, recordStyleFeedback } from ' + JSON.stringify(serviceUrl),
    'const store = openLearningStore({ dataDir: ' + JSON.stringify(dataDir) + ' })',
    'for (let i = 0; i < 3; i++) {',
    '  recordDirectionChoice(store, { id: "shared-choice", productId: "p", candidateId: "warm", selected: true, categoryId: "necklace" })',
    '  recordStyleFeedback(store, { id: "shared-feedback", productId: "p", assetId: "a", styleId: "warm", outcome: "accepted", categoryId: "necklace" })',
    '}',
    'store.close()',
  ].join(';')
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source], {
      cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('child process timed out: ' + stderr)) }, 30000)
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) resolvePromise()
      else reject(new Error('child exited ' + code + ': ' + stderr))
    })
  })
}

test('cross-process duplicate choices and feedback count and write the ledger only once', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-learning-concurrent-'))
  const seed = openLearningStore({ dataDir })
  seed.close()
  try {
    await Promise.all(Array.from({ length: 8 }, () => runChild(dataDir)))
    const store = openLearningStore({ dataDir })
    try {
      assert.equal(store.getLearningSummary().directionChoices, 1)
      assert.equal(store.getLearningSummary().styleFeedback, 1)
      assert.equal(store.getLearningSummary().appearanceEntries, 2)
      assert.equal(query<{ weight: number }>(store, "SELECT weight FROM design_preferences WHERE scope = 'category:necklace' AND value = 'warm'").weight, 2)
    } finally { store.close() }
  } finally { rmSync(dataDir, { recursive: true, force: true }) }
})
