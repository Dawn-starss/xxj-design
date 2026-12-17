import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import sharp from 'sharp'
import type { AssetSpec, GenerationRequest, SceneVariant } from '../src/core/types.ts'
import { ComfyProvider } from '../src/providers/comfyProvider.ts'
import {
  buildComfyPrompt,
  loadComfyWorkflow,
  type ComfyWorkflowNode,
} from '../src/providers/comfyWorkflow.ts'
import { compositeProductLayer, createSceneCanvas, gradeSceneBackground } from '../src/render/sceneCanvas.ts'
import { segmentProduct } from '../src/image-runtime/operations/sceneCanvas.ts'
import { renderAsset } from '../src/image-runtime/operations/renderAsset.ts'

const sceneWorkflowPath = fileURLToPath(new URL('../workflows/comfyui/product-scene-variants-v2.json', import.meta.url))
const fidelityWorkflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))

function variant(overrides: Partial<SceneVariant> = {}): SceneVariant {
  return {
    key: 'warm-linen-center',
    sceneId: 'warm-linen',
    sceneDirection: '暖色亚麻桌面的生活方式场景',
    lightingDirection: '左侧自然柔光',
    compositionId: 'center',
    compositionDirection: '商品居中，背景留白',
    productScale: 0.5,
    denoise: 0.8,
    ...overrides,
  }
}

function assetSpec(overrides: Partial<AssetSpec> = {}): AssetSpec {
  return {
    id: 'asset_scene_1',
    kind: 'main',
    role: 'scene',
    salesTask: '场景展示',
    width: 160,
    height: 120,
    sourceImageId: 'img_1',
    headline: '本地标题',
    subline: '本地副标题',
    requiredFacts: ['color'],
    priority: 1,
    sceneVariant: variant(),
    ...overrides,
  }
}

