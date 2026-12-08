import test from 'node:test'
import assert from 'node:assert/strict'
import { createId } from '../src/core/ids.ts'
import { sha256 } from '../src/core/hash.ts'
import { err, isErr, isOk, ok } from '../src/core/result.ts'
import {
  assetSpecSchema,
  productFactsSchema,
  structuredPromptSchema,
} from '../src/core/schemas.ts'

const sourceHash = sha256('source-image')

const validFacts = {
  productId: 'prod_1',
  sourceImages: [
    { id: 'img_1', path: '/tmp/product.jpg', hash: sourceHash, width: 1000, height: 1000 },
  ],
  facts: [
    {
      key: 'color',
      value: 'white',
      source: 'image',
      confidence: 'high',
      evidenceRefs: ['img_1'],
      requiresUserConfirmation: false,
    },
  ],
  observedVisuals: ['white background'],
  uncertainties: [],
  forbiddenClaims: ['waterproof'],
  skuMetadata: [],
}

const validAsset = {
  id: 'asset_1',
  kind: 'main',
  role: '首图识别',
  salesTask: '让顾客快速识别商品',
  width: 800,
  height: 800,
  sourceImageId: 'img_1',
  requiredFacts: ['color'],
  priority: 1,
}

const validPrompt = {
  positivePrompt: 'Keep the uploaded product unchanged on a clean white background',
  negativePrompt: 'do not redraw the product',
  subjectLocks: ['商品本体不变'],
  sceneBrief: 'clean studio background',
  lightingBrief: 'soft even light',
  compositionBrief: 'centered product with safe margins',
  colorBrief: 'white background',
  controlHints: [],
  textExclusion: ['价格', 'SKU'],
  uncertaintyFlags: [],
  workflowRoute: 'sharp-layout',
  confidence: 0.9,
  reasoningSummary: 'Local layout only; no model call required',
}

test('createId creates unique normalized IDs', () => {
  const first = createId('Product Fact')
  const second = createId('Product Fact')
  assert.match(first, /^product-fact_[0-9a-f-]{36}$/)
  assert.notEqual(first, second)
  assert.throws(() => createId('---'), /must contain letters or numbers/)
})

test('sha256 is stable and accepts bytes', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(sha256(new TextEncoder().encode('abc')), sha256('abc'))
})

test('Result helpers preserve ok and error values', () => {
  const success = ok(42)
  const failure = err('boom')
  assert.equal(isOk(success), true)
  assert.equal(isErr(success), false)
  assert.equal(isErr(failure), true)
  assert.equal(isOk(failure), false)
  if (isOk(success)) assert.equal(success.value, 42)
  if (isErr(failure)) assert.equal(failure.error, 'boom')
})

test('productFactsSchema accepts a valid local fact set', () => {
  assert.deepEqual(productFactsSchema.parse(validFacts), validFacts)
})

test('productFactsSchema rejects unconfirmed high-confidence inferred facts', () => {
  const invalid = structuredClone(validFacts)
  invalid.facts = [{
    key: 'material',
    value: 'silver',
    source: 'inferred',
    confidence: 'high',
    evidenceRefs: [],
    requiresUserConfirmation: false,
  }]
  const result = productFactsSchema.safeParse(invalid)
  assert.equal(result.success, false)
  if (!result.success) assert.equal(result.error.issues.length, 2)
})

test('assetSpecSchema only allows main and detail assets', () => {
  assert.deepEqual(assetSpecSchema.parse(validAsset), validAsset)
  const invalid = { ...validAsset, kind: 'sku' }
  assert.equal(assetSpecSchema.safeParse(invalid).success, false)
})

test('structuredPromptSchema validates workflow and confidence', () => {
  assert.deepEqual(structuredPromptSchema.parse(validPrompt), validPrompt)
  assert.equal(structuredPromptSchema.safeParse({ ...validPrompt, confidence: 1.1 }).success, false)
  assert.equal(structuredPromptSchema.safeParse({ ...validPrompt, workflowRoute: 'unknown' }).success, false)
})
