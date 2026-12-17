import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { z } from 'zod'
import type { AssetSpec, GenerationResult, ReviewReport } from '../core/types.ts'
import {
  FIDELITY_CHECK_KEYS,
  fidelityCaseSchema,
  type FidelityCase,
  type FidelityCheckKey,
  type FidelityFileInspection,
  type FidelityManualReview,
  type FidelityPipelineResult,
} from './fidelity.ts'

/**
 * Offline fidelity fixtures use code-generated pixel art so the regression is
 * self-contained. They exercise only the local evidence rules and manual-review
 * gates; they are not real product photos and cannot prove visual fidelity or
 * replace human acceptance.
 */
export const SYNTHETIC_FIDELITY_EVIDENCE_CLASS = 'synthetic-test-only' as const
export const SYNTHETIC_FIDELITY_NOTICE = '本文件中的源图和产物均由代码生成，是简单像素合成测试图，仅用于离线 fidelity 规则回归；不是真实商品照片，不能作为真实视觉质量、保真或交付验收证据。'

export const SYNTHETIC_FIDELITY_FAMILIES = [
  'slim-multi-part',
  'food-multi-subject',
  'boxed-rectangular',
  'electronics-home',
] as const

export const SYNTHETIC_SHAPE_KINDS = [
  'slim-hair-clip-pair',
  'slim-beaded-bracelet',
  'food-pepper-crate',
  'boxed-gift-box',
  'electronics-desk-lamp',
] as const

export const SYNTHETIC_PIPELINE_FAULTS = [
  'source-hash-drift',
  'provider-mode-non-comfyui',
  'cloud-call',
  'usage-successes-mismatch',
  'usage-provider-calls-mismatch',
  'usage-attempts-mismatch',
  'missing-generation',
  'main-provider-fallback',
  'wrong-workflow',
  'missing-provenance',
  'missing-main-output',
  'small-main-output',
  'wrong-main-dimensions',
  'missing-local-review',
  'wrong-white-provider',
] as const

export const SYNTHETIC_MAIN_ASSET_DIMENSIONS = { width: 360, height: 360 } as const
export const SYNTHETIC_WHITE_ASSET_DIMENSIONS = { width: 240, height: 240 } as const

const SHAPE_KIND_FAMILY: Record<(typeof SYNTHETIC_SHAPE_KINDS)[number], (typeof SYNTHETIC_FIDELITY_FAMILIES)[number]> = {
  'slim-hair-clip-pair': 'slim-multi-part',
  'slim-beaded-bracelet': 'slim-multi-part',
  'food-pepper-crate': 'food-multi-subject',
  'boxed-gift-box': 'boxed-rectangular',
  'electronics-desk-lamp': 'electronics-home',
}

const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Expected a #rrggbb color')

export const syntheticImageSpecSchema = z.object({
  width: z.number().int().min(64).max(1024),
  height: z.number().int().min(64).max(1024),
  background: hexColorSchema,
  foreground: hexColorSchema,
  accent: hexColorSchema,
}).strict()

export type SyntheticImageSpec = z.infer<typeof syntheticImageSpecSchema>

export const offlineFidelityCaseSchema = z.object({
  id: fidelityCaseSchema.shape.id,
  label: z.string().min(1),
  categoryId: z.string().min(1),
  family: z.enum(SYNTHETIC_FIDELITY_FAMILIES),
  shapeKind: z.enum(SYNTHETIC_SHAPE_KINDS),
  headline: z.string().min(1).optional(),
  subline: z.string().min(1).optional(),
  syntheticImage: syntheticImageSpecSchema,
  expected: fidelityCaseSchema.shape.expected,
  manualFailure: z.object({
    check: z.enum(FIDELITY_CHECK_KEYS),
    note: z.string().min(1),
  }).strict(),
}).strict().superRefine((value, context) => {
  if (SHAPE_KIND_FAMILY[value.shapeKind] !== value.family) {
    context.addIssue({
      code: 'custom',
      path: ['family'],
      message: `Shape kind ${value.shapeKind} belongs to ${SHAPE_KIND_FAMILY[value.shapeKind]}, not ${value.family}`,
    })
  }
})

