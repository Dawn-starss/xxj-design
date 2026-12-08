import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { DatabaseSync } from 'node:sqlite'
import { runSharpPipeline, type SharpPipelineInput } from '../src/agent/orchestrator.ts'
import { directionChoiceFor } from './helpers/pipeline.ts'
import { SharpProvider } from '../src/providers/sharpProvider.ts'
import { ProviderGenerationError } from '../src/providers/generationError.ts'
import type { GenerationRequest, GenerationResult, ImageProvider, ProviderCapabilities } from '../src/core/types.ts'

class OfflineProvider implements ImageProvider {
  readonly id = 'offline-batch-provider'
  readonly capabilities: ProviderCapabilities
  active = 0
  maxActive = 0
  calls: string[] = []
  private callSequence = 0
  private readonly delegate: SharpProvider

  constructor(outputDir: string, private readonly failCall?: number) {
    this.delegate = new SharpProvider({ outputDir })
    this.capabilities = { ...this.delegate.capabilities, maxBatch: 4, localOnly: false }
  }

  async healthcheck() { return { ok: true } }
  async generate(request: GenerationRequest): Promise<GenerationResult> {
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    this.calls.push(request.assetSpec.id)
    const callNumber = ++this.callSequence
    try {
      await new Promise((resolve) => setTimeout(resolve, request.assetSpec.id.endsWith('-1') ? 20 : 2))
      if (callNumber === this.failCall) {
        throw new ProviderGenerationError('offline batch failure', { attempts: 2, cloudCalls: 1 })
      }
      const result = await this.delegate.generate({ ...request, providerId: 'sharp' }, {})
      return { ...result, providerId: this.id, usage: { ...result.usage, cloudCalls: request.budget.allowCloud ? 1 : 0 } }
    } finally {
      this.active -= 1
    }
  }
}

async function withFixture(run: (directory: string, imagePath: string, directionChoice: NonNullable<SharpPipelineInput['directionChoice']>) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-batch-pipeline-'))
  try {
    const imagePath = join(directory, 'bag.png')
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#e8ddcf"/><path d="M250 470 L650 470 L700 980 L200 980 Z" fill="#8b5e3c"/><path d="M330 470 C330 220 570 220 570 470" fill="none" stroke="#5d4037" stroke-width="28"/></svg>'
    await sharp(Buffer.from(svg)).png().toFile(imagePath)
    const directionChoice = await directionChoiceFor(imagePath, 'bag')
    await run(directory, imagePath, directionChoice)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function input(imagePath: string, outputDir: string, provider: ImageProvider, databasePath: string, directionChoice: NonNullable<SharpPipelineInput['directionChoice']>) {
  return {
    imagePath, outputDir, categoryId: 'bag', directionChoice, mainCount: 3, detailCount: 0,
    includeWhiteBackground: false, databasePath, provider,
    allowCloud: true, maxCloudCalls: 3, allowUpload: true,
  }
}

function attempts(databasePath: string) {
  const database = new DatabaseSync(databasePath)
  try {
    return database.prepare('SELECT asset_id, status, usage_json FROM generation_attempts ORDER BY rowid').all() as Array<{ asset_id: string; status: string; usage_json: string }>
  } finally {
    database.close()
  }
}

function counts(databasePath: string) {
  const database = new DatabaseSync(databasePath)
  try {
    const prompts = database.prepare('SELECT COUNT(*) AS count FROM prompt_runs').get() as { count: number }
    const audits = database.prepare("SELECT COUNT(*) AS count FROM prompt_runs WHERE audit_json IS NOT NULL").get() as { count: number }
    return { prompts: prompts.count, audits: audits.count }
  } finally {
    database.close()
  }
}

test('batch pipeline bounds concurrency, preserves asset order, and persists every attempt', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const outputDir = join(directory, 'out')
    const databasePath = join(directory, 'learning.db')
    const provider = new OfflineProvider(outputDir)
    const result = await runSharpPipeline({
      ...input(imagePath, outputDir, provider, databasePath, directionChoice),
      batchGeneration: { concurrency: 2 },
    })
    assert.equal(provider.maxActive, 2)
    assert.equal(provider.calls.length, 3)
    assert.deepEqual(result.generations.map((item) => item.assetId), result.assets.map((item) => item.id))
    assert.equal(result.prompts.length, result.assets.length)
    assert.deepEqual(result.promptAudits.map((item) => item.assetId), result.assets.map((item) => item.id))
    assert.deepEqual(result.usage, { attempts: 3, successes: 3, cloudCalls: 3, providerCalls: 3 })
    assert.deepEqual(attempts(databasePath).map((item) => item.status), ['completed', 'completed', 'completed'])
    assert.deepEqual(counts(databasePath), { prompts: 3, audits: 3 })
  })
})

