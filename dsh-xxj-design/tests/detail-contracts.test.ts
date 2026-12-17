import assert from 'node:assert/strict'
import test from 'node:test'
import {
  resolvePlatformProfile,
  platformSize,
  textSafeArea,
  assertPlatformImageFits,
} from '../src/strategy/platformProfile.ts'
import {
  resolveDetailModule,
  listDetailModules,
  moduleForAssetRole,
  checkModuleReadiness,
  assertModulePlanReady,
  UnsupportedDetailModuleError,
} from '../src/strategy/detailModules.ts'
import { listStyles, getStyle, resolveStyle, rotateStyles, DEFAULT_STYLE_ID } from '../src/strategy/styles.ts'
import { assertLayoutCoversContent, getLayout, resolveLayout, resolveLayoutSlots, listLayouts } from '../src/strategy/layouts.ts'
import { planAssetMatrix, defaultAssetMatrixConfig } from '../src/strategy/assetMatrix.ts'

test('platform profile resolves defaults and rejects unsupported combinations', () => {
  const taobao = resolvePlatformProfile({ platform: 'taobao' })
  assert.equal(taobao.region, 'CN')
  assert.equal(taobao.language, 'zh-CN')
  assert.equal(taobao.whiteBackgroundSize, 800)

  const amazon = resolvePlatformProfile({ platform: 'amazon', region: 'US' })
  assert.equal(amazon.language, 'en-US')
  assert.equal(amazon.whiteBackgroundSize, 2000)

  assert.throws(() => resolvePlatformProfile({ platform: 'taobao', region: 'US' }), /Unsupported region/)
  assert.throws(() => resolvePlatformProfile({ platform: 'unknown' }), /Unsupported platform/)
  assert.throws(() => resolvePlatformProfile({ platform: 'amazon', language: 'klingon' }), /Unsupported language/)
})

test('platform size, safe area and image fit are enforced', () => {
  const profile = resolvePlatformProfile({ platform: 'taobao' })
  const size = platformSize(profile, '1:1', 'high')
  assert.deepEqual(size, { width: 1440, height: 1440 })

  const safe = textSafeArea(profile, 1000, 1000)
  assert.equal(safe.left, 50)
  assert.equal(safe.width, 900)

  assert.doesNotThrow(() => assertPlatformImageFits(profile, { width: 800, height: 800, role: 'white-background' }))
  assert.throws(() => assertPlatformImageFits(profile, { width: 900, height: 900, role: 'white-background' }), /White background must be/)
  assert.throws(() => assertPlatformImageFits(profile, { width: 600, height: 600, role: 'main-square' }), /short edge/)
  assert.throws(() => assertPlatformImageFits(profile, { width: 700, height: 1200, role: 'detail-story' }), /below the platform minimum/)
})

test('detail modules expose general product modules and fail closed on unsupported modules', () => {
  const implemented = listDetailModules({ implementedOnly: true })
  assert.equal(implemented.length, 15)
  assert.deepEqual(implemented.map((module) => module.id), [
    'hero', 'selling-points', 'product-detail', 'usage-scene', 'spec-table', 'sku-showcase',
    'scene-atmosphere', 'brand-story', 'size-spec', 'craft-process', 'accessories', 'ingredients', 'after-sales', 'usage-tips', 'compatibility',
  ])

  const all = listDetailModules()
  assert.equal(all.length, 17)
  assert.equal(all.filter((module) => !module.implemented).length, 2)

  assert.throws(() => resolveDetailModule('multi-angle'), UnsupportedDetailModuleError)
  assert.throws(() => resolveDetailModule('nope'), /Unknown detail module/)
})

test('module role mapping and readiness honour fact requirements', () => {
  assert.equal(moduleForAssetRole('main-square')?.id, 'hero')
  assert.equal(moduleForAssetRole('selling-point')?.id, 'selling-points')
  assert.equal(moduleForAssetRole('detail-story')?.id, 'usage-scene')
  assert.equal(moduleForAssetRole('white-background'), undefined)

  const selling = resolveDetailModule('selling-points')
  assert.equal(checkModuleReadiness(selling, ['product_type']).status, 'ready')
  const blocked = checkModuleReadiness(selling, [])
  assert.equal(blocked.status, 'blocked')

  const detail = resolveDetailModule('product-detail')
  const degraded = checkModuleReadiness(detail, [])
  assert.equal(degraded.status, 'degraded')

  const sizeSpec = resolveDetailModule('size-spec')
  assert.equal(checkModuleReadiness(sizeSpec, ['capacity']).status, 'ready')
  assert.equal(checkModuleReadiness(sizeSpec, []).status, 'blocked')
  const skuShowcase = resolveDetailModule('sku-showcase')
  assert.equal(checkModuleReadiness(skuShowcase, ['sku']).status, 'ready')
  assert.equal(checkModuleReadiness(skuShowcase, ['color']).status, 'blocked')

  assert.throws(() => assertModulePlanReady([selling], []), /无法生成/)
  assert.deepEqual(assertModulePlanReady([detail], []).length, 1)
})