export type OfflineFidelityCase = z.infer<typeof offlineFidelityCaseSchema>

export const offlineFidelityFaultSampleSchema = z.object({
  fault: z.enum(SYNTHETIC_PIPELINE_FAULTS),
  label: z.string().min(1),
  expectedFailedCodes: z.array(z.string().min(1)).min(1),
  note: z.string().min(1).optional(),
}).strict()

export type OfflineFidelityFaultSample = z.infer<typeof offlineFidelityFaultSampleSchema>

export const offlineFidelityFixturesFileSchema = z.object({
  schemaVersion: z.literal(1),
  evidenceClass: z.literal(SYNTHETIC_FIDELITY_EVIDENCE_CLASS),
  notice: z.string().min(1),
  cases: z.array(offlineFidelityCaseSchema).min(1),
  faults: z.array(offlineFidelityFaultSampleSchema).min(1),
}).strict().superRefine((file, context) => {
  const caseIds = new Set<string>()
  for (const item of file.cases) {
    if (caseIds.has(item.id)) {
      context.addIssue({ code: 'custom', path: ['cases'], message: `Duplicate offline fidelity case id: ${item.id}` })
    }
    caseIds.add(item.id)
  }
  const faults = new Set<string>()
  for (const item of file.faults) {
    if (faults.has(item.fault)) {
      context.addIssue({ code: 'custom', path: ['faults'], message: `Duplicate offline fidelity fault: ${item.fault}` })
    }
    faults.add(item.fault)
  }
})

export type OfflineFidelityFixturesFile = z.infer<typeof offlineFidelityFixturesFileSchema>

export async function loadOfflineFidelityFixtures(path: string): Promise<OfflineFidelityFixturesFile> {
  const raw = JSON.parse(await readFile(path, 'utf8')) as unknown
  return offlineFidelityFixturesFileSchema.parse(raw)
}

type Rgb = readonly [number, number, number]

function parseHexColor(value: string): Rgb {
  return [
    Number.parseInt(value.slice(1, 3), 16),
    Number.parseInt(value.slice(3, 5), 16),
    Number.parseInt(value.slice(5, 7), 16),
  ]
}

function mixColors(left: Rgb, right: Rgb, weight: number): Rgb {
  const inverse = 1 - weight
  return [
    Math.round(left[0] * inverse + right[0] * weight),
    Math.round(left[1] * inverse + right[1] * weight),
    Math.round(left[2] * inverse + right[2] * weight),
  ]
}

class PixelCanvas {
  readonly data: Buffer
  readonly width: number
  readonly height: number

  constructor(width: number, height: number, background: Rgb, seed: number) {
    this.width = width
    this.height = height
    this.data = Buffer.alloc(width * height * 3)
    const blockSize = 4
    for (let blockY = 0; blockY < height; blockY += blockSize) {
      for (let blockX = 0; blockX < width; blockX += blockSize) {
        const shade = (blockX * 17 + blockY * 31 + seed * 13) % 4
        this.fillRect(
          blockX,
          blockY,
          Math.min(blockSize, width - blockX),
          Math.min(blockSize, height - blockY),
          [Math.max(0, background[0] - shade), Math.max(0, background[1] - shade), Math.max(0, background[2] - shade)],
        )
      }
    }
  }

  setPixel(x: number, y: number, color: Rgb): void {
    const px = Math.round(x)
    const py = Math.round(y)
    if (px < 0 || py < 0 || px >= this.width || py >= this.height) return
    const offset = (py * this.width + px) * 3
    this.data[offset] = color[0]
    this.data[offset + 1] = color[1]
    this.data[offset + 2] = color[2]
  }

