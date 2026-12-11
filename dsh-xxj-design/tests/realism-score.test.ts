import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { sha256 } from '../src/core/hash.ts'
import {
  directionSampleScorerMetadataSchema,
  scoreAgentDirectionSample,
  verifyAgentDirectionSampleScorerMetadata,
} from '../src/agent/directionSampleScorer.ts'
import type { DirectionCandidate } from '../src/strategy/directionCandidates.ts'

const directory = mkdtempSync(join(tmpdir(), 'dsh-realism-'))
after(() => rmSync(directory, { recursive: true, force: true }))

const size = 96

function candidateFor(styleId: string, directionId = 'sharp-clean-editorial'): DirectionCandidate {
  return {
    id: 'candidate-' + styleId,
    directionId,
    name: 'Realism ' + styleId,
    status: 'candidate',
    rationale: 'test',
    palette: ['#FFFFFF', '#C8A97E', '#202124'],
    typography: 'sans',
    composition: 'centered',
    lighting: 'soft',
    backgroundGuidance: 'clean',
    categoryVocabularyReferences: [],
    factKeys: [],
    uncertaintyFlags: [],
    requiresUserSelection: true,
    localOnly: true,
    imageGeneration: 'not-performed',
    styleId,
  }
}

/** Builds a deterministic product shot; `texture` adds a fine material pattern. */
async function shot(name: string, background: string, product: string, texture: 'flat' | 'fine' | 'noise') {
  const productWidth = 40
  const productHeight = 48
  const productBuffer = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: product } })
    .png().toBuffer()
  const base = sharp({ create: { width: size, height: size, channels: 3, background } })
    .composite([{ input: productBuffer, left: Math.floor((size - productWidth) / 2), top: 24 }])
  let bytes: Buffer
  if (texture === 'flat') {
    bytes = await base.removeAlpha().png().toBuffer()
  } else {
    const raw = await base.removeAlpha().raw().toBuffer()
    const output = Buffer.from(raw)
    for (let index = 0; index < output.length; index += 3) {
      const pixel = Math.floor(index / 3)
      const x = pixel % size
      const y = Math.floor(pixel / size)
      const insideProduct = x >= 28 && x < 68 && y >= 24 && y < 72
      if (!insideProduct) continue
      const weave = texture === 'fine' ? ((x + y) % 4 === 0 ? 10 : -6) : (((pixel * 37) % 61) - 30)
      for (let channel = 0; channel < 3; channel += 1) {
        output[index + channel] = Math.max(0, Math.min(255, output[index + channel]! + weave))
      }
    }
    bytes = await sharp(output, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer()
  }
  const path = join(directory, name + '.png')
  writeFileSync(path, bytes)
  return { path, bytes, hash: sha256(bytes), width: size, height: size }
}

test('v4 records a bounded realism score and its supporting metrics', async () => {
  const source = await shot('source-v4', '#FFFFFF', '#C8A97E', 'flat')
  const sample = await shot('sample-v4', '#FFFFFF', '#C8A97E', 'fine')
  const input = { candidate: candidateFor('sharp-clean-editorial'), sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const result = await scoreAgentDirectionSample(input)
  assert.equal(result.scorer.version, 4)
  assert.equal(typeof result.scores.realism, 'number')
  assert.ok(result.scores.realism! >= 0 && result.scores.realism! <= 100)
  for (const key of ['highFrequencyRatio', 'noiseFloor', 'shadowGradientContinuity', 'oversaturationRatio', 'haloRatio', 'bottomRatio'] as const) {
    assert.equal(typeof result.scorer.rawMetrics[key], 'number', key)
  }
  assert.equal(directionSampleScorerMetadataSchema.safeParse(result.scorer).success, true)
  await verifyAgentDirectionSampleScorerMetadata({ scores: result.scores, issues: result.issues, scorer: result.scorer }, input)
})

test('a textured product scores higher realism than a plastic-flat one', async () => {
  const source = await shot('source-texture', '#FFFFFF', '#C8A97E', 'flat')
  const flat = await shot('sample-flat', '#FFFFFF', '#C8A97E', 'flat')
  const textured = await shot('sample-textured', '#FFFFFF', '#C8A97E', 'fine')
  const candidate = candidateFor('sharp-clean-editorial')
  const base = { candidate, sourceImage: { id: 'source-1', ...source }, width: size, height: size }
  const flatResult = await scoreAgentDirectionSample({ ...base, imagePath: flat.path, imageHash: flat.hash })
  const texturedResult = await scoreAgentDirectionSample({ ...base, imagePath: textured.path, imageHash: textured.hash })
  assert.ok(texturedResult.scores.realism! > flatResult.scores.realism!, JSON.stringify({ flat: flatResult.scores.realism, textured: texturedResult.scores.realism }))
})

test('excess noise does not beat a moderate material texture', async () => {
  const source = await shot('source-noise', '#FFFFFF', '#C8A97E', 'flat')
  const fine = await shot('sample-fine', '#FFFFFF', '#C8A97E', 'fine')
  const noisy = await shot('sample-noisy', '#FFFFFF', '#C8A97E', 'noise')
  const candidate = candidateFor('sharp-clean-editorial')
  const base = { candidate, sourceImage: { id: 'source-1', ...source }, width: size, height: size }
  const fineResult = await scoreAgentDirectionSample({ ...base, imagePath: fine.path, imageHash: fine.hash })
  const noisyResult = await scoreAgentDirectionSample({ ...base, imagePath: noisy.path, imageHash: noisy.hash })
  assert.ok(fineResult.scores.realism! > noisyResult.scores.realism!, JSON.stringify({ fine: fineResult.scores.realism, noisy: noisyResult.scores.realism }))
})

test('realism uses a per-style baseline for dark studio sets', async () => {
  const source = await shot('source-dark', '#1A1A1A', '#C8A97E', 'flat')
  const sample = await shot('sample-dark', '#1A1A1A', '#C8A97E', 'fine')
  const input = { candidate: candidateFor('luxury-minimal', 'warm-editorial'), sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: sample.width, height: sample.height }
  const result = await scoreAgentDirectionSample(input)
  assert.equal(result.scorer.version, 4)
  assert.equal(typeof result.scores.realism, 'number')
  assert.ok(result.scores.realism! >= 0 && result.scores.realism! <= 100)
})

test('legacy v2 and v3 evidence keeps parsing without realism fields', async () => {
  const source = await shot('source-legacy', '#FFFFFF', '#C8A97E', 'flat')
  const sample = await shot('sample-legacy', '#FFFFFF', '#C8A97E', 'flat')
  const candidate = candidateFor('sharp-clean-editorial')
  const base = { candidate, sourceImage: { id: 'source-1', ...source }, imagePath: sample.path, imageHash: sample.hash, width: size, height: size }
  for (const version of [2, 3] as const) {
    const result = await scoreAgentDirectionSample({ ...base, scorerVersion: version })
    assert.equal(result.scorer.version, version)
    assert.equal(result.scores.realism, undefined)
    assert.equal(result.scorer.rawMetrics.highFrequencyRatio, undefined)
    assert.equal(directionSampleScorerMetadataSchema.safeParse(result.scorer).success, true)
    await verifyAgentDirectionSampleScorerMetadata({ scores: result.scores, issues: result.issues, scorer: result.scorer }, base)
  }
})