async function productFixture(directory: string, name = 'product.png'): Promise<string> {
  const sourcePath = join(directory, name)
  const product = await sharp({ create: { width: 80, height: 80, channels: 4, background: '#c43030' } })
    .composite([{ input: await sharp({ create: { width: 30, height: 30, channels: 4, background: '#ffffff' } }).png().toBuffer(), left: 25, top: 25 }])
    .png().toBuffer()
  await sharp({ create: { width: 200, height: 200, channels: 4, background: '#ffffff' } })
    .composite([{ input: product, left: 60, top: 60 }]).png().toFile(sourcePath)
  return sourcePath
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

function request(sourcePath: string, spec: AssetSpec): GenerationRequest {
  return {
    idempotencyKey: 'scene-request-1',
    assetSpec: spec,
    sourceImages: [sourcePath],
    prompt: {
      positivePrompt: 'SCENE_POSITIVE_SOURCE_MARKER soft beige backdrop with window light',
      negativePrompt: '低清晰度',
      subjectLocks: ['SCENE_SUBJECT_LOCK_SHOULD_NOT_APPEAR'],
      sceneBrief: 'Bright warm beige linen tabletop and soft wall',
      lightingBrief: 'Soft window light from the left',
      compositionBrief: 'Centered with negative space',
      colorBrief: 'Warm beige',
      controlHints: ['local-only'],
      textExclusion: ['价格'],
      uncertaintyFlags: [],
      workflowRoute: 'comfyui-inpaint',
      confidence: 0.9,
      reasoningSummary: '本地场景蒙版生成',
    },
    providerId: 'comfyui',
    seed: 23,
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
    privacy: { allowUpload: false },
  }
}

function promptNodes(body: BodyInit | null | undefined): Record<string, ComfyWorkflowNode> {
  return (JSON.parse(String(body)) as { prompt: Record<string, ComfyWorkflowNode> }).prompt
}

test('scene workflow has a bound RGB inpaint mask and keeps denoise within 0.90', async () => {
  const workflow = await loadComfyWorkflow(sceneWorkflowPath)
  assert.equal(workflow.meta.id, 'product-scene-variants-v2')
  assert.equal(workflow.meta.version, 2)
  assert.equal(workflow.meta.denoise, 0.9)
  assert.equal(workflow.meta.steps, 20)
  assert.equal(workflow.meta.cfg, 6.5)
  assert.equal(workflow.meta.sampler, 'dpmpp_2m')
  assert.equal(workflow.meta.scheduler, 'karras')
  assert.equal(workflow.meta.maxGenerationPixels, 1048576)
  assert.equal(workflow.meta.dimensionAlignment, 8)
  assert.equal(workflow.meta.bindings.mask, '10')
  assert.equal(workflow.prompt['1']!.class_type, 'LoadImage')
  assert.equal(workflow.prompt['10']!.class_type, 'LoadImage')
  assert.equal(workflow.prompt['4']!.inputs.crop, 'disabled')
  assert.equal(workflow.prompt['6']!.class_type, 'CheckpointLoaderSimple')
  assert.equal(workflow.prompt['6']!.inputs.ckpt_name, 'juggernautXL_v9_rpd2.safetensors')
  assert.equal(workflow.prompt['8']!.class_type, 'VAEEncodeForInpaint')
  assert.equal(workflow.prompt['8']!.inputs.grow_mask_by, 6)
  assert.deepEqual(workflow.prompt['8']!.inputs.pixels, ['4', 0])
  assert.deepEqual(workflow.prompt['8']!.inputs.mask, ['12', 0])
  assert.deepEqual(workflow.prompt['5']!.inputs.latent_image, ['8', 0])
  assert.deepEqual(workflow.prompt['12']!.inputs.image, ['10', 0])
  assert.equal(workflow.prompt['12']!.inputs.channel, 'red')
  assert.equal(workflow.prompt['7']!.class_type, 'VAEDecode')
  assert.deepEqual(workflow.prompt['7']!.inputs.samples, ['5', 0])
  assert.deepEqual(workflow.prompt['9']!.inputs.images, ['7', 0])

  const tooHigh = structuredClone(workflow)
  tooHigh.meta.denoise = 0.91
  await assert.rejects(async () => buildComfyPrompt(tooHigh, { image: 'canvas.png', positive: 'scene', mask: 'mask.png' }), /denoise/)
})

test('fidelity workflow keeps its original 0.35 ceiling and rejects 0.36', async () => {
  const workflow = await loadComfyWorkflow(fidelityWorkflowPath)
  assert.equal(workflow.meta.id, 'product-fidelity-v1')
  assert.doesNotThrow(() => buildComfyPrompt(workflow, { image: 'product.png', positive: 'product', denoise: workflow.meta.denoise }))
  assert.throws(() => buildComfyPrompt(workflow, { image: 'product.png', positive: 'product', denoise: 0.36 }), /denoise/)
  const atCeiling = structuredClone(workflow)
  atCeiling.meta.denoise = 0.35
  assert.doesNotThrow(() => buildComfyPrompt(atCeiling, { image: 'product.png', positive: 'product', denoise: 0.35 }))
  assert.throws(() => buildComfyPrompt(atCeiling, { image: 'product.png', positive: 'product', denoise: 0.36 }), /denoise/)
})

test('buildComfyPrompt binds canvas and mask without mutating the workflow definition', async () => {
  const workflow = await loadComfyWorkflow(sceneWorkflowPath)
  const before = structuredClone(workflow)
  const prompt = buildComfyPrompt(workflow, {
    image: 'uploaded-canvas.png', mask: 'uploaded-mask.png', positive: 'background only', negative: 'text', seed: 7, width: 160, height: 120, denoise: 0.8,
  }) as Record<string, ComfyWorkflowNode>
  assert.equal(prompt['1']!.inputs.image, 'uploaded-canvas.png')
  assert.equal(prompt['10']!.inputs.image, 'uploaded-mask.png')
  assert.equal(prompt['5']!.inputs.seed, 7)
  assert.equal(prompt['5']!.inputs.denoise, 0.8)
  assert.deepEqual(workflow, before)
  assert.throws(() => buildComfyPrompt(workflow, { image: 'canvas.png', positive: 'scene', mask: '' }), /mask/)
})

test('scene workflow aligns canvas and generated dimensions to 8 pixels', async () => {
  const workflow = await loadComfyWorkflow(sceneWorkflowPath)
  const prompt = buildComfyPrompt(workflow, {
    image: 'canvas.png', mask: 'mask.png', positive: 'scene', width: 886, height: 1182,
  }) as Record<string, ComfyWorkflowNode>
  assert.equal(prompt['4']!.inputs.width, 880)
  assert.equal(prompt['4']!.inputs.height, 1176)
})

test('scene segmentation follows textured gradient backgrounds without protecting them as product', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-gradient-'))
  try {
    const sourcePath = join(directory, 'gradient-product.png')
    const background = Buffer.alloc(200 * 200 * 4)
    for (let y = 0; y < 200; y++) {
      for (let x = 0; x < 200; x++) {
        const offset = (y * 200 + x) * 4
        background[offset] = Math.round(40 + (90 * x) / 199)
        background[offset + 1] = Math.round(60 + (90 * x) / 199)
        background[offset + 2] = Math.round(75 + (90 * x) / 199)
        background[offset + 3] = 255
      }
    }
    const product = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><circle cx="40" cy="40" r="39" fill="#c43030"/></svg>')).png().toBuffer()
    await sharp(background, { raw: { width: 200, height: 200, channels: 4 } })
      .composite([{ input: product, left: 60, top: 60 }]).png().toFile(sourcePath)
    const result = await createSceneCanvas({ sourcePath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 })
    const canvas = await sharp(result.imagePath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.ok([canvas.data[0]!, canvas.data[1]!, canvas.data[2]!].every((channel) => channel > 230), 'model canvas must start as a bright opaque scene base')
    const productLayer = await sharp(result.productLayerPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.equal(productLayer.data[3], 0, 'gradient top-left background must not enter the product layer')
    assert.equal(productLayer.data[(119 * 160 + 159) * 4 + 3], 0, 'gradient bottom-right background must not enter the product layer')
    assert.equal(productLayer.data[(60 * 160 + 80) * 4 + 3], 255, 'product center must remain protected')
    assert.ok(result.productCoverage > 0.02 && result.productCoverage < 0.18)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('scene segmentation stops shallow antialias ramps from consuming a thin necklace', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#f5f2ec"/><ellipse cx="400" cy="430" rx="190" ry="250" fill="none" stroke="#b08d57" stroke-width="18"/><circle cx="400" cy="680" r="70" fill="#d4af37"/></svg>'
  const source = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const segmented = segmentProduct(source.data, source.info.width, source.info.height)

  assert.ok(segmented.coverage > 0.15 && segmented.coverage < 0.28)
  assert.equal(segmented.mask[0], 0)
  assert.equal(segmented.mask[430 * 800 + 400], 255)
  assert.deepEqual(segmented.bbox, { left: 201, top: 171, right: 598, bottom: 749 })
})

test('white-background segmentation preserves enclosed highlights and creates canvas mask and product layer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-canvas-'))
  try {
    const sourcePath = await productFixture(directory)
    const result = await createSceneCanvas({ sourcePath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 })
    assert.equal(result.width, 160)
    assert.equal(result.height, 120)
    assert.equal(result.segmentationMethod, 'border-flood-fill')
    assert.ok(result.productCoverage > 0.18 && result.productCoverage < 0.20)
    assert.ok(result.maskCoverage > 0.80 && result.maskCoverage < 0.82)
    assert.equal(result.imagePath, join(directory, 'asset_scene_1-scene-canvas.png'))
    assert.equal(result.maskPath, join(directory, 'asset_scene_1-scene-mask.png'))
    assert.equal(result.productLayerPath, join(directory, 'asset_scene_1-product-layer.png'))
    assert.notDeepEqual(await readFile(result.imagePath), await readFile(result.productLayerPath))

    const canvas = await sharp(result.imagePath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.equal(canvas.info.channels, 4)
    assert.ok([canvas.data[0]!, canvas.data[1]!, canvas.data[2]!].every((channel) => channel > 230), 'canvas corner must be a bright opaque scene base')
    const productLayer = await sharp(result.productLayerPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const center = ((60 * 160) + 80) * 4
    assert.equal(productLayer.data[3], 0, 'product layer corner must be transparent')
    assert.equal(productLayer.data[center + 3], 255, 'product center must be opaque')
    assert.equal(productLayer.data[center], 255, 'enclosed white highlight must remain part of the product')
    assert.equal(productLayer.data[center + 1], 255)
    assert.equal(productLayer.data[center + 2], 255)

    const mask = await sharp(result.maskPath).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.equal(mask.info.channels, 3)
    const maskCorner = 0
    const maskCenter = (60 * 160 + 80) * 3
    assert.deepEqual([...mask.data.subarray(maskCorner, maskCorner + 3)], [255, 255, 255])
    assert.deepEqual([...mask.data.subarray(maskCenter, maskCenter + 3)], [0, 0, 0])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('provided RGBA mask uses its alpha plane instead of opaque RGB values', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-alpha-mask-'))
  try {
    const sourcePath = await productFixture(directory)
    const maskPath = join(directory, 'alpha-mask.png')
    const mask = Buffer.alloc(200 * 200 * 4)
    for (let index = 0; index < 200 * 200; index++) {
      mask[index * 4] = 255
      mask[index * 4 + 1] = 255
      mask[index * 4 + 2] = 255
    }
    for (let y = 40; y < 160; y++) for (let x = 50; x < 150; x++) mask[(y * 200 + x) * 4 + 3] = 255
    await sharp(mask, { raw: { width: 200, height: 200, channels: 4 } }).png().toFile(maskPath)
    const result = await createSceneCanvas({ sourcePath, maskPath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 })
    const layer = await sharp(result.productLayerPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.equal(layer.data[3], 0, 'transparent mask pixels must stay outside the product layer')
    assert.ok(layer.data.some((value, index) => index % 4 === 3 && value > 0), 'opaque mask region must protect source pixels')
    assert.equal(result.segmentationMethod, 'provided-mask')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('white-background rendering segments connected source background before compositing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-white-background-segment-'))
  try {
    const sourcePath = join(directory, 'table-product.png')
    const product = await sharp({ create: { width: 80, height: 100, channels: 4, background: '#b82f35' } }).png().toBuffer()
    await sharp({ create: { width: 200, height: 200, channels: 4, background: '#806040' } })
      .composite([{ input: product, left: 60, top: 50 }]).png().toFile(sourcePath)
    const outputPath = join(directory, 'white-background.png')
    await renderAsset({
      assetSpec: assetSpec({ id: 'asset_white_segment', role: 'white-background', width: 160, height: 160, sceneVariant: undefined }),
      sourceImagePath: sourcePath,
      outputPath,
    })
    const output = await sharp(outputPath).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.deepEqual([...output.data.subarray(0, 3)], [255, 255, 255], 'the canvas corner must be white rather than the source table')
    const center = (80 * output.info.width + 80) * 3
    assert.ok(output.data[center]! > 150 && output.data[center + 1]! < 100, 'source product pixels must remain visible')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('white-background rendering normalizes grayscale and CMYK sources to RGBA', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-white-background-colourspace-'))
  try {
    const product = await sharp({ create: { width: 80, height: 100, channels: 3, background: '#202020' } }).png().toBuffer()
    const source = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#ffffff' } })
      .composite([{ input: product, left: 60, top: 50 }]).png().toBuffer()
    for (const space of ['b-w', 'cmyk']) {
      const sourcePath = join(directory, space + '.tif')
      await sharp(source).toColourspace(space).tiff().toFile(sourcePath)
      const outputPath = join(directory, space + '-white.png')
      await renderAsset({
        assetSpec: assetSpec({ id: 'asset_white_colourspace', role: 'white-background', width: 160, height: 160, sceneVariant: undefined }),
        sourceImagePath: sourcePath,
        outputPath,
      })
      const output = await sharp(outputPath).removeAlpha().raw().toBuffer({ resolveWithObject: true })
      assert.deepEqual([...output.data.subarray(0, 3)], [255, 255, 255])
      const center = (80 * output.info.width + 80) * 3
      assert.ok(output.data[center]! < 100, space + ' must preserve the dark product at the center')
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('white-background rendering refuses a sparse fragmented foreground mask', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-white-background-sparse-mask-'))
  try {
    const sourcePath = join(directory, 'thin-foreground.png')
    const path = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><path d="M50 50 L150 50 L50 150 L150 150" fill="none" stroke="#c43030" stroke-width="6"/></svg>')
    await sharp({ create: { width: 200, height: 200, channels: 4, background: '#707070' } })
      .composite([{ input: path }]).png().toFile(sourcePath)
    await assert.rejects(renderAsset({
      assetSpec: assetSpec({ id: 'asset_white_sparse', role: 'white-background', width: 160, height: 160, sceneVariant: undefined }),
      sourceImagePath: sourcePath,
      outputPath: join(directory, 'white-background.png'),
    }), /segmentation is too sparse to render safely/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('scene bases keep bright backgrounds and distinct studio floor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-bases-'))
  try {
    const sourcePath = await productFixture(directory)
    const sceneIds = ['neutral-studio', 'warm-linen', 'cool-stone', 'soft-lifestyle'] as const
    for (const sceneId of sceneIds) {
      const id = 'asset_' + sceneId.replaceAll('-', '_')
      const result = await createSceneCanvas({ sourcePath, outputDir: directory, assetSpec: assetSpec({ id, sceneVariant: variant({ sceneId }) }), width: 160, height: 120 })
      const canvas = await sharp(result.imagePath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
      const top = [...canvas.data.subarray(0, 3)]
      const bottomOffset = (119 * 160 + 159) * 4
      const bottom = [...canvas.data.subarray(bottomOffset, bottomOffset + 3)]
      assert.ok(top.every((channel) => channel > 230), sceneId + ' top corner must be bright')
      assert.ok(bottom.reduce((sum, value) => sum + value, 0) / 3 > 195, sceneId + ' bottom corner must not be murky')
      if (sceneId === 'neutral-studio') {
        assert.ok(top.reduce((sum, value) => sum + value, 0) > bottom.reduce((sum, value) => sum + value, 0) + 8, 'studio floor must be visually distinct from the backdrop')
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('scene grading lifts dark generated backgrounds without changing dimensions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-grade-'))
  try {
    const scenePath = join(directory, 'dark-scene.png')
    await sharp({ create: { width: 160, height: 120, channels: 3, background: '#505050' } }).png().toFile(scenePath)
    const before = await sharp(scenePath).stats()
    const beforeMean = before.channels.slice(0, 3).reduce((sum, channel) => sum + channel.mean, 0) / 3
    const gradedPath = await gradeSceneBackground({ scenePath, sceneId: 'neutral-studio' })
    assert.notEqual(gradedPath, scenePath, 'grading must write a new path to avoid stale same-file reads')
    const after = await sharp(gradedPath).stats()
    const afterMean = after.channels.slice(0, 3).reduce((sum, channel) => sum + channel.mean, 0) / 3
    assert.ok(afterMean > beforeMean + 60, 'dark scene mean luminance must be lifted into a bright range')
    const metadata = await sharp(gradedPath).metadata()
    assert.equal(metadata.width, 160)
    assert.equal(metadata.height, 120)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('scene grading warms bright lifestyle backgrounds without lifting them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-warm-grade-'))
  try {
    const scenePath = join(directory, 'bright-scene.png')
    await sharp({ create: { width: 160, height: 120, channels: 3, background: '#d8d8d8' } }).png().toFile(scenePath)
    const before = await sharp(scenePath).stats()
    const beforeMean = before.channels.slice(0, 3).reduce((sum, channel) => sum + channel.mean, 0) / 3
    const gradedPath = await gradeSceneBackground({ scenePath, sceneId: 'soft-lifestyle' })
    assert.notEqual(gradedPath, scenePath, 'warm grading must write a new path even when the scene is already bright')
    const after = await sharp(gradedPath).stats()
    const afterMean = after.channels.slice(0, 3).reduce((sum, channel) => sum + channel.mean, 0) / 3
    assert.ok(afterMean < beforeMean + 10, 'bright lifestyle scenes must not be aggressively lifted')
    assert.ok(after.channels[0]!.mean > after.channels[2]!.mean + 10, 'lifestyle grading must shift bright neutral scenes toward warm tones')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('scene mask repaints non-product corners inside an irregular product bounding box', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-shape-'))
  try {
    const sourcePath = join(directory, 'circle.png')
    const circle = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><circle cx="40" cy="40" r="39" fill="#c43030"/></svg>')).png().toBuffer()
    await sharp({ create: { width: 200, height: 200, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0 } } })
      .composite([{ input: circle, left: 60, top: 60 }]).png().toFile(sourcePath)
    const result = await createSceneCanvas({ sourcePath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 })
    const mask = await sharp(result.maskPath).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    const bboxCorner = (30 * 160 + 50) * 3
    const center = (60 * 160 + 80) * 3
    assert.deepEqual([...mask.data.subarray(bboxCorner, bboxCorner + 3)], [255, 255, 255], 'transparent bbox corner must be repainted')
    assert.deepEqual([...mask.data.subarray(center, center + 3)], [0, 0, 0], 'product center must be protected')
    assert.ok(result.productCoverage > 0.02 && result.productCoverage < 0.18, 'shape coverage must be below bbox coverage')
    assert.ok(Math.abs(result.productCoverage + result.maskCoverage - 1) < 1e-12)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('scene segmentation ignores border-connected background artifacts without expanding the product bbox', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-border-artifact-'))
  try {
    const sourcePath = join(directory, 'border-artifact.png')
    const circle = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><circle cx="40" cy="40" r="39" fill="#c43030"/></svg>')).png().toBuffer()
    const woodStrip = await sharp({ create: { width: 40, height: 40, channels: 4, background: '#8b5a2b' } }).png().toBuffer()
    await sharp({ create: { width: 200, height: 200, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0 } } })
      .composite([{ input: circle, left: 60, top: 60 }, { input: woodStrip, left: 160, top: 0 }]).png().toFile(sourcePath)
    const result = await createSceneCanvas({ sourcePath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 })
    const productLayer = await sharp(result.productLayerPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const mask = await sharp(result.maskPath).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    const artifactOffset = (30 * 160 + 150) * 4
    const artifactMaskOffset = (30 * 160 + 150) * 3
    const centerOffset = (60 * 160 + 80) * 4
    assert.equal(productLayer.data[artifactOffset + 3], 0, 'border-connected wood strip must not enter the product layer')
    assert.deepEqual([...mask.data.subarray(artifactMaskOffset, artifactMaskOffset + 3)], [255, 255, 255], 'discarded artifact area must remain repaintable')
    assert.equal(productLayer.data[centerOffset + 3], 255, 'interior product must remain protected')
    assert.ok(result.productCoverage > 0.02 && result.productCoverage < 0.18, 'coverage must reflect the product rather than the border artifact')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('provided source masks stay pixel-aligned during raw-buffer cropping', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-mask-align-'))
  try {
    const sourcePath = join(directory, 'source.png')
    const maskPath = join(directory, 'mask.png')
    const product = await sharp({ create: { width: 80, height: 80, channels: 3, background: '#c43030' } }).png().toBuffer()
    await sharp({ create: { width: 200, height: 200, channels: 3, background: '#336699' } })
      .composite([{ input: product, left: 60, top: 60 }]).png().toFile(sourcePath)
    await sharp({ create: { width: 200, height: 200, channels: 3, background: '#000000' } })
      .composite([{ input: await sharp({ create: { width: 80, height: 80, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 60, top: 60 }])
      .png().toFile(maskPath)
    const result = await createSceneCanvas({ sourcePath, maskPath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 })
    const layer = await sharp(result.productLayerPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    let visible = 0
    let blueLeaks = 0
    for (let offset = 0; offset < layer.data.length; offset += 4) {
      if (layer.data[offset + 3] === 0) continue
      visible++
      if (layer.data[offset + 2]! > layer.data[offset]! + 20) blueLeaks++
    }
    assert.ok(visible > 1000)
    assert.equal(blueLeaks, 0, 'cropping must not admit blue source background into the product layer')
    assert.equal(result.segmentationMethod, 'provided-mask')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('compositeProductLayer restores every opaque product pixel exactly when relighting is disabled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-composite-'))
  try {
    const sourcePath = await productFixture(directory)
    const result = await createSceneCanvas({ sourcePath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 })
    const scenePath = join(directory, 'generated-scene.png')
    const outputPath = join(directory, 'composed.png')
    await sharp({ create: { width: 160, height: 120, channels: 3, background: '#336699' } }).png().toFile(scenePath)
    await compositeProductLayer({ scenePath, productLayerPath: result.productLayerPath, outputPath, realism: { productRelight: { strength: 0 } } })
    const [product, composed] = await Promise.all([
      sharp(result.productLayerPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
      sharp(outputPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    ])
    let checked = 0
    for (let offset = 0; offset < product.data.length; offset += 4) {
      if (product.data[offset + 3] !== 255) continue
      assert.deepEqual([...composed.data.subarray(offset, offset + 4)], [...product.data.subarray(offset, offset + 4)])
      checked += 1
    }
    assert.ok(checked > 3000)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider scene branch uploads canvas and mask, keeps the supplied positive prompt, inpaints background, and recomposes the product', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-provider-'))
  try {
    const sourcePath = await productFixture(directory)
    const generated = await sharp({ create: { width: 160, height: 120, channels: 3, background: '#446688' } }).png().toBuffer()
    const sourceMask = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#000000' } })
      .composite([{ input: await sharp({ create: { width: 80, height: 80, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 60, top: 60 }])
      .png().toBuffer()
    const calls: Array<{ path: string; method: string; body: BodyInit | null | undefined }> = []
    let uploadCount = 0
    let historyCount = 0
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      calls.push({ path: url.pathname, method, body: init?.body })
      if (url.pathname === '/upload/image') {
        uploadCount += 1
        const name = uploadCount === 1 ? 'source.png' : uploadCount === 2 ? 'canvas.png' : 'mask.png'
        return json({ name, subfolder: 'scene', type: 'input' })
      }
      if (url.pathname === '/prompt') {
        const nodes = promptNodes(init?.body)
        return json({ prompt_id: nodes['2']?.class_type === 'RMBG' ? 'mask-prompt' : 'scene-prompt' })
      }
      if (url.pathname === '/history/mask-prompt') {
        historyCount += 1
        if (historyCount === 1) return json({})
        return json({ 'mask-prompt': { status: { status_str: 'success' }, outputs: { '3': { images: [{ filename: 'source-mask.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.pathname === '/history/scene-prompt') {
        return json({ 'scene-prompt': { status: { status_str: 'success' }, outputs: { '9': { images: [{ filename: 'generated.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.pathname === '/view') {
        const bytes = url.searchParams.get('filename') === 'source-mask.png' ? sourceMask : generated
        return new Response(new Blob([new Uint8Array(bytes)]), { headers: { 'content-type': 'image/png' } })
      }
      throw new Error('Unexpected route: ' + url.pathname)
    }) as typeof fetch
    const provider = new ComfyProvider({ outputDir: directory, sceneWorkflowPath, fetchImpl, pollIntervalMs: 1 })
    assert.equal(provider.capabilities.maskInpaint, true)
    const result = await provider.generate(request(sourcePath, assetSpec()), { now: () => new Date('2026-12-01T00:00:00.000Z') })
    const uploadCalls = calls.filter((call) => call.path === '/upload/image')
    assert.equal(uploadCount, 3)
    assert.deepEqual(uploadCalls.map((call) => call.method + ' ' + call.path), ['POST /upload/image', 'POST /upload/image', 'POST /upload/image'])
    const sourceForm = uploadCalls[0]!.body as FormData
    const canvasForm = uploadCalls[1]!.body as FormData
    const maskForm = uploadCalls[2]!.body as FormData
    assert.equal((sourceForm.get('image') as File).name, 'product.png')
    assert.equal((canvasForm.get('image') as File).name, 'asset_scene_1-scene-canvas.png')
    assert.equal((maskForm.get('image') as File).name, 'asset_scene_1-scene-mask.png')
    const scenePromptCall = calls.filter((call) => call.path === '/prompt').at(-1)!
    const nodes = promptNodes(scenePromptCall.body)
    assert.equal(nodes['1']!.inputs.image, 'scene/canvas.png')
    assert.equal(nodes['10']!.inputs.image, 'scene/mask.png')
    assert.equal(nodes['5']!.inputs.denoise, 0.8)
    const positiveText = String(nodes['2']!.inputs.text)
    assert.match(positiveText, /SCENE_POSITIVE_SOURCE_MARKER/, 'the supplied positive prompt must reach the scene workflow')
    assert.match(positiveText, /Bright high-key airy background only/, 'background-only safety suffix must still apply')
    assert.doesNotMatch(positiveText, /Bright warm beige linen tabletop|SCENE_SUBJECT_LOCK_SHOULD_NOT_APPEAR|本地标题/, 'brief-only text and subject locks must not replace the positive prompt')
    assert.match(String(nodes['3']!.inputs.text), /duplicate product|altered product|text/)
    assert.doesNotMatch(String(nodes['2']!.inputs.text) + ' ' + String(nodes['3']!.inputs.text), /[\u3400-\u9fff]/)
    assert.equal(result.workflowId, 'product-scene-variants-v2')
    assert.equal(result.provenance.promptVersion, 'product-scene-variants-v2')
    assert.match(result.warnings.join(' '), /蒙版白区覆盖率/)
    assert.deepEqual((await readdir(join(directory, 'assets'))).sort(), [
      'asset_scene_1-composed.png',
      'asset_scene_1-product-layer.png',
      'asset_scene_1-source-mask.png',
      'asset_scene_1.png',
    ], 'scene preprocessing must keep the cached source mask, the published asset and the fusion references review needs')
    assert.ok((await stat(result.outputPaths[0]!)).size > 0)
    assert.equal(provider.getCallCount(), 1, 'one generation attempt')
    assert.equal(provider.getPromptSubmitCount(), 2, 'one RMBG preprocessing prompt plus one scene generation prompt')
    assert.equal(result.usage.promptSubmitAttempts, 2)
    const second = await provider.generate(request(sourcePath, assetSpec({ id: 'asset_scene_2' })), { now: () => new Date('2026-12-01T00:00:01.000Z') })
    assert.equal(uploadCount, 5, 'the second asset reuses the cached RMBG source mask')
    assert.equal(provider.getCallCount(), 2)
    assert.equal(provider.getPromptSubmitCount(), 3, 'the cached mask adds only one scene prompt submission')
    assert.equal(second.usage.promptSubmitAttempts, 1)
    assert.ok((await stat(second.outputPaths[0]!)).size > 0)
    assert.deepEqual((await readdir(join(directory, 'assets'))).sort(), [
      'asset_scene_1-composed.png',
      'asset_scene_1-product-layer.png',
      'asset_scene_1-source-mask.png',
      'asset_scene_1.png',
      'asset_scene_2-composed.png',
      'asset_scene_2-product-layer.png',
      'asset_scene_2.png',
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('scene canvas fails clearly for unreadable source images and unsafe segmentation coverage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-scene-errors-'))
  try {
    await assert.rejects(createSceneCanvas({ sourcePath: join(directory, 'missing.png'), outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 }), /cannot read source image/)
    const emptyPath = join(directory, 'empty.png')
    await sharp({ create: { width: 100, height: 100, channels: 3, background: '#ffffff' } }).png().toFile(emptyPath)
    await assert.rejects(createSceneCanvas({ sourcePath: emptyPath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 }), /product coverage/)
    const wrongMaskPath = join(directory, 'wrong-mask.png')
    await sharp({ create: { width: 120, height: 120, channels: 3, background: '#ffffff' } }).png().toFile(wrongMaskPath)
    await assert.rejects(createSceneCanvas({ sourcePath: emptyPath, maskPath: wrongMaskPath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 }), /dimensions must match/)
    const fullMaskPath = join(directory, 'full-mask.png')
    await sharp({ create: { width: 100, height: 100, channels: 3, background: '#ffffff' } }).png().toFile(fullMaskPath)
    await assert.rejects(createSceneCanvas({ sourcePath: emptyPath, maskPath: fullMaskPath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 }), /product coverage/)
    const borderProductPath = join(directory, 'border-product.png')
    const borderProduct = await sharp({ create: { width: 80, height: 30, channels: 4, background: '#c43030' } }).png().toBuffer()
    await sharp({ create: { width: 100, height: 100, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0 } } })
      .composite([{ input: borderProduct, left: 10, top: 0 }]).png().toFile(borderProductPath)
    await assert.rejects(createSceneCanvas({ sourcePath: borderProductPath, outputDir: directory, assetSpec: assetSpec(), width: 160, height: 120 }), /touches the source border/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