  fillRect(x: number, y: number, width: number, height: number, color: Rgb): void {
    const startX = Math.round(x)
    const startY = Math.round(y)
    const endX = startX + Math.round(width)
    const endY = startY + Math.round(height)
    for (let py = startY; py < endY; py += 1) {
      for (let px = startX; px < endX; px += 1) this.setPixel(px, py, color)
    }
  }

  fillEllipse(centerX: number, centerY: number, radiusX: number, radiusY: number, color: Rgb): void {
    const rx = Math.max(1, Math.round(radiusX))
    const ry = Math.max(1, Math.round(radiusY))
    const cx = Math.round(centerX)
    const cy = Math.round(centerY)
    for (let py = cy - ry; py <= cy + ry; py += 1) {
      for (let px = cx - rx; px <= cx + rx; px += 1) {
        const nx = (px - cx) / rx
        const ny = (py - cy) / ry
        if (nx * nx + ny * ny <= 1) this.setPixel(px, py, color)
      }
    }
  }

  fillCircle(centerX: number, centerY: number, radius: number, color: Rgb): void {
    this.fillEllipse(centerX, centerY, radius, radius, color)
  }
}

function drawSlimHairClipPair(canvas: PixelCanvas, spec: SyntheticImageSpec): void {
  const background = parseHexColor(spec.background)
  const foreground = parseHexColor(spec.foreground)
  const accent = parseHexColor(spec.accent)
  const highlight = mixColors(foreground, [255, 255, 255], 0.35)
  const barWidth = Math.max(8, Math.round(spec.width * 0.12))
  const barHeight = Math.round(spec.height * 0.62)
  const top = Math.round(spec.height * 0.18)
  for (const left of [Math.round(spec.width * 0.23), Math.round(spec.width * 0.61)]) {
    canvas.fillRect(left, top, barWidth, barHeight, foreground)
    canvas.fillRect(left + Math.round(barWidth * 0.32), top + 5, Math.max(2, Math.round(barWidth * 0.28)), barHeight - 10, highlight)
    const centerX = left + Math.floor(barWidth / 2)
    canvas.fillCircle(centerX - Math.round(barWidth * 0.55), top - Math.round(spec.height * 0.01), Math.round(barWidth * 0.42), accent)
    canvas.fillCircle(centerX + Math.round(barWidth * 0.55), top - Math.round(spec.height * 0.01), Math.round(barWidth * 0.42), accent)
    canvas.fillRect(centerX - Math.round(barWidth * 0.17), top - Math.round(spec.height * 0.03), Math.max(2, Math.round(barWidth * 0.34)), Math.round(spec.height * 0.06), accent)
  }
  canvas.fillRect(Math.round(spec.width * 0.1), Math.round(spec.height * 0.88), Math.round(spec.width * 0.8), 2, mixColors(background, foreground, 0.25))
}

function drawSlimBeadedBracelet(canvas: PixelCanvas, spec: SyntheticImageSpec): void {
  const background = parseHexColor(spec.background)
  const foreground = parseHexColor(spec.foreground)
  const accent = parseHexColor(spec.accent)
  const highlight = mixColors(foreground, [255, 255, 255], 0.65)
  const centerX = spec.width / 2
  const centerY = spec.height / 2
  const radiusX = spec.width * 0.31
  const radiusY = spec.height * 0.28
  const beadRadius = Math.max(4, Math.round(Math.min(spec.width, spec.height) * 0.065))
  const beads = 12
  for (let index = 0; index < beads; index += 1) {
    const angle = (index / beads) * Math.PI * 2
    const beadX = centerX + Math.cos(angle) * radiusX
    const beadY = centerY + Math.sin(angle) * radiusY
    canvas.fillCircle(beadX, beadY, beadRadius, foreground)
    canvas.fillCircle(beadX - beadRadius * 0.28, beadY - beadRadius * 0.28, Math.max(1, beadRadius * 0.3), highlight)
  }
  for (let step = 0; step < 6; step += 1) {
    canvas.fillCircle(
      centerX + radiusX * 0.72 + step * Math.max(3, Math.round(spec.width * 0.025)),
      centerY + radiusY * 0.72 + step * Math.max(3, Math.round(spec.height * 0.018)),
      Math.max(2, Math.round(beadRadius * 0.32)),
      accent,
    )
  }
  canvas.fillCircle(centerX - radiusX, centerY + 2, Math.max(2, Math.round(beadRadius * 0.45)), accent)
  canvas.fillRect(0, Math.round(spec.height * 0.9), spec.width, 1, mixColors(background, foreground, 0.2))
}

