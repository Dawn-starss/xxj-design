import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import {
  computeAgentDirectionSamplePixelHash,
  directionSampleScorerMetadataSchema,
  scoreAgentDirectionSample,
  verifyAgentDirectionSampleScorerMetadata,
} from '../src/agent/directionSampleScorer.ts'
import type { DirectionCandidate } from '../src/strategy/directionCandidates.ts'

const directory = mkdtempSync(join(tmpdir(), 'dsh-direction-scorer-'))
after(() => rmSync(directory, { recursive: true, force: true }))

const candidate: DirectionCandidate = {
  id: 'candidate-1', directionId: 'sharp-clean-editorial', name: 'Clean', status: 'candidate', rationale: 'test',
  palette: ['#FFFFFF', '#C8A97E', '#202124'], typography: 'sans', composition: 'centered', lighting: 'soft',
  backgroundGuidance: 'clean', categoryVocabularyReferences: [], factKeys: [], uncertaintyFlags: [],
  requiresUserSelection: true, localOnly: true, imageGeneration: 'not-performed',
}

async function fixture(name: string, background: string, product: string, width = 20, height = 24) {
  const path = join(directory, name + '.png')
  const bytes = await sharp({ create: { width: 48, height: 48, channels: 3, background } })
    .composite([{ input: await sharp({ create: { width, height, channels: 3, background: product } }).png().toBuffer(), left: Math.floor((48 - width) / 2), top: Math.floor((48 - height) / 2) }])
    .removeAlpha().png().toBuffer()
  writeFileSync(path, bytes)
  return { path, bytes, hash: sha256(bytes), width: 48, height: 48 }
}

