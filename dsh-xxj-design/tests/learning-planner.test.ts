import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import type { ProductFacts } from '../src/core/types.ts'
import { planAssets } from '../src/strategy/assetPlanner.ts'

const facts: ProductFacts = {
  productId: 'learning-planner-product',
  sourceImages: [{ id: 'source-1', path: '/tmp/source.png', hash: 'b'.repeat(64), width: 800, height: 1000 }],
  facts: [],
  observedVisuals: [],
  uncertainties: [],
  forbiddenClaims: [],
  skuMetadata: [],
}

test('asset planner applies a learned style direction to every asset', () => {
  const assets = planAssets(facts, getCategoryProfile('necklace'), {
    preferredStyleDirectionId: 'warm-editorial',
    mainCount: 1,
    detailCount: 0,
    includeWhiteBackground: false,
  })
  assert.equal(assets.length, 1)
  assert.equal(assets[0]?.styleDirectionId, 'warm-editorial')
})

test('asset planner keeps the stable default without learning input', () => {
  const assets = planAssets(facts, getCategoryProfile('necklace'), {
    mainCount: 1,
    detailCount: 0,
    includeWhiteBackground: false,
  })
  assert.equal(assets[0]?.styleDirectionId, 'sharp-clean-editorial')
})