function drawFoodPepperCrate(canvas: PixelCanvas, spec: SyntheticImageSpec): void {
  const background = parseHexColor(spec.background)
  const foreground = parseHexColor(spec.foreground)
  const accent = parseHexColor(spec.accent)
  const highlight = mixColors(foreground, [255, 255, 255], 0.4)
  const crateX = Math.round(spec.width * 0.1)
  const crateY = Math.round(spec.height * 0.3)
  const crateWidth = Math.round(spec.width * 0.8)
  const crateHeight = Math.round(spec.height * 0.58)
  canvas.fillRect(crateX, crateY, crateWidth, crateHeight, accent)
  for (let y = crateY + Math.round(crateHeight * 0.2); y < crateY + crateHeight; y += Math.max(8, Math.round(crateHeight * 0.19))) {
    canvas.fillRect(crateX + 4, y, Math.max(2, crateWidth - 8), 2, mixColors(accent, background, 0.4))
  }
  const pepperRadius = Math.max(6, Math.round(Math.min(spec.width, spec.height) * 0.085))
  const rows: readonly (readonly [number, number, number])[] = [
    [0.22, 0.36, -0.04],
    [0.5, 0.32, 0.02],
    [0.78, 0.36, 0.05],
    [0.23, 0.6, 0.05],
    [0.52, 0.64, -0.02],
    [0.78, 0.6, -0.05],
  ]
  for (const [fractionX, fractionY, tilt] of rows) {
    const centerX = spec.width * fractionX
    const centerY = spec.height * fractionY
    canvas.fillEllipse(centerX, centerY, pepperRadius, Math.round(pepperRadius * 1.25), foreground)
    canvas.fillEllipse(centerX - pepperRadius * 0.28 + tilt * spec.width, centerY - pepperRadius * 0.35, Math.max(1, pepperRadius * 0.28), Math.max(2, pepperRadius * 0.55), highlight)
    canvas.fillRect(centerX - 2, centerY - pepperRadius * 1.55, 4, Math.max(3, Math.round(pepperRadius * 0.45)), accent)
  }
  canvas.fillRect(crateX, crateY + crateHeight - Math.round(crateHeight * 0.16), crateWidth, Math.max(4, Math.round(crateHeight * 0.16)), accent)
  canvas.fillRect(crateX, crateY + crateHeight - Math.round(crateHeight * 0.08), crateWidth, 2, mixColors(accent, background, 0.35))
}