test('style registry keeps the three built-in directions and honours an explicit choice', () => {
  const styles = listStyles()
  assert.ok(styles.length >= 5)
  assert.equal(getStyle(DEFAULT_STYLE_ID)?.builtIn, true)
  assert.equal(getStyle('warm-editorial')?.builtIn, true)
  assert.equal(getStyle('soft-lifestyle')?.builtIn, true)

  assert.equal(resolveStyle('luxury-minimal').id, 'luxury-minimal')
  assert.equal(resolveStyle(undefined).id, DEFAULT_STYLE_ID)
  assert.throws(() => resolveStyle('missing-style'), /Unknown style id/)

  const rotated = rotateStyles(styles, 2, 3)
  assert.equal(rotated.length, 3)
  assert.deepEqual(rotateStyles(styles, 2, 3), rotated, 'rotation must be deterministic')
})

test('layout templates resolve per module and reject incompatible pairings', () => {
  const layouts = listLayouts()
  assert.ok(layouts.length >= 6)
  assert.ok(getLayout('hero-centered'))

  assert.equal(resolveLayout(undefined, 'hero', 'hero-centered').id, 'hero-centered')
  assert.throws(() => resolveLayout('point-left-copy', 'hero', 'hero-centered'), /does not support module/)
  assert.throws(() => resolveLayout('nope', 'hero', 'hero-centered'), /Unknown layout id/)

  const slots = resolveLayoutSlots(getLayout('hero-centered')!, 1000, 1200)
  assert.equal(slots.length, 4)
  assert.equal(slots[0]!.pxX, 100)
  assert.equal(slots[0]!.pxW, 800)
})

test('asset matrix plans one slot per asset and records source usage', () => {
  const profile = resolvePlatformProfile({ platform: 'taobao' })
  const plan = planAssetMatrix({
    config: defaultAssetMatrixConfig(),
    sources: [{ id: 's1', width: 1200, height: 1600 }, { id: 's2', width: 1200, height: 1600 }],
    platform: profile,
    seed: 0,
  })
  assert.equal(plan.total, 7)
  assert.equal(plan.slots.length, 7)
  assert.equal(plan.mainImageCount, 3)
  assert.equal(plan.detailImageCount, 4)
  assert.deepEqual(plan.slots.map((slot) => slot.index), [1, 2, 3, 4, 5, 6, 7])
  assert.ok(plan.slots.every((slot) => slot.sourceImageId === 's1' || slot.sourceImageId === 's2'))
  assert.ok(plan.slots.every((slot) => slot.rationale.length > 0))
  assert.equal(new Set(plan.slots.filter((slot) => slot.category === 'other').map((slot) => slot.moduleId)).size, 2)
})

test('asset matrix fails closed on empty input and platform caps', () => {
  const profile = resolvePlatformProfile({ platform: 'taobao' })
  assert.throws(() => planAssetMatrix({
    config: { whiteBackground: 0, sellingPoint: 0, scene: 0, other: 0, generateListingCopy: false },
    sources: [{ id: 's1', width: 100, height: 100 }],
    platform: profile,
  }), /no assets/)

  assert.throws(() => planAssetMatrix({
    config: { whiteBackground: 0, sellingPoint: 0, scene: 0, other: 0, generateListingCopy: false },
    sources: [],
    platform: profile,
  }), /at least one source image/)

  assert.throws(() => planAssetMatrix({
    config: { whiteBackground: 0, sellingPoint: 9, scene: 0, other: 0, generateListingCopy: false },
    sources: [{ id: 's1', width: 100, height: 100 }],
    platform: profile,
  }), /exceeds the platform maximum/)
})


test('future modules can declare existing layouts as defaults without silent content loss', () => {
  const layout = resolveLayout(undefined, 'brand-story', 'detail-callout')
  assert.equal(layout.id, 'detail-callout')
  assert.throws(() => resolveLayout('point-left-copy', 'brand-story', 'detail-callout'), /does not support module/)
  assert.doesNotThrow(() => assertLayoutCoversContent(layout, { title: '品牌故事', bullets: ['素材说明'] }))
  assert.throws(() => assertLayoutCoversContent(layout, { title: '品牌故事', table: [['材质', '棉']] }), /does not render section content/)
})
