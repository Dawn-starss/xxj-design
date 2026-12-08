import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import {
  getPipelineModeContract,
  runSharpPipeline,
  type PipelineInteractionMode,
} from '../src/agent/orchestrator.ts'
import { sha256 } from '../src/core/hash.ts'
import type { ImageProvider } from '../src/core/types.ts'
import { SharpProvider } from '../src/providers/sharpProvider.ts'
import { directionChoiceFor } from './helpers/pipeline.ts'

async function createFixture(path: string): Promise<void> {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#e8ddcf"/><path d="M250 470 L650 470 L700 980 L200 980 Z" fill="#8b5e3c"/><path d="M330 470 C330 220 570 220 570 470" fill="none" stroke="#5d4037" stroke-width="28"/></svg>'
  await sharp(Buffer.from(svg)).png().toFile(path)
}

async function withFixture(run: (directory: string, imagePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-modes-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    await run(directory, imagePath)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('mode contracts expose closable explore, production, and refine behavior', () => {
  assert.deepEqual(getPipelineModeContract('explore'), {
    mode: 'explore',
    requiresDirectionChoice: false,
    generatesAssets: false,
    requiredInputs: ['imagePath', 'outputDir'],
    outputs: ['productFacts', 'salesStrategy', 'directionCandidates'],
  })
  assert.equal(getPipelineModeContract('production').requiresDirectionChoice, true)
  assert.equal(getPipelineModeContract('production').generatesAssets, true)
  assert.deepEqual(getPipelineModeContract('refine').requiredInputs, [
    'imagePath',
    'outputDir',
    'directionChoice.selected=true',
    'refineAssetId',
  ])
  assert.throws(() => getPipelineModeContract('invalid' as PipelineInteractionMode), /mode must be explore, production, or refine/)
})

test('explore returns candidates without invoking a provider or writing generation artifacts', async () => {
  await withFixture(async (directory, imagePath) => {
    const outputDir = join(directory, 'explore-out')
    const delegate = new SharpProvider({ outputDir })
    let providerCalls = 0
    const provider: ImageProvider = {
      id: 'must-not-run',
      capabilities: delegate.capabilities,
      healthcheck: async () => ({ ok: true }),
      generate: async () => {
        providerCalls += 1
        throw new Error('explore must not generate images')
      },
    }
    const result = await runSharpPipeline({
      imagePath,
      outputDir,
      categoryId: 'bag',
      productId: 'mode-product',
      mode: 'explore',
      provider,
      learningEnabled: false,
    })
    assert.equal(result.mode, 'explore')
    assert.equal(result.state, 'awaiting-direction-selection')
    assert.equal(result.awaitingUserSelection, true)
    assert.equal(result.directionSelectionStatus, 'not-selected')
    assert.deepEqual(result.nextActions, ['select-direction', 'rerun-with-mode-production'])
    assert.equal(result.salesStrategy.titleCandidates.length > 0, true)
    assert.equal(result.directionCandidates.candidates.length, 3)
    assert.deepEqual(result.assets, [])
    assert.deepEqual(result.generations, [])
    assert.deepEqual(result.usage, { attempts: 0, successes: 0, cloudCalls: 0, providerCalls: 0 })
    assert.equal(providerCalls, 0)
    assert.deepEqual((await readdir(outputDir)).sort(), ['direction-candidates.json', 'manifest.json', 'sales-strategy.json'])
    const manifest = JSON.parse(await readFile(join(outputDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.mode, 'explore')
    assert.equal(manifest.state, 'awaiting-direction-selection')
    assert.equal(manifest.awaitingUserSelection, true)
    assert.deepEqual(manifest.assets, [])
  })
})

test('explore can record an explicit selected direction without generating assets', async () => {
  await withFixture(async (directory, imagePath) => {
    const directionChoice = await directionChoiceFor(imagePath, 'bag', 'mode-product')
    const result = await runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'explore-selected-out'),
      categoryId: 'bag',
      productId: 'mode-product',
      mode: 'explore',
      directionChoice,
      learningEnabled: false,
    })
    assert.equal(result.state, 'direction-selected')
    assert.equal(result.awaitingUserSelection, false)
    assert.equal(result.directionSelectionStatus, 'selected')
    assert.equal(result.selectedDirection?.id, directionChoice.candidateId)
    assert.deepEqual(result.nextActions, ['rerun-with-mode-production'])
    assert.equal(result.assets.length, 0)
  })
})

test('production and refine reject missing or rejected direction choices, including legacy false', async () => {
  await withFixture(async (directory, imagePath) => {
    const directionChoice = await directionChoiceFor(imagePath, 'bag', 'mode-product')
    const base = {
      imagePath,
      categoryId: 'bag',
      productId: 'mode-product',
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
    }
    await assert.rejects(runSharpPipeline({ ...base, outputDir: join(directory, 'default-out') }), /confirmed direction choice is required/)
    await assert.rejects(runSharpPipeline({
      ...base,
      outputDir: join(directory, 'legacy-out'),
      requireDirectionChoice: false,
    }), /confirmed direction choice is required/)
    await assert.rejects(runSharpPipeline({
      ...base,
      outputDir: join(directory, 'rejected-out'),
      directionChoice: { candidateId: directionChoice.candidateId, selected: false },
    }), /confirmed direction choice is required/)
    await assert.rejects(runSharpPipeline({
      ...base,
      outputDir: join(directory, 'refine-rejected-out'),
      mode: 'refine',
      refineAssetId: 'asset_' + sha256('mode-product:main-square').slice(0, 20),
      directionChoice: { candidateId: directionChoice.candidateId, selected: false },
    }), /confirmed direction choice is required/)
  })
})

test('explicit production remains compatible after a selected direction choice', async () => {
  await withFixture(async (directory, imagePath) => {
    const directionChoice = await directionChoiceFor(imagePath, 'bag', 'mode-product')
    const result = await runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'production-out'),
      categoryId: 'bag',
      productId: 'mode-product',
      mode: 'production',
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
    })
    assert.equal(result.mode, 'production')
    assert.equal(result.state, 'completed')
    assert.equal(result.awaitingUserSelection, false)
    assert.equal(result.directionSelectionStatus, 'selected')
    assert.equal(result.assets.length, 1)
    assert.equal(result.generations.length, 1)
    assert.equal(result.usage.providerCalls, 1)
  })
})