function drawBoxedGiftBox(canvas: PixelCanvas, spec: SyntheticImageSpec): void {
  const background = parseHexColor(spec.background)
  const foreground = parseHexColor(spec.foreground)
  const accent = parseHexColor(spec.accent)
  const shadow = mixColors(foreground, [0, 0, 0], 0.35)
  const topFace = mixColors(foreground, [255, 255, 255], 0.25)
  const left = Math.round(spec.width * 0.2)
  const top = Math.round(spec.height * 0.32)
  const boxWidth = Math.round(spec.width * 0.6)
  const boxHeight = Math.round(spec.height * 0.48)
  const depth = Math.round(spec.height * 0.1)
  canvas.fillRect(left + Math.round(boxWidth * 0.1), top - depth, Math.round(boxWidth * 0.9), depth, topFace)
  canvas.fillRect(left + boxWidth, top - depth, Math.round(boxWidth * 0.08), boxHeight + depth, shadow)
  canvas.fillRect(left, top, boxWidth, boxHeight, foreground)
  canvas.fillRect(left + Math.round(boxWidth * 0.44), top - depth, Math.round(boxWidth * 0.11), boxHeight + depth, accent)
  canvas.fillRect(left, top + Math.round(boxHeight * 0.42), boxWidth, Math.round(boxHeight * 0.1), accent)
  canvas.fillRect(left + Math.round(boxWidth * 0.13), top + Math.round(boxHeight * 0.64), Math.round(boxWidth * 0.22), Math.round(boxHeight * 0.2), background)
  canvas.fillCircle(left + Math.round(boxWidth * 0.36), top - depth - Math.round(spec.height * 0.02), Math.round(spec.width * 0.06), accent)
  canvas.fillCircle(left + Math.round(boxWidth * 0.58), top - depth - Math.round(spec.height * 0.02), Math.round(spec.width * 0.06), accent)
  canvas.fillRect(left - Math.round(spec.width * 0.02), top + boxHeight, boxWidth + Math.round(spec.width * 0.12), Math.max(2, Math.round(spec.height * 0.015)), shadow)
}

function drawElectronicsDeskLamp(canvas: PixelCanvas, spec: SyntheticImageSpec): void {
  const background = parseHexColor(spec.background)
  const foreground = parseHexColor(spec.foreground)
  const accent = parseHexColor(spec.accent)
  const highlight = mixColors(accent, [255, 255, 255], 0.4)
  const baseX = Math.round(spec.width * 0.22)
  const baseY = Math.round(spec.height * 0.74)
  const baseWidth = Math.round(spec.width * 0.56)
  const baseHeight = Math.round(spec.height * 0.12)
  canvas.fillRect(baseX, baseY, baseWidth, baseHeight, foreground)
  canvas.fillRect(baseX + Math.round(baseWidth * 0.1), baseY + 2, Math.round(baseWidth * 0.8), 2, mixColors(foreground, background, 0.35))
  const stemX = Math.round(spec.width * 0.47)
  const stemWidth = Math.max(4, Math.round(spec.width * 0.06))
  canvas.fillRect(stemX, Math.round(spec.height * 0.34), stemWidth, Math.round(spec.height * 0.4), foreground)
  const shadeTop = Math.round(spec.height * 0.18)
  const shadeBottom = Math.round(spec.height * 0.38)
  const shadeTopHalf = Math.round(spec.width * 0.16)
  const shadeBottomHalf = Math.round(spec.width * 0.31)
  for (let y = shadeTop; y < shadeBottom; y += 1) {
    const progress = (y - shadeTop) / Math.max(1, shadeBottom - shadeTop - 1)
    const halfWidth = Math.round(shadeTopHalf + (shadeBottomHalf - shadeTopHalf) * progress)
    canvas.fillRect(spec.width / 2 - halfWidth, y, halfWidth * 2, 1, accent)
  }
  canvas.fillRect(Math.round(spec.width * 0.25), shadeBottom - 3, Math.round(spec.width * 0.5), 3, highlight)
  canvas.fillCircle(Math.round(spec.width * 0.35), baseY + Math.round(baseHeight * 0.5), Math.max(2, Math.round(spec.width * 0.025)), accent)
  canvas.fillRect(Math.round(spec.width * 0.72), baseY + baseHeight, Math.round(spec.width * 0.18), 2, accent)
  canvas.fillRect(Math.round(spec.width * 0.86), baseY + baseHeight, 2, Math.round(spec.height * 0.08), accent)
  canvas.fillRect(0, Math.round(spec.height * 0.9), spec.width, 1, mixColors(background, foreground, 0.2))
}

