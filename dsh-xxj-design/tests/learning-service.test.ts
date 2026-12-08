import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AssetSpec, GenerationResult, ReviewReport, StructuredPrompt } from '../src/core/types.ts'
import { openLearningStore } from '../src/learning/store.ts'
import {
  getStylePlanningContext,
  recordDirectionChoice,
  recordPipelineLearning,
  recordStyleFeedback,
} from '../src/learning/service.ts'

const categoryId = '饰品/流行首饰/时尚饰品新/项链'
const createdAt = '2026-12-01T07:00:00.000Z'

const asset: AssetSpec = {
  id: 'asset-main',
  kind: 'main',
  role: 'main-square',
  salesTask: '首屏识别商品主体与核心视觉',
  width: 1440,
  height: 1440,
  sourceImageId: 'source-1',
  requiredFacts: ['image.width', 'image.height'],
  styleDirectionId: 'sharp-clean-editorial',
  priority: 0,
}

const prompt: StructuredPrompt = {
  positivePrompt: '保留商品主体，干净 editorial 主图',
  negativePrompt: '不要改变商品颜色与结构',
  subjectLocks: ['商品主体'],
  sceneBrief: '简洁背景',
  lightingBrief: '柔和摄影光',
  compositionBrief: '居中构图',
  colorBrief: '自然色',
  controlHints: ['img2img'],
  textExclusion: ['不要文字'],
  uncertaintyFlags: [],
  workflowRoute: 'sharp-layout',
  confidence: 0.9,
  reasoningSummary: '保持商品识别与事实边界',
}

const generation: GenerationResult = {
  assetId: asset.id,
  providerId: 'sharp',
  outputPaths: ['/tmp/main.png'],
  editableLayers: [],
  usage: { attempts: 1, successes: 1, cloudCalls: 0 },
  warnings: [],
  provenance: { inputHashes: ['b'.repeat(64)], promptVersion: 'v1', createdAt },
}

const review: ReviewReport = {
  status: 'passed',
  issues: [],
  checkedAt: createdAt,
  reviewer: 'local-rules',
}

async function withTemporaryStore(
  run: (store: ReturnType<typeof openLearningStore>, dataDir: string) => void | Promise<void>,
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-xxj-learning-service-'))
  const previousDataDir = process.env.DATA_DIR
  process.env.DATA_DIR = dataDir
  let store: ReturnType<typeof openLearningStore> | undefined
  try {
    store = openLearningStore()
    await run(store, dataDir)
  } finally {
    store?.close()
    if (previousDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previousDataDir
    await rm(dataDir, { recursive: true, force: true })
  }
}

test('recordPipelineLearning records one prompt, generation and two events idempotently', async () => {
  await withTemporaryStore((store, dataDir) => {
    const input = {
      store,
      productId: 'product-1',
      categoryId,
      assets: [asset],
      prompts: [prompt],
      generations: [generation],
      reviews: [review],
      sourceHash: 'b'.repeat(64),
      createdAt,
    }

    const first = recordPipelineLearning(input)
    assert.equal(first.promptRuns, 1)
    assert.equal(first.generationRuns, 1)
    assert.equal(first.events, 2)
    assert.ok(first.databasePath.length > 0)
    assert.ok(first.databasePath.includes(dataDir))

    const second = recordPipelineLearning(input)
    assert.deepEqual(second, first)
  })
})

test('selected category direction is returned by the next planning context', async () => {
  await withTemporaryStore((store) => {
    assert.equal(getStylePlanningContext(store, categoryId).preferredStyleDirectionId, undefined)
    const choice = recordDirectionChoice(store, {
      productId: 'product-1',
      candidateId: 'warm-editorial',
      selected: true,
      categoryId,
    })
    assert.equal(choice.selected, true)
    assert.equal(choice.candidateId, 'warm-editorial')
    const firstPlanning = getStylePlanningContext(store, categoryId)
    assert.equal(firstPlanning.preferredStyleDirectionId, 'warm-editorial')
    recordDirectionChoice(store, {
      id: choice.id,
      productId: 'product-1',
      candidateId: 'warm-editorial',
      selected: true,
      categoryId,
    })
    assert.deepEqual(getStylePlanningContext(store, categoryId), firstPlanning)
    assert.equal(store.getLearningSummary().directionChoices, 1)
    assert.equal(store.getLearningSummary().appearanceEntries, 1)
    assert.equal(getStylePlanningContext(store).preferredStyleDirectionId, undefined)
  })
})

test('rejected style feedback lowers an accepted category style out of preference', async () => {
  await withTemporaryStore((store) => {
    recordStyleFeedback(store, {
      assetId: asset.id,
      styleId: 'warm-editorial',
      outcome: 'accepted',
      categoryId,
    })
    assert.equal(getStylePlanningContext(store, categoryId).preferredStyleDirectionId, 'warm-editorial')

    recordStyleFeedback(store, {
      assetId: asset.id,
      styleId: 'warm-editorial',
      outcome: 'rejected',
      categoryId,
    })
    assert.notEqual(getStylePlanningContext(store, categoryId).preferredStyleDirectionId, 'warm-editorial')
    assert.equal(store.getLearningSummary().appearanceEntries, 2)
  })
})
