import assert from 'node:assert/strict'
import test from 'node:test'
import { assetSpecSchema } from '../src/core/schemas.ts'
import { assertAssetProcessingRoute, assertProcessingRouteEvidenceBinding, assertProcessingRouteWorkflow } from '../src/core/processingRoute.ts'
import type { AssetSpec } from '../src/core/types.ts'

function asset(overrides: Partial<AssetSpec> = {}): AssetSpec {
  return {
    id: 'asset-1',
    kind: 'main',
    role: 'main-square',
    salesTask: '商品主图',
    width: 1440,
    height: 1440,
    sourceImageId: 'source-1',
    requiredFacts: ['product_type'],
    priority: 0,
    ...overrides,
  }
}

test('processing route schema pins direct-reference production to the Qwen workflow', () => {
  const item = asset({
    workflowId: 'qwen-image-2.1-direct-v1',
    processingRoute: 'direct-reference-image',
  })
  assert.deepEqual(assetSpecSchema.parse(item), item)
  assert.doesNotThrow(() => assertAssetProcessingRoute(item))
  assert.doesNotThrow(() => assertProcessingRouteWorkflow(item, { id: item.workflowId!, family: 'qwen-image-2.1' }))
  assert.throws(() => assertAssetProcessingRoute(item, 'product-fidelity-v1'), /does not match/)
  assert.throws(() => assertProcessingRouteWorkflow(item, { id: item.workflowId!, family: 'sdxl' }), /validated Qwen/)
})

test('mask-composite requires an explicit scene workflow and scene variant', () => {
  const item = asset({
    workflowId: 'product-scene-variants-v2',
    processingRoute: 'mask-composite',
    sceneVariant: {
      key: 'studio', sceneId: 'neutral-studio', sceneDirection: 'studio', lightingDirection: 'soft',
      compositionId: 'center', compositionDirection: 'centered', productScale: 0.6, denoise: 0.5,
    },
  })
  assert.doesNotThrow(() => assertAssetProcessingRoute(item))
  assert.throws(() => assertAssetProcessingRoute({ ...item, processingRoute: 'direct-reference-image' }), /Qwen direct/)
  assert.throws(() => assertAssetProcessingRoute({ ...item, workflowId: 'product-fidelity-v1' }), /mask-composite/)
  assert.throws(() => assertAssetProcessingRoute({ ...item, sceneVariant: undefined }), /mask-composite/)
})

test('white-background and source-preserving routes cannot be silently reinterpreted', () => {
  const white = asset({ role: 'white-background', processingRoute: 'white-background-composite' })
  assert.doesNotThrow(() => assertAssetProcessingRoute(white))
  assert.throws(() => assertAssetProcessingRoute({ ...white, workflowId: 'product-fidelity-v1' }), /white-background-composite/)

  const fidelity = asset({ workflowId: 'product-fidelity-v1', processingRoute: 'source-preserving-img2img' })
  assert.doesNotThrow(() => assertAssetProcessingRoute(fidelity))
  assert.throws(() => assertAssetProcessingRoute({ ...fidelity, sceneVariant: {
    key: 'studio', sceneId: 'neutral-studio', sceneDirection: 'studio', lightingDirection: 'soft',
    compositionId: 'center', compositionDirection: 'centered', productScale: 0.6, denoise: 0.5,
  } }), /source-preserving-img2img/)
})

test('explicit routes reject conflicting requested workflows, including local layout and white routes', () => {
  const layout = asset({ processingRoute: 'source-preserving-layout' })
  assert.doesNotThrow(() => assertAssetProcessingRoute(layout))
  assert.doesNotThrow(() => assertAssetProcessingRoute(layout, 'sharp-layout-v1'))
  assert.throws(() => assertAssetProcessingRoute(layout, 'qwen-image-2.1-direct-v1'), /does not match/)
  assert.throws(() => assertAssetProcessingRoute(layout, 'product-fidelity-v1'), /does not match/)

  const white = asset({ role: 'white-background', processingRoute: 'white-background-composite' })
  assert.doesNotThrow(() => assertAssetProcessingRoute(white, 'sharp-layout-v1'))
  assert.doesNotThrow(() => assertAssetProcessingRoute(white, 'sharp-composite-v1'))
  assert.throws(() => assertAssetProcessingRoute(white, 'qwen-image-2.1-direct-v1'), /does not match/)

  const fidelity = asset({ workflowId: 'product-fidelity-v1', processingRoute: 'source-preserving-img2img' })
  assert.throws(() => assertAssetProcessingRoute(fidelity, 'qwen-image-2.1-direct-v1'), /does not match/)
})

test('direct-reference workflows reject RMBG and alpha cutout nodes', () => {
  const item = asset({
    workflowId: 'qwen-image-2.1-direct-v1',
    processingRoute: 'direct-reference-image',
  })
  for (const nodeClass of ['RMBG', 'RMBG-2.0', 'RemoveBackground', 'JoinImageWithAlpha', 'BiRefNet', 'AlphaCutout']) {
    assert.throws(() => assertProcessingRouteWorkflow(item, {
      id: item.workflowId!,
      family: 'qwen-image-2.1',
      nodeClasses: ['LoadImage', nodeClass, 'SaveImage'],
    }), /RMBG|background|cutout/)
  }
  assert.doesNotThrow(() => assertProcessingRouteWorkflow(item, {
    id: item.workflowId!,
    family: 'qwen-image-2.1',
    nodeClasses: ['UnetLoaderGGUF', 'CLIPLoaderGGUF', 'VAELoader', 'LoadImage', 'KSampler', 'VAEDecode', 'TextEncodeQwenImage21', 'SaveImage'],
  }))
  assert.throws(() => assertProcessingRouteWorkflow(item, {
    id: item.workflowId!,
    family: 'qwen-image-2.1',
    prompt: { '1': { class_type: 'RMBG' } },
  }), /RMBG/)
})

test('planned delivery evidence binding requires route fields unless the planned item is legacy', () => {
  const planned = { id: 'asset-1', role: 'main-square', processingRoute: 'direct-reference-image' as const, workflowId: 'qwen-image-2.1-direct-v1' }
  assert.doesNotThrow(() => assertProcessingRouteEvidenceBinding(planned, {
    processingRoute: 'direct-reference-image',
    workflowId: 'qwen-image-2.1-direct-v1',
  }))
  assert.throws(() => assertProcessingRouteEvidenceBinding(planned, { processingRoute: undefined, workflowId: undefined }), /must declare processingRoute/)
  assert.throws(() => assertProcessingRouteEvidenceBinding(planned, {
    processingRoute: 'direct-reference-image',
    workflowId: undefined,
  }), /must declare workflowId/)
  assert.throws(() => assertProcessingRouteEvidenceBinding(planned, {
    processingRoute: 'direct-reference-image',
    workflowId: 'product-fidelity-v1',
  }), /does not match the planned workflow/)
  assert.doesNotThrow(() => assertProcessingRouteEvidenceBinding(
    { id: 'legacy-asset', role: 'main-square' },
    { processingRoute: undefined, workflowId: undefined },
  ))
})
