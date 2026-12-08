import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { runSharpPipeline } from '../src/agent/orchestrator.ts'
import { analyzeProductImage, toProductFacts } from '../src/product/imageAnalysis.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'
import { openLearningStore } from '../src/learning/store.ts'

async function createFixture(path: string): Promise<void> {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#f5f2ec"/><ellipse cx="400" cy="430" rx="190" ry="250" fill="none" stroke="#b08d57" stroke-width="18"/><circle cx="400" cy="680" r="70" fill="#d4af37"/></svg>'
  await sharp(Buffer.from(svg)).png().toFile(path)
}

test('pipeline learning is idempotent and changes the next product plan', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-learning-pipeline-'))
  try {
    const imagePath = join(directory, 'necklace.png')
    const dataDir = join(directory, 'data')
    await createFixture(imagePath)
    const analysis = await analyzeProductImage({ imagePath, productId: 'product-a' })
    const directionCandidates = buildDirectionCandidates(toProductFacts(analysis, 'product-a'), getCategoryProfile('necklace'))
    const warmDirection = directionCandidates.candidates.find((candidate) => candidate.directionId === 'warm-editorial')
    assert.ok(warmDirection)
    const baseInput = {
      imagePath,
      categoryId: 'necklace',
      dataDir,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      directionChoice: { candidateId: warmDirection.id, selected: true, feedback: '下一次沿用' },
    }
    const first = await runSharpPipeline({ ...baseInput, outputDir: join(directory, 'first-out'), productId: 'product-a' })
    assert.equal(first.assets.length, 1)
    assert.equal(first.assets[0]?.styleDirectionId, 'warm-editorial')
    assert.equal(first.learning.promptRuns, 1)
    assert.equal(first.promptAudits.length, 1)
    assert.equal(first.promptAudits[0]?.source, 'local-rules')
    assert.equal(first.promptAudits[0]?.revision, 1)
    const store = openLearningStore({ databasePath: first.learning.databasePath })
    try {
      const persistedAudit = store.getPromptRun(first.promptAudits[0]!.id)
      assert.ok(persistedAudit)
      assert.equal(persistedAudit.model, first.promptAudits[0]!.model)
      assert.deepEqual(persistedAudit.audit, JSON.parse(JSON.stringify(first.promptAudits[0])))
    } finally {
      store.close()
    }
    assert.equal(first.learning.generationRuns, 1)
    assert.equal(first.learning.directionChoices, 1)
    assert.equal(first.learning.preferences, 1)
    assert.equal(first.usage.cloudCalls, 0)

    const repeated = await runSharpPipeline({ ...baseInput, outputDir: join(directory, 'repeat-out'), productId: 'product-a' })
    assert.equal(repeated.learning.promptRuns, first.learning.promptRuns + 1)
    assert.equal(repeated.learning.generationRuns, first.learning.generationRuns + 1)
    assert.equal(repeated.learning.directionChoices, first.learning.directionChoices)
    assert.equal(repeated.learning.preferences, first.learning.preferences)
    assert.equal(repeated.learning.events, first.learning.events + 2)
    assert.equal(repeated.stylePlanningContext.preferredStyleDirectionId, 'warm-editorial')
    assert.match(repeated.stylePlanningContext.reasons[0] ?? '', /净权重为 1/)

    const secondAnalysis = await analyzeProductImage({ imagePath, productId: 'product-b' })
    const secondDirection = buildDirectionCandidates(toProductFacts(secondAnalysis, 'product-b'), getCategoryProfile('necklace')).candidates.find((candidate) => candidate.directionId === 'warm-editorial')
    assert.ok(secondDirection)
    const second = await runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'second-out'),
      productId: 'product-b',
      categoryId: 'necklace',
      directionChoice: { candidateId: secondDirection.id, selected: true },
      dataDir,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
    })
    assert.equal(second.stylePlanningContext.preferredStyleDirectionId, 'warm-editorial')
    assert.equal(second.assets[0]?.styleDirectionId, 'warm-editorial')
    const learnedHint = warmDirection.positiveHint ?? warmDirection.backgroundGuidance
    assert.ok(second.promptAudits[0]?.prompt.positivePrompt.includes(learnedHint))
    assert.equal(second.learning.promptRuns, 3)
    assert.equal(second.learning.generationRuns, 3)
    assert.equal(second.learning.directionChoices, 2)
    assert.equal(second.usage.cloudCalls, 0)

    const manifest = JSON.parse(await readFile(join(directory, 'second-out', 'manifest.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, 5)
    assert.equal(manifest.providerMode, 'sharp')
    assert.equal(manifest.stylePlanningContext.preferredStyleDirectionId, 'warm-editorial')
    assert.equal(manifest.learning.promptRuns, 3)
    assert.equal(manifest.learning.generationRuns, 3)
    assert.equal(manifest.promptAudits.length, 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