function drawSyntheticShape(canvas: PixelCanvas, shapeKind: (typeof SYNTHETIC_SHAPE_KINDS)[number], spec: SyntheticImageSpec): void {
  switch (shapeKind) {
    case 'slim-hair-clip-pair':
      drawSlimHairClipPair(canvas, spec)
      return
    case 'slim-beaded-bracelet':
      drawSlimBeadedBracelet(canvas, spec)
      return
    case 'food-pepper-crate':
      drawFoodPepperCrate(canvas, spec)
      return
    case 'boxed-gift-box':
      drawBoxedGiftBox(canvas, spec)
      return
    case 'electronics-desk-lamp':
      drawElectronicsDeskLamp(canvas, spec)
      return
  }
}

export async function renderSyntheticPixelImage(
  shapeKind: (typeof SYNTHETIC_SHAPE_KINDS)[number],
  image: SyntheticImageSpec,
  seed = 0,
): Promise<Buffer> {
  const spec = syntheticImageSpecSchema.parse(image)
  const canvas = new PixelCanvas(spec.width, spec.height, parseHexColor(spec.background), seed)
  drawSyntheticShape(canvas, shapeKind, spec)
  return sharp(canvas.data, {
    raw: { width: spec.width, height: spec.height, channels: 3 },
  }).png().toBuffer()
}

export interface SyntheticPixelFile {
  path: string
  sha256: string
  width: number
  height: number
  bytes: number
}

export async function writeSyntheticPixelImage(
  path: string,
  shapeKind: (typeof SYNTHETIC_SHAPE_KINDS)[number],
  image: SyntheticImageSpec,
  seed = 0,
): Promise<SyntheticPixelFile> {
  const bytes = await renderSyntheticPixelImage(shapeKind, image, seed)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
  const metadata = await sharp(bytes).metadata()
  return {
    path,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    width: metadata.width ?? image.width,
    height: metadata.height ?? image.height,
    bytes: bytes.byteLength,
  }
}

export interface MaterializedOfflineFidelityCase {
  spec: OfflineFidelityCase
  fidelityCase: FidelityCase
  sourceFile: SyntheticPixelFile
  synthetic: true
  notice: string
}

export async function materializeOfflineFidelityCase(specInput: OfflineFidelityCase, outputDir: string): Promise<MaterializedOfflineFidelityCase> {
  const spec = offlineFidelityCaseSchema.parse(specInput)
  const sourcePath = join(outputDir, spec.id + '-synthetic-source.png')
  const sourceFile = await writeSyntheticPixelImage(sourcePath, spec.shapeKind, spec.syntheticImage)
  const fidelityCase = fidelityCaseSchema.parse({
    id: spec.id,
    label: spec.label,
    categoryId: spec.categoryId,
    imagePath: sourceFile.path,
    imageSha256: sourceFile.sha256,
    ...(spec.headline === undefined ? {} : { headline: spec.headline }),
    ...(spec.subline === undefined ? {} : { subline: spec.subline }),
    expected: spec.expected,
  })
  return { spec, fidelityCase, sourceFile, synthetic: true, notice: SYNTHETIC_FIDELITY_NOTICE }
}

export interface MaterializedOfflineFidelityRun {
  result: FidelityPipelineResult
  files: Record<string, FidelityFileInspection>
  outputFiles: {
    main: SyntheticPixelFile
    white: SyntheticPixelFile
  }
  createdAt: string
}