test('refine regenerates exactly the requested deterministic asset and rejects invalid targets', async () => {
  await withFixture(async (directory, imagePath) => {
    const directionChoice = await directionChoiceFor(imagePath, 'bag', 'mode-product')
    const refineAssetId = 'asset_' + sha256('mode-product:main-square').slice(0, 20)
    const base = {
      imagePath,
      outputDir: join(directory, 'refine-out'),
      categoryId: 'bag',
      productId: 'mode-product',
      mode: 'refine' as const,
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
    }
    const result = await runSharpPipeline({ ...base, refineAssetId })
    assert.equal(result.mode, 'refine')
    assert.equal(result.state, 'completed')
    assert.equal(result.refineAssetId, refineAssetId)
    assert.deepEqual(result.assets.map((asset) => asset.id), [refineAssetId])
    assert.equal(result.prompts.length, 1)
    assert.equal(result.generations.length, 1)
    assert.equal(result.reviews.length, 1)
    assert.equal(result.usage.providerCalls, 1)

    await assert.rejects(runSharpPipeline({ ...base, outputDir: join(directory, 'missing-id-out'), refineAssetId: '' }), /refine mode requires refineAssetId/)
    await assert.rejects(runSharpPipeline({ ...base, outputDir: join(directory, 'unknown-id-out'), refineAssetId: 'asset_unknown' }), /refineAssetId does not match a planned asset/)
    await assert.rejects(runSharpPipeline({
      ...base,
      outputDir: join(directory, 'batch-refine-out'),
      refineAssetId,
      batchGeneration: { concurrency: 2 },
    }), /refine mode targets one asset/)
  })
})

test('refineAssetId is rejected outside refine mode', async () => {
  await withFixture(async (directory, imagePath) => {
    const directionChoice = await directionChoiceFor(imagePath, 'bag', 'mode-product')
    await assert.rejects(runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'production-with-refine-id-out'),
      categoryId: 'bag',
      productId: 'mode-product',
      mode: 'production',
      directionChoice,
      refineAssetId: 'asset_' + sha256('mode-product:main-square').slice(0, 20),
      learningEnabled: false,
    }), /refineAssetId is only valid in refine mode/)
  })
})
