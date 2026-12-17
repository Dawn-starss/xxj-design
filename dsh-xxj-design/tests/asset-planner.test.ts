import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import type { ProductFacts } from '../src/core/types.ts'
import { buildStructuredPrompt } from '../src/prompt/builder.ts'
import { planAssets } from '../src/strategy/assetPlanner.ts'

const facts: ProductFacts = {
  productId: 'fixture-product',
  sourceImages: [{ id: 'source-1', path: '/tmp/source.png', hash: 'a'.repeat(64), width: 800, height: 1000 }],
  facts: [{ key: 'category', value: '项链', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: false }],
  observedVisuals: ['金色圆形吊坠'],
  uncertainties: ['材质未确认'],
  forbiddenClaims: ['纯银', '认证'],
  skuMetadata: [],
}

test('asset planner is deterministic and emits category dimensions', () => {
  const profile = getCategoryProfile('necklace')
  const first = planAssets(facts, profile, { headline: '温柔光泽', subline: '日常搭配' })
  const second = planAssets(facts, profile, { headline: '温柔光泽', subline: '日常搭配' })
  assert.deepEqual(first, second)
  assert.equal(first.length, 4)
  assert.deepEqual(first.map((asset) => asset.role), ['main-square', 'main-portrait', 'white-background', 'detail-story'])
  assert.equal(first[0]?.width, 1440)
  assert.equal(first[0]?.height, 1440)
  assert.equal(first[1]?.width, 1440)
  assert.equal(first[1]?.height, 1920)
  assert.equal(first[2]?.width, 800)
  assert.equal(first[2]?.height, 800)
  assert.equal(first[2]?.headline, undefined)
})

test('structured prompt keeps original pixels and excludes unsupported claims', () => {
  const profile = getCategoryProfile('necklace')
  const asset = planAssets(facts, profile)[0]
  assert.ok(asset)
  const prompt = buildStructuredPrompt(asset, facts, profile)
  assert.equal(prompt.workflowRoute, 'sharp-layout')
  assert.ok(prompt.subjectLocks.some((lock) => lock.includes('上传原图')))
  assert.ok(prompt.subjectLocks.some((lock) => lock.includes('不抠图')))
  assert.ok(prompt.textExclusion.includes('纯银'))
  assert.ok(prompt.textExclusion.includes('认证'))
  assert.ok(prompt.negativePrompt.includes('虚构'))
})

test('explicit processing routes are pinned into planned assets while white roles stay local composites', () => {
  const profile = getCategoryProfile('necklace')
  const direct = planAssets(facts, profile, { processingRoute: 'direct-reference-image', mainCount: 1, detailCount: 0 })
  const directMain = direct.find((asset) => asset.role === 'main-square')
  assert.ok(directMain)
  assert.equal(directMain.processingRoute, 'direct-reference-image')
  assert.equal(directMain.workflowId, 'qwen-image-2.1-direct-v1')
  assert.equal(Object.hasOwn(directMain, 'sceneVariant'), false)
  const directWhite = direct.find((asset) => asset.role === 'white-background')
  assert.ok(directWhite)
  assert.equal(directWhite.processingRoute, 'white-background-composite')
  assert.equal(directWhite.workflowId, undefined)

  const mask = planAssets(facts, profile, { processingRoute: 'mask-composite', mainCount: 1, detailCount: 0 })
  const maskMain = mask.find((asset) => asset.role === 'main-square')
  assert.ok(maskMain?.sceneVariant)
  assert.equal(maskMain.processingRoute, 'mask-composite')
  assert.equal(maskMain.workflowId, 'product-scene-variants-v2')
  const maskWhite = mask.find((asset) => asset.role === 'white-background')
  assert.equal(maskWhite?.processingRoute, 'white-background-composite')

  const unpinned = planAssets(facts, profile, { processingRoute: null, mainCount: 1, detailCount: 0 })
  const unpinnedMain = unpinned.find((asset) => asset.role === 'main-square')
  assert.ok(unpinnedMain)
  assert.equal(unpinnedMain.processingRoute, undefined)
  assert.equal(unpinnedMain.workflowId, undefined)
  assert.equal(unpinnedMain.sceneVariant, undefined)
  const unpinnedWhite = unpinned.find((asset) => asset.role === 'white-background')
  assert.equal(unpinnedWhite?.processingRoute, 'white-background-composite')

  assert.throws(() => planAssets(facts, profile, { sceneVariants: true, processingRoute: 'direct-reference-image' }), /mask-composite/)
  assert.throws(() => planAssets(facts, profile, { processingRoute: 'white-background-composite' as never }), /white-background-composite/)
})