export async function materializeOfflineFidelityRun(input: {
  fidelityCase: FidelityCase
  shapeKind: (typeof SYNTHETIC_SHAPE_KINDS)[number]
  sourceImage: SyntheticImageSpec
  outputDir: string
  createdAt?: string
}): Promise<MaterializedOfflineFidelityRun> {
  const createdAt = input.createdAt ?? '2026-12-17T00:00:00.000Z'
  const mainPath = join(input.outputDir, input.fidelityCase.id + '-main-square.png')
  const whitePath = join(input.outputDir, input.fidelityCase.id + '-white-background.png')
  const [mainFile, whiteFile] = await Promise.all([
    writeSyntheticPixelImage(mainPath, input.shapeKind, {
      width: SYNTHETIC_MAIN_ASSET_DIMENSIONS.width,
      height: SYNTHETIC_MAIN_ASSET_DIMENSIONS.height,
      background: '#ece6dc',
      foreground: input.sourceImage.foreground,
      accent: input.sourceImage.accent,
    }, 1),
    writeSyntheticPixelImage(whitePath, input.shapeKind, {
      width: SYNTHETIC_WHITE_ASSET_DIMENSIONS.width,
      height: SYNTHETIC_WHITE_ASSET_DIMENSIONS.height,
      background: '#ffffff',
      foreground: '#c6c6c6',
      accent: '#858585',
    }, 2),
  ])

  const assets: AssetSpec[] = [
    {
      id: 'main-square',
      kind: 'main',
      role: 'main-square',
      salesTask: '主图',
      width: SYNTHETIC_MAIN_ASSET_DIMENSIONS.width,
      height: SYNTHETIC_MAIN_ASSET_DIMENSIONS.height,
      sourceImageId: 'synthetic-source',
      requiredFacts: ['合成商品主体'],
      priority: 1,
    },
    {
      id: 'white-background',
      kind: 'main',
      role: 'white-background',
      salesTask: '白底图',
      width: SYNTHETIC_WHITE_ASSET_DIMENSIONS.width,
      height: SYNTHETIC_WHITE_ASSET_DIMENSIONS.height,
      sourceImageId: 'synthetic-source',
      requiredFacts: ['合成商品主体'],
      priority: 2,
    },
  ]

  const generations: GenerationResult[] = [
    {
      assetId: 'main-square',
      providerId: 'comfyui',
      workflowId: 'product-fidelity-v1',
      outputPaths: [mainFile.path],
      editableLayers: [],
      usage: { attempts: 1, successes: 1, cloudCalls: 0 },
      warnings: [],
      provenance: {
        inputHashes: [input.fidelityCase.imageSha256],
        promptVersion: 'offline-synthetic-fidelity-v1',
        createdAt,
      },
    },
    {
      assetId: 'white-background',
      providerId: 'sharp',
      outputPaths: [whiteFile.path],
      editableLayers: [],
      usage: { attempts: 1, successes: 1, cloudCalls: 0 },
      warnings: [],
      provenance: {
        inputHashes: [input.fidelityCase.imageSha256],
        promptVersion: 'offline-synthetic-fidelity-v1',
        createdAt,
      },
    },
  ]

  const reviews: ReviewReport[] = assets.map(() => ({
    status: 'passed',
    issues: [],
    checkedAt: createdAt,
    reviewer: 'local-rules',
  }))

  const result: FidelityPipelineResult = {
    assets,
    generations,
    reviews,
    outputDir: input.outputDir,
    createdAt,
    providerMode: 'comfyui',
    usage: { attempts: 2, successes: 2, cloudCalls: 0, providerCalls: 2 },
  }

  const files: Record<string, FidelityFileInspection> = {
    [mainFile.path]: {
      path: mainFile.path,
      exists: true,
      bytes: mainFile.bytes,
      width: SYNTHETIC_MAIN_ASSET_DIMENSIONS.width,
      height: SYNTHETIC_MAIN_ASSET_DIMENSIONS.height,
    },
    [whiteFile.path]: {
      path: whiteFile.path,
      exists: true,
      bytes: whiteFile.bytes,
      width: SYNTHETIC_WHITE_ASSET_DIMENSIONS.width,
      height: SYNTHETIC_WHITE_ASSET_DIMENSIONS.height,
    },
  }

  return { result, files, outputFiles: { main: mainFile, white: whiteFile }, createdAt }
}

export interface OfflineFidelityEvaluationFixture {
  result: FidelityPipelineResult
  files: Record<string, FidelityFileInspection>
  actualSourceSha256: string
}