test('batch stopOnError persists the failed usage-bearing attempt and rejects explicitly', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const outputDir = join(directory, 'out')
    const databasePath = join(directory, 'learning.db')
    const provider = new OfflineProvider(outputDir, 2)
    await assert.rejects(runSharpPipeline({
      ...input(imagePath, outputDir, provider, databasePath, directionChoice),
      batchGeneration: { concurrency: 1, stopOnError: true },
    }), /Batch generation failed: .*offline batch failure/)
    assert.equal(provider.calls.length, 2)
    const records = attempts(databasePath)
    assert.deepEqual(records.map((item) => item.status), ['completed', 'failed'])
    assert.deepEqual(JSON.parse(records[1]?.usage_json ?? '{}'), { attempts: 2, successes: 0, cloudCalls: 1 })
    assert.deepEqual(counts(databasePath), { prompts: 3, audits: 3 })
  })
})

test('batch without stopOnError processes later assets but still rejects failures', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const outputDir = join(directory, 'out')
    const databasePath = join(directory, 'learning.db')
    const provider = new OfflineProvider(outputDir, 2)
    await assert.rejects(runSharpPipeline({
      ...input(imagePath, outputDir, provider, databasePath, directionChoice),
      batchGeneration: { concurrency: 2, stopOnError: false },
    }), /Batch generation failed/)
    assert.equal(provider.calls.length, 3)
    assert.deepEqual(attempts(databasePath).map((item) => item.status), ['completed', 'failed', 'completed'])
  })
})

test('batch enforces the shared cloud budget and records the unstarted failure', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const outputDir = join(directory, 'out')
    const databasePath = join(directory, 'learning.db')
    const provider = new OfflineProvider(outputDir)
    await assert.rejects(runSharpPipeline({
      ...input(imagePath, outputDir, provider, databasePath, directionChoice),
      maxCloudCalls: 2,
      batchGeneration: { concurrency: 1 },
    }), /Batch generation failed: .*Batch cloud budget exhausted/)
    assert.equal(provider.calls.length, 2)
    const records = attempts(databasePath)
    assert.deepEqual(records.map((item) => item.status), ['completed', 'completed', 'failed'])
    assert.deepEqual(JSON.parse(records[2]?.usage_json ?? '{}'), { attempts: 0, successes: 0, cloudCalls: 0 })
    assert.equal(records.reduce((total, item) => total + JSON.parse(item.usage_json).cloudCalls, 0), 2)
  })
})

test('a prompt adapter disables batching even when revisions are zero', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const outputDir = join(directory, 'adapter-out')
    const provider = new OfflineProvider(outputDir)
    let adapterCalls = 0
    await runSharpPipeline({
      ...input(imagePath, outputDir, provider, join(directory, 'adapter.db'), directionChoice),
      maxPromptRevisions: 0,
      promptAdapter: {
        id: 'offline-adapter',
        async build() {
          adapterCalls += 1
          throw new Error('offline adapter unavailable')
        },
      },
      batchGeneration: { concurrency: 3 },
    })
    assert.equal(adapterCalls, 3)
    assert.equal(provider.maxActive, 1)
  })
})

test('default pipeline remains serial and revision requests bypass batching', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const outputDir = join(directory, 'serial-out')
    const serialProvider = new OfflineProvider(outputDir)
    const serial = await runSharpPipeline(input(imagePath, outputDir, serialProvider, join(directory, 'serial.db'), directionChoice))
    assert.equal(serialProvider.maxActive, 1)
    assert.equal(serial.usage.providerCalls, 3)

    const revisionDir = join(directory, 'revision-out')
    const revisionProvider = new OfflineProvider(revisionDir)
    await runSharpPipeline({
      ...input(imagePath, revisionDir, revisionProvider, join(directory, 'revision.db'), directionChoice),
      maxPromptRevisions: 1,
      batchGeneration: { concurrency: 3 },
    })
    assert.equal(revisionProvider.maxActive, 1)
  })
})
