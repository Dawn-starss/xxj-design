import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fidelityCasesFileSchema, fidelityReviewsFileSchema } from '../src/evaluation/fidelity.ts'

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
