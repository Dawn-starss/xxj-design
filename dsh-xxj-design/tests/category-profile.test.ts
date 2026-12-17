import assert from 'node:assert/strict'
import test from 'node:test'
import { GENERIC_CATEGORY_PROFILE, getCategoryProfile, listCategoryProfiles } from '../src/category/profile.ts'

test('unknown categories receive a neutral product profile instead of accessory assumptions', () => {
  const profile = getCategoryProfile('家用电器/厨房设备')
  assert.equal(profile.categoryId, '家用电器/厨房设备')
  assert.notEqual(profile.categoryId, 'general/accessory')
  assert.deepEqual(profile.audienceTerms, [])
  assert.ok(profile.attributeDictionary.includes('型号'))
  assert.ok(profile.attributeDictionary.includes('功率'))
  assert.ok(profile.attributeDictionary.includes('兼容性'))
  assert.equal(profile.publishSchema.skuClassification.required, false)
  assert.equal(profile.publishSchema.skuClassification.categories[0]?.requiredAttributes.length, 0)
})

test('category aliases do not classify packaging or other long-tail categories as bags', () => {
  assert.equal(getCategoryProfile('家用电器/包装用品').categoryId, '家用电器/包装用品')
  assert.equal(getCategoryProfile('户外/箱包/背包').categoryId, '箱包/女士包袋/通勤包')
})

test('missing category uses the generic profile and preserves explicit supported aliases', () => {
  assert.equal(getCategoryProfile().categoryId, GENERIC_CATEGORY_PROFILE.categoryId)
  assert.equal(getCategoryProfile('accessory').categoryId, 'general/accessory')
  assert.equal(getCategoryProfile('necklace').categoryId, '饰品/流行首饰/时尚饰品新/项链')
  assert.equal(getCategoryProfile('bag').categoryId, '箱包/女士包袋/通勤包')
  assert.ok(listCategoryProfiles().some((profile) => profile.categoryId === GENERIC_CATEGORY_PROFILE.categoryId))
})