test('deterministic scorer is stable, bound to bytes and independently verifiable', async () => {
  const source = await fixture('source', '#FFFFFF', '#C8A97E')
  const sample = await fixture('sample', '#FFFFFF', '#C8A97E')
  const input = { candidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const first = await scoreAgentDirectionSample(input)
  const second = await scoreAgentDirectionSample(input)
  assert.deepEqual(first, second)
  assert.equal(first.scorer.sourceImageHash, source.hash)
  assert.equal(first.scorer.sampleImageHash, sample.hash)
  assert.equal(directionSampleScorerMetadataSchema.safeParse(first.scorer).success, true)
  assert.ok(first.scores.productFidelity >= 80)
  await verifyAgentDirectionSampleScorerMetadata({ scores: first.scores, issues: first.issues, scorer: first.scorer }, input)
})

test('deterministic scorer keeps clean high-contrast product samples platform readable', async () => {
  const source = await fixture('source-readable', '#FFFFFF', '#202124')
  const sample = await fixture('sample-readable', '#FFFFFF', '#202124')
  const input = { candidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const result = await scoreAgentDirectionSample(input)
  assert.ok(result.scores.platformReadability >= 70)
  assert.ok(result.scores.productFidelity >= 80)
})

test('deterministic scorer rejects changed scores, metadata and source bytes', async () => {
  const source = await fixture('source-tamper', '#FFFFFF', '#C8A97E')
  const sample = await fixture('sample-tamper', '#FFFFFF', '#C8A97E')
  const input = { candidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const result = await scoreAgentDirectionSample(input)
  await assert.rejects(verifyAgentDirectionSampleScorerMetadata({ scores: { ...result.scores, productFidelity: 0 }, issues: result.issues, scorer: result.scorer }, input), /scores do not match/)
  await assert.rejects(verifyAgentDirectionSampleScorerMetadata({ scores: result.scores, issues: ['forged'], scorer: result.scorer }, input), /issues do not match/)
  const changedMetrics = { ...result.scorer.metrics, contrast: result.scorer.metrics.contrast + 1 }
  await assert.rejects(verifyAgentDirectionSampleScorerMetadata({ scores: result.scores, issues: result.issues, scorer: { ...result.scorer, metrics: changedMetrics } }, input), /metadata does not match/)
  await assert.rejects(scoreAgentDirectionSample({ ...input, sourceImage: { ...input.sourceImage, hash: '0'.repeat(64) } }), /hash does not match/)
})

test('deterministic scorer rejects alpha-bearing images', async () => {
  const source = await fixture('source-alpha', '#FFFFFF', '#C8A97E')
  const path = join(directory, 'alpha.png')
  const bytes = await sharp({ create: { width: 48, height: 48, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0.5 } } }).png().toBuffer()
  writeFileSync(path, bytes)
  await assert.rejects(scoreAgentDirectionSample({
    candidate,
    sourceImage: { id: 'source-1', ...source },
    imagePath: path,
    imageHash: sha256(bytes),
    width: 48,
    height: 48,
  }), /alpha channels/)
})

test('deterministic scorer rejects alpha-bearing source images', async () => {
  const sample = await fixture('sample-source-alpha', '#FFFFFF', '#C8A97E')
  const path = join(directory, 'source-alpha.png')
  const bytes = await sharp({ create: { width: 48, height: 48, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0.5 } } }).png().toBuffer()
  writeFileSync(path, bytes)
  await assert.rejects(scoreAgentDirectionSample({
    candidate,
    sourceImage: { id: 'source-1', path, hash: sha256(bytes), width: 48, height: 48 },
    imagePath: sample.path,
    imageHash: sample.hash,
    width: sample.width,
    height: sample.height,
  }), /alpha channels/)
})

test('canonical pixel hash rejects dimensions that do not match the verified reference', async () => {
  const sample = await fixture('sample-dimensions', '#FFFFFF', '#C8A97E')
  await assert.rejects(computeAgentDirectionSamplePixelHash(sample.bytes, 47, 48), /dimensions do not match/)
})

test('canonical pixel hash ignores PNG encoding but preserves visible pixels', async () => {
  const make = async (compressionLevel: number) => sharp({ create: { width: 48, height: 48, channels: 3, background: '#C8A97E' } })
    .composite([{ input: await sharp({ create: { width: 20, height: 24, channels: 3, background: '#202124' } }).png().toBuffer(), left: 14, top: 12 }])
    .removeAlpha().png({ compressionLevel }).toBuffer()
  const first = await make(0)
  const second = await make(9)
  assert.notEqual(sha256(first), sha256(second))
  assert.equal(await computeAgentDirectionSamplePixelHash(first, 48, 48), await computeAgentDirectionSamplePixelHash(second, 48, 48))
})

test('metrics hash binds raw unrounded metrics rather than display rounding', async () => {
  const source = await fixture('source-raw-metrics', '#FFFFFF', '#C8A97E')
  const sample = await fixture('sample-raw-metrics', '#FFFFFF', '#C8A97E')
  const input = { candidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const result = await scoreAgentDirectionSample(input)
  assert.equal(result.scorer.metricsHash, sha256(stableJson(result.scorer.rawMetrics)))
  assert.notEqual(result.scorer.metricsHash, sha256(stableJson(result.scorer.metrics)))
  const changedRaw = { ...result.scorer.rawMetrics, contrast: result.scorer.rawMetrics.contrast + 0.000001 }
  assert.equal(directionSampleScorerMetadataSchema.safeParse({ ...result.scorer, rawMetrics: changedRaw }).success, false)
  await assert.rejects(verifyAgentDirectionSampleScorerMetadata({ scores: result.scores, issues: result.issues, scorer: { ...result.scorer, rawMetrics: changedRaw } }, input), /metadata does not match/)
})

test('canonical pixel hash preserves high-resolution detail lost by the 64x64 scoring resize', async () => {
  const make = async (detail: boolean) => {
    const image = sharp({ create: { width: 256, height: 256, channels: 3, background: '#808080' } })
    if (detail) image.composite([{ input: await sharp({ create: { width: 1, height: 1, channels: 3, background: '#808081' } }).png().toBuffer(), left: 200, top: 200 }])
    return image.removeAlpha().png().toBuffer()
  }
  const first = await make(false)
  const second = await make(true)
  assert.notEqual(await computeAgentDirectionSamplePixelHash(first, 256, 256), await computeAgentDirectionSamplePixelHash(second, 256, 256))
  const small = async (bytes: Buffer) => sha256(await sharp(bytes).resize(64, 64, { fit: 'fill' }).raw().toBuffer())
  assert.equal(await small(first), await small(second))
})

test('blank gray images and distant palettes fail closed', async () => {
  const sourcePath = join(directory, 'blank-source.png')
  const samplePath = join(directory, 'blank-sample.png')
  const blank = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#808080' } }).png().toBuffer()
  writeFileSync(sourcePath, blank)
  writeFileSync(samplePath, blank)
  const result = await scoreAgentDirectionSample({
    candidate,
    sourceImage: { id: 'source-1', path: sourcePath, hash: sha256(blank), width: 48, height: 48 },
    imagePath: samplePath, imageHash: sha256(blank), width: 48, height: 48,
  })
  assert.equal(result.scorer.rawMetrics.contrast, 0)
  assert.ok(result.issues.includes('Sample appears blank or has very low contrast'))
  assert.ok(result.issues.includes('No distinct product region was detected'))
  const distant = await scoreAgentDirectionSample({
    candidate: { ...candidate, palette: ['#000000'] },
    sourceImage: { id: 'source-1', path: sourcePath, hash: sha256(blank), width: 48, height: 48 },
    imagePath: samplePath, imageHash: sha256(blank), width: 48, height: 48,
  })
  assert.ok(distant.scorer.rawMetrics.paletteDistance > 150)
  assert.ok(distant.issues.includes('Sample palette is distant from the candidate palette'))
})

test('foreground and contrast/readability threshold boundaries are explicit', async () => {
  const source = await fixture('source-boundaries', '#FFFFFF', '#202124')
  const tiny = await fixture('boundary-tiny', '#FFFFFF', '#202124', 1, 1)
  const tinyResult = await scoreAgentDirectionSample({ candidate, sourceImage: { id: 'source-1', ...source }, imagePath: tiny.path, imageHash: tiny.hash, width: tiny.width, height: tiny.height })
  assert.ok(tinyResult.issues.includes('No distinct product region was detected'))
  const observations: Array<{ contrast: number; readability: number }> = []
  for (const background of ['#000000', '#080808', '#101010', '#181818', '#202020', '#282828', '#303030', '#383838', '#404040']) {
    for (const product of ['#404040', '#505050', '#606060', '#707070', '#808080', '#909090', '#A0A0A0', '#B0B0B0', '#C0C0C0']) {
      for (const size of [28, 32, 36, 40]) {
        const sample = await fixture('boundary-' + background.slice(1) + '-' + product.slice(1) + '-' + size, background, product, size, size)
        const result = await scoreAgentDirectionSample({ candidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height })
        observations.push({ contrast: result.scorer.rawMetrics.contrast, readability: result.scores.platformReadability })
        assert.equal(result.issues.includes('platformReadability is below 70'), result.scores.platformReadability < 70)
      }
    }
  }
  assert.ok(observations.some((entry) => Math.floor(entry.contrast) === 69), 'expected contrast in [69,70): ' + JSON.stringify(observations))
  assert.ok(observations.some((entry) => Math.floor(entry.contrast) === 70), 'expected contrast in [70,71): ' + JSON.stringify(observations))
  assert.ok(observations.some((entry) => entry.readability >= 69 && entry.readability < 70), 'expected readability in [69,70): ' + JSON.stringify(observations))
  assert.ok(observations.some((entry) => entry.readability >= 70 && entry.readability < 71), 'expected readability in [70,71): ' + JSON.stringify(observations))
})

test('the current scorer normalizes edge density, keeps display metrics and records realism', async () => {
  const source = await fixture('source-v3-metrics', '#FFFFFF', '#202124')
  const sample = await fixture('sample-v3-metrics', '#FFFFFF', '#202124')
  const input = { candidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const result = await scoreAgentDirectionSample(input)
  assert.equal(result.scorer.version, 4)
  assert.equal(typeof result.scores.realism, 'number')
  assert.ok(result.scorer.rawMetrics.highFrequencyRatio !== undefined)
  assert.ok(result.scorer.rawMetrics.noiseFloor !== undefined)
  assert.ok(result.scorer.rawMetrics.edgeDensity > 0 && result.scorer.rawMetrics.edgeDensity < 1)
  assert.equal(result.scorer.metrics.edgeDensity, Math.round(result.scorer.rawMetrics.edgeDensity * 10000) / 10000)
  assert.equal(result.scorer.metrics.contrast, Math.round(result.scorer.rawMetrics.contrast * 100) / 100)
  assert.equal(result.scorer.metrics.meanLuminance, Math.round(result.scorer.rawMetrics.meanLuminance * 100) / 100)
  assert.ok(result.scorer.metrics.contrast > 1, 'display metrics must preserve values above 1')
})

test('version 2 evidence remains verifiable with the legacy formula and rounding', async () => {
  const source = await fixture('source-v2-compat', '#FFFFFF', '#202124')
  const sample = await fixture('sample-v2-compat', '#FFFFFF', '#202124')
  const input = { candidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const legacy = await scoreAgentDirectionSample({ ...input, scorerVersion: 2 })
  assert.equal(legacy.scorer.version, 2)
  assert.ok(legacy.scorer.rawMetrics.edgeDensity > 1)
  await verifyAgentDirectionSampleScorerMetadata(legacy, input)
  await assert.rejects(
    verifyAgentDirectionSampleScorerMetadata({ ...legacy, scorer: { ...legacy.scorer, version: 3 } }, input),
    /scores do not match|metadata does not match/,
  )
})

test('soft-lifestyle differentiation uses the normalized edge term in version 3', async () => {
  const source = await fixture('source-soft-edge', '#FFFFFF', '#202124')
  const sample = await fixture('sample-soft-edge', '#F5EFE6', '#808080', 28, 32)
  const softCandidate: DirectionCandidate = { ...candidate, directionId: 'soft-lifestyle' }
  const input = { candidate: softCandidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const legacy = await scoreAgentDirectionSample({ ...input, scorerVersion: 2 })
  const current = await scoreAgentDirectionSample(input)
  assert.ok(current.scorer.rawMetrics.edgeDensity > 0 && current.scorer.rawMetrics.edgeDensity < 1)
  assert.ok(current.scores.differentiation > legacy.scores.differentiation, 'normalized edge density must reactivate the soft-lifestyle edge term')
})

test('a genuinely soft low-edge sample can pass the soft-lifestyle differentiation threshold', async () => {
  const source = await fixture('source-soft-pass', '#FFFFFF', '#202124')
  const sample = await fixture('sample-soft-pass', '#F5EFE6', '#D8C3A5', 28, 32)
  const softCandidate: DirectionCandidate = {
    ...candidate,
    directionId: 'soft-lifestyle',
    palette: ['#F5EFE6', '#D8C3A5', '#5B4636'],
  }
  const result = await scoreAgentDirectionSample({
    candidate: softCandidate,
    sourceImage: { id: 'source-1', ...source },
    imagePath: sample.path,
    imageHash: sample.hash,
    width: sample.width,
    height: sample.height,
  })
  assert.ok(result.scores.differentiation >= 70, JSON.stringify(result.scores))
  assert.ok(result.scores.platformReadability >= 70, JSON.stringify(result.scores))
})
