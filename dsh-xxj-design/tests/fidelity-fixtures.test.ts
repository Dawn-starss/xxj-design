import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fidelityCasesFileSchema, fidelityReviewsFileSchema } from '../src/evaluation/fidelity.ts'
import { offlineFidelityFixturesFileSchema } from '../src/evaluation/fidelityFixtures.ts'

test('fidelity case fixture conforms to the versioned contract and keeps only approved semantic cases', async () => {
  const parsed = fidelityCasesFileSchema.parse(JSON.parse(await readFile(new URL('../fixtures/fidelity-cases.json', import.meta.url), 'utf8')))
  assert.equal(parsed.schemaVersion, 1)
  assert.deepEqual(parsed.cases.map((item) => item.id), ['hair-clip', 'green-pepper-fallback', 'pearl-bracelet'])
  assert.equal(parsed.cases[0]?.expected.quantity, 2)
  assert.equal(parsed.cases[1]?.expected.productKind, 'green-pepper-batch-non-accessory-food-ingredient-fallback')
  assert.equal(parsed.cases[2]?.expected.productKind, 'pearl-bracelet')
  assert.equal(parsed.cases[2]?.expected.quantity, 1)
})

test('manual review template conforms to the contract and defaults to needs-human', async () => {
  const parsed = fidelityReviewsFileSchema.parse(JSON.parse(await readFile(new URL('../fixtures/fidelity-reviews.example.json', import.meta.url), 'utf8')))
  assert.equal(parsed.reviews.length, 3)
  assert.deepEqual(parsed.reviews.map((review) => review.caseId), ['hair-clip', 'green-pepper-fallback', 'pearl-bracelet'])
  assert.ok(parsed.reviews.every((review) => review.decision === 'needs-human'))
  assert.ok(parsed.reviews.every((review) => Object.values(review.checks).every((value) => value === false)))
})

test('approved real-photo fixture records local and external sample dependencies separately from synthetic offline cases', async () => {
  const parsed = fidelityCasesFileSchema.parse(JSON.parse(await readFile(new URL('../fixtures/fidelity-cases.json', import.meta.url), 'utf8')))
  const fixturesDir = fileURLToPath(new URL('../fixtures/', import.meta.url))
  const pearl = parsed.cases.find((item) => item.id === 'pearl-bracelet')
  assert.ok(pearl)
  const pearlPath = resolve(fixturesDir, pearl.imagePath)
  assert.ok(existsSync(pearlPath))
  assert.equal(createHash('sha256').update(await readFile(pearlPath)).digest('hex'), pearl.imageSha256)
  const external = parsed.cases.filter((item) => item.imagePath.startsWith('..'))
  assert.deepEqual(external.map((item) => item.id), ['hair-clip', 'green-pepper-fallback'])
  assert.ok(external.every((item) => item.imagePath.startsWith('../../dsh-image-gen/')))

  const offline = offlineFidelityFixturesFileSchema.parse(JSON.parse(await readFile(new URL('../fixtures/fidelity-offline-cases.json', import.meta.url), 'utf8')))
  assert.equal(offline.evidenceClass, 'synthetic-test-only')
  assert.ok(offline.cases.every((item) => item.label.includes('合成')))
  assert.ok(offline.cases.every((item) => item.syntheticImage.width >= 64 && item.syntheticImage.height >= 64))
})
