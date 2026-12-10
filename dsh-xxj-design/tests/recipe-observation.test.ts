import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import * as recipeObservationModule from '../src/learning/recipeObservation.ts'
import { recordRecipeObservation } from '../src/learning/recipeObservation.ts'
import { buildRecipeObservations } from '../src/learning/recipeObservationTask.ts'
import { openLearningStore } from '../src/learning/store.ts'
import type { AgentTaskState } from '../src/agent/interaction.ts'

const hex = (character: string): string => character.repeat(64)

const INPUT = {
  observationId: 'recipe_obs_' + 'a'.repeat(24),
  taskId: 'agent_task_' + 'b'.repeat(24),
  recordedAt: '2026-12-10T00:00:00.000Z',
  categoryId: 'standard',
  moduleIds: ['product-detail'],
  styleId: 'warm-editorial',
  styleVersion: 1,
  directionId: 'warm-editorial',
  providerId: 'comfyui',
  workflowId: 'product-scene-variants-v2',
  workflowHash: hex('c'),
  source: 'ai' as const,
  model: 'juggernautXL_v9_rpd2.safetensors',
  seed: 7,
  promptHash: hex('d'),
  promptVersion: 'prompt-v5',
  copyHash: hex('e'),
  outcome: 'passed' as const,
  reviewStatus: 'passed' as const,
  scores: { productFidelity: 90, brandFit: 80 },
  assetHashes: [hex('f')],
  reliability: 'verified' as const,
}

function fakeStore() {
  const calls: unknown[] = []
  return {
    calls,
    store: { recordRecipeObservation: (input: unknown) => { calls.push(input) } } as never,
  }
}

test('the write-only module exposes exactly one runtime function', () => {
  assert.deepEqual(Object.keys(recipeObservationModule), ['recordRecipeObservation'])
  assert.equal(typeof recipeObservationModule.recordRecipeObservation, 'function')
})

test('recordRecipeObservation validates input and fails closed on free-text fields', () => {
  const { calls, store } = fakeStore()
  recordRecipeObservation(store, INPUT)
  assert.equal(calls.length, 1)
  assert.throws(() => recordRecipeObservation(store, { ...INPUT, categoryId: '   ' }), /categoryId/i)
  assert.throws(() => recordRecipeObservation(store, { ...INPUT, salesCopy: '不应写入的文案' }), /Unrecognized key|strict/i)
  assert.throws(() => recordRecipeObservation(store, { ...INPUT, productFacts: [{ key: 'material', value: '布面' }] }), /Unrecognized key|strict/i)
  assert.equal(calls.length, 1)
})

test('the learning store persists one row and retries are idempotent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-recipe-observation-'))
  const databasePath = join(directory, 'learning.sqlite')
  const store = openLearningStore({ databasePath })
  try {
    recordRecipeObservation(store, INPUT)
    recordRecipeObservation(store, INPUT)
  } finally {
    store.close()
  }
  const database = new DatabaseSync(databasePath)
  try {
    const rows = database.prepare('SELECT * FROM recipe_observations').all() as Array<Record<string, unknown>>
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.observation_id, INPUT.observationId)
    assert.equal(rows[0]!.category_id, 'standard')
    assert.equal(rows[0]!.module_ids, '["product-detail"]')
    assert.equal(rows[0]!.source, 'ai')
    assert.equal(rows[0]!.reliability, 'verified')
    assert.equal(rows[0]!.scores, '{"productFidelity":90,"brandFit":80}')
    const columns = (database.prepare('PRAGMA table_info(recipe_observations)').all() as Array<{ name: string }>).map((column) => column.name)
    for (const forbidden of ['product_facts', 'user_answers', 'copy_text', 'prompt_text', 'source_path', 'model_reply']) {
      assert.equal(columns.includes(forbidden), false, 'no free-text column: ' + forbidden)
    }
  } finally {
    database.close()
    await rm(directory, { recursive: true, force: true })
  }
})

