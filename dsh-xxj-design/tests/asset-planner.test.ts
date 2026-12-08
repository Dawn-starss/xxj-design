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