export function applySyntheticPipelineFault(
  fault: (typeof SYNTHETIC_PIPELINE_FAULTS)[number],
  base: OfflineFidelityEvaluationFixture,
): OfflineFidelityEvaluationFixture {
  const next = structuredClone(base)
  const mainIndex = next.result.generations.findIndex((generation) => generation.assetId === 'main-square')
  const mainGeneration = mainIndex >= 0 ? next.result.generations[mainIndex] : undefined
  const mainPath = mainGeneration?.outputPaths[0]
  const mainFile = mainPath ? next.files[mainPath] : undefined
  const whiteIndex = next.result.generations.findIndex((generation) => generation.assetId === 'white-background')
  const whiteGeneration = whiteIndex >= 0 ? next.result.generations[whiteIndex] : undefined
  switch (fault) {
    case 'source-hash-drift':
      next.actualSourceSha256 = '0'.repeat(64)
      break
    case 'provider-mode-non-comfyui':
      next.result.providerMode = 'seedream'
      break
    case 'cloud-call':
      next.result.usage.cloudCalls = 1
      if (mainGeneration) mainGeneration.usage.cloudCalls = 1
      break
    case 'usage-successes-mismatch':
      next.result.usage.successes = 1
      break
    case 'usage-provider-calls-mismatch':
      next.result.usage.providerCalls = 1
      break
    case 'usage-attempts-mismatch':
      next.result.usage.attempts = 1
      break
    case 'missing-generation':
      if (mainIndex >= 0) {
        next.result.generations.splice(mainIndex, 1)
        next.result.reviews.splice(mainIndex, 1)
      }
      break
    case 'main-provider-fallback':
      if (mainGeneration) {
        mainGeneration.providerId = 'sharp'
        delete mainGeneration.workflowId
      }
      break
    case 'wrong-workflow':
      if (mainGeneration) mainGeneration.workflowId = 'wrong-workflow-v0'
      break
    case 'missing-provenance':
      if (mainGeneration) mainGeneration.provenance.inputHashes = []
      break
    case 'missing-main-output':
      if (mainPath) delete next.files[mainPath]
      break
    case 'small-main-output':
      if (mainFile) mainFile.bytes = 512
      break
    case 'wrong-main-dimensions':
      if (mainFile) {
        mainFile.width = 999
        mainFile.height = 999
      }
      break
    case 'missing-local-review': {
      const mainReview = mainIndex >= 0 ? next.result.reviews[mainIndex] : undefined
      if (mainReview) {
        mainReview.status = 'failed'
        mainReview.issues.push({
          severity: 'error',
          code: 'synthetic-fault',
          message: 'Synthetic offline fixture fault: local review failed',
          assetId: 'main-square',
        })
      }
      break
    }
    case 'wrong-white-provider':
      if (whiteGeneration) {
        whiteGeneration.providerId = 'comfyui'
      }
      break
  }
  return next
}

export function buildSyntheticManualReview(
  spec: OfflineFidelityCase,
  options: {
    failingCheck?: FidelityCheckKey | undefined
    decision?: FidelityManualReview['decision'] | undefined
    caseId?: string | undefined
    notes?: readonly string[] | undefined
  } = {},
): FidelityManualReview {
  const checks = Object.fromEntries(
    FIDELITY_CHECK_KEYS.map((key) => [key, key !== options.failingCheck]),
  ) as Record<FidelityCheckKey, boolean>
  const decision = options.decision ?? (options.failingCheck ? 'failed' : 'passed')
  return {
    schemaVersion: 1,
    caseId: options.caseId ?? spec.id,
    reviewer: 'synthetic-offline-fixture (not real human visual acceptance)',
    reviewedAt: '2026-12-17T00:00:00.000Z',
    decision,
    checks,
    notes: [SYNTHETIC_FIDELITY_NOTICE, ...(options.notes ?? [])],
  }
}