function completedState(overrides: Record<string, unknown> = {}): AgentTaskState {
  const assetHash = hex('f')
  return {
    taskId: 'agent_task_' + 'b'.repeat(24),
    phase: 'completed',
    categoryProfile: { categoryId: 'standard' },
    delivery: {
      products: [{
        productId: 'product-1',
        copy: {
          selectedTitleCandidateId: 'title-1',
          selectedSellingPointCandidateIds: ['sp-1'],
          strategy: {
            titleCandidates: [{ id: 'title-1', text: '商品标题' }],
            sellingPointCandidates: [{ id: 'sp-1', body: '卖点正文' }],
          },
        },
        imagePlan: {
          items: [{
            id: 'asset-1',
            role: 'detail-story',
            moduleId: 'usage-scene',
            styleDirectionId: 'warm-editorial',
            directionId: 'warm-editorial',
          }],
        },
      }],
    },
    productionRun: {
      attempt: 2,
      execution: {
        mode: 'local',
        primaryProvider: 'comfyui',
        routes: [{
          assetId: 'asset-1',
          assetHash,
          providerId: 'comfyui',
          attempts: ['comfyui'],
          fallbackUsed: false,
          cloudCalls: 0,
          model: 'juggernautXL_v9_rpd2.safetensors',
          workflowId: 'product-scene-variants-v2',
          workflowHash: hex('c'),
          promptHash: hex('d'),
          promptVersion: 'prompt-v5',
          promptSource: 'ai',
          seed: 9,
        }],
      },
    },
    assets: [{ assetId: 'asset-1', hash: assetHash, role: 'detail-story' }],
    review: {
      status: 'passed',
      assetReports: [{ assetId: 'asset-1', status: 'passed', issues: [], checkedAt: '2026-12-10T00:00:00.000Z', reviewer: 'local-rules' }],
    },
    selectedDirections: {
      'product-1': { scores: { productFidelity: 90, brandFit: 80, platformReadability: 85, composition: 88, differentiation: 75 } },
    },
    ...overrides,
  } as unknown as AgentTaskState
}

test('terminal state produces one observation with provenance and no free text', () => {
  const observations = buildRecipeObservations(completedState(), '2026-12-10T00:00:00.000Z')
  assert.equal(observations.length, 1)
  const observation = observations[0]!
  assert.equal(observation.taskId, 'agent_task_' + 'b'.repeat(24))
  assert.equal(observation.recordedAt, '2026-12-10T00:00:00.000Z')
  assert.equal(observation.categoryId, 'standard')
  assert.deepEqual(observation.moduleIds, ['usage-scene'])
  assert.equal(observation.styleId, 'warm-editorial')
  assert.equal(observation.styleVersion, 1)
  assert.equal(observation.directionId, 'warm-editorial')
  assert.equal(observation.providerId, 'comfyui')
  assert.equal(observation.workflowId, 'product-scene-variants-v2')
  assert.equal(observation.workflowHash, hex('c'))
  assert.equal(observation.promptHash, hex('d'))
  assert.equal(observation.promptVersion, 'prompt-v5')
  assert.equal(observation.source, 'ai')
  assert.equal(observation.model, 'juggernautXL_v9_rpd2.safetensors')
  assert.equal(observation.seed, 9)
  assert.equal(observation.outcome, 'passed')
  assert.equal(observation.reviewStatus, 'passed')
  assert.equal(observation.reliability, 'verified')
  assert.equal(observation.copyHash?.length, 64)
  assert.deepEqual(observation.assetHashes, [hex('f')])
  const serialized = JSON.stringify(observation)
  for (const forbidden of ['商品标题', '卖点正文', '布面', 'SOURCE_PATH_MARKER', 'PROMPT_TEXT_MARKER']) {
    assert.equal(serialized.includes(forbidden), false, 'observation must not contain: ' + forbidden)
  }
})

test('non-terminal or incomplete provenance is skipped instead of fabricated', () => {
  assert.deepEqual(buildRecipeObservations(completedState({ phase: 'review' })), [])
  assert.deepEqual(buildRecipeObservations(completedState({ productionRun: undefined })), [])
  const incomplete = completedState()
  const route = incomplete.productionRun!.execution!.routes[0]!
  delete (route as { workflowHash?: string }).workflowHash
  assert.deepEqual(buildRecipeObservations(incomplete), [])
  const noModel = completedState()
  delete (noModel.productionRun!.execution!.routes[0] as { model?: string }).model
  assert.deepEqual(buildRecipeObservations(noModel), [])
})
