import { access, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { reviewReportSchema } from '../../core/schemas.ts'
import type { AssetSpec, ReviewIssue, ReviewReport } from '../../core/types.ts'

function addIssue(issues: ReviewIssue[], severity: ReviewIssue['severity'], code: string, message: string, assetId: string): void {
  issues.push({ severity, code, message, assetId })
}

export interface SceneFusionMetrics {
  shadowPresence: number
  edgePollution: number
  scaleReasonableness: number
  productCoverage: number
  bottomRatio: number
  shadowDarkPixelRatio: number
  edgeBackgroundMatchRatio: number
  haloDeviationRatio: number
  reasons: string[]
}

function channelMedian(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!
}

function luminance(data: Buffer, offset: number): number {
  return data[offset]! * 0.2126 + data[offset + 1]! * 0.7152 + data[offset + 2]! * 0.0722
}

/**
 * Local, explainable fusion measurements. No model/network inference is used.
 * The product layer supplies the exact silhouette; the composed image supplies
 * shadow, halo and scale evidence. Scores are normalized to [0, 1].
 */
export async function assessSceneFusion(input: { imagePath: string; productLayerPath: string }): Promise<SceneFusionMetrics> {
  const [image, layer] = await Promise.all([
    sharp(input.imagePath).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(input.productLayerPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
  ])
  const { width, height } = image.info
  if (layer.info.width !== width || layer.info.height !== height) throw new Error('Scene fusion reference dimensions must match the composed image')
  const pixels = width * height
  let left = width, top = height, right = -1, bottom = -1, opaque = 0
  const borderOffsets: number[] = []
  for (let pixel = 0; pixel < pixels; pixel++) {
    const alpha = layer.data[pixel * 4 + 3]!
    if (alpha > 0) {
      const x = pixel % width, y = Math.floor(pixel / width)
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y)
      if (alpha >= 250) opaque++
    }
    const x = pixel % width, y = Math.floor(pixel / width)
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) borderOffsets.push(pixel * 4)
  }
  if (right < left || bottom < top) throw new Error('Scene fusion reference has no product pixels')
  const background = [0, 1, 2].map((channel) => channelMedian(borderOffsets.map((offset) => image.data[offset + channel]!)))
  const backgroundLuminance = background[0]! * 0.2126 + background[1]! * 0.7152 + background[2]! * 0.0722
  const bboxWidth = right - left + 1, bboxHeight = bottom - top + 1
  const shadowBandHeight = Math.max(4, Math.round(bboxHeight * 0.18))
  const shadowBottom = Math.min(height - 1, bottom + shadowBandHeight)
  const shadowLeft = Math.max(0, left - Math.round(bboxWidth * 0.25))
  const shadowRight = Math.min(width - 1, right + Math.round(bboxWidth * 0.25))
  let shadowSamples = 0, shadowDark = 0
  for (let y = bottom + 1; y <= shadowBottom; y++) {
    for (let x = shadowLeft; x <= shadowRight; x++) {
      shadowSamples++
      if (backgroundLuminance - luminance(image.data, (y * width + x) * 4) >= 6) shadowDark++
    }
  }
  const shadowDarkPixelRatio = shadowSamples > 0 ? shadowDark / shadowSamples : 0
  const shadowPresence = Math.min(1, shadowDarkPixelRatio / 0.12)

  let edgeSamples = 0, edgeBackgroundMatches = 0, haloSamples = 0, haloDeviations = 0
  const haloRadius = Math.max(2, Math.round(Math.min(bboxWidth, bboxHeight) * 0.04))
  for (let y = Math.max(0, top - haloRadius); y <= Math.min(height - 1, bottom + haloRadius); y++) {
    for (let x = Math.max(0, left - haloRadius); x <= Math.min(width - 1, right + haloRadius); x++) {
      const offset = (y * width + x) * 4
      const alpha = layer.data[offset + 3]!
      const colorDistance = Math.sqrt((image.data[offset]! - background[0]!) ** 2 + (image.data[offset + 1]! - background[1]!) ** 2 + (image.data[offset + 2]! - background[2]!) ** 2)
      if (alpha > 0 && alpha < 250) {
        edgeSamples++
        if (colorDistance < 24) edgeBackgroundMatches++
      } else if (alpha === 0) {
        haloSamples++
        if (colorDistance > 32) haloDeviations++
      }
    }
  }
  const edgeBackgroundMatchRatio = edgeSamples > 0 ? edgeBackgroundMatches / edgeSamples : 0
  const haloDeviationRatio = haloSamples > 0 ? haloDeviations / haloSamples : 0
  const edgePollution = Math.min(1, edgeBackgroundMatchRatio * 0.65 + haloDeviationRatio * 0.35)

  const productCoverage = opaque / pixels
  const bottomRatio = bottom / Math.max(1, height - 1)
  const widthRatio = bboxWidth / width, heightRatio = bboxHeight / height
  const reasons: string[] = []
  let scaleReasonableness = 1
  const penalize = (condition: boolean, amount: number, reason: string) => {
    if (!condition) return
    scaleReasonableness -= amount
    reasons.push(reason)
  }
  penalize(productCoverage < 0.01 || productCoverage > 0.65, productCoverage > 0.75 ? 0.5 : 0.3, '商品不透明像素占比 ' + (productCoverage * 100).toFixed(1) + '% 超出 1%–65%')
  penalize(widthRatio < 0.08 || widthRatio > 0.98, 0.25, '商品宽度占比 ' + (widthRatio * 100).toFixed(1) + '% 超出 8%–98%')
  penalize(heightRatio < 0.08 || heightRatio > 0.98, 0.25, '商品高度占比 ' + (heightRatio * 100).toFixed(1) + '% 超出 8%–98%')
  penalize(bottomRatio < 0.25 || bottomRatio > 1, 0.2, '商品底部位置 ' + (bottomRatio * 100).toFixed(1) + '% 未落在 25%–100%')
  if (shadowPresence < 0.18) reasons.push('下部阴影暗像素占比仅 ' + (shadowDarkPixelRatio * 100).toFixed(1) + '%（建议≥12%）')
  if (edgePollution > 0.35) reasons.push('边缘背景匹配/外侧色晕比例 ' + (edgePollution * 100).toFixed(1) + '% 超过 35%')
  return {
    shadowPresence: Number(shadowPresence.toFixed(4)),
    edgePollution: Number(edgePollution.toFixed(4)),
    scaleReasonableness: Number(Math.max(0, scaleReasonableness).toFixed(4)),
    productCoverage: Number(productCoverage.toFixed(4)),
    bottomRatio: Number(bottomRatio.toFixed(4)),
    shadowDarkPixelRatio: Number(shadowDarkPixelRatio.toFixed(4)),
    edgeBackgroundMatchRatio: Number(edgeBackgroundMatchRatio.toFixed(4)),
    haloDeviationRatio: Number(haloDeviationRatio.toFixed(4)),
    reasons,
  }
}

export async function reviewAsset(assetSpec: AssetSpec, outputPath: string): Promise<ReviewReport> {
  const issues: ReviewIssue[] = []
  const [metadata, stats, fileStat] = await Promise.all([
    sharp(outputPath).metadata(),
    sharp(outputPath).stats(),
    stat(outputPath),
  ])
  if (metadata.width !== assetSpec.width || metadata.height !== assetSpec.height) {
    addIssue(issues, 'error', 'dimension-mismatch', '输出尺寸 ' + metadata.width + '×' + metadata.height + ' 与规划 ' + assetSpec.width + '×' + assetSpec.height + ' 不一致', assetSpec.id)
  }
  if (fileStat.size < 1024) addIssue(issues, 'error', 'file-too-small', '输出文件小于 1KB，可能为空图', assetSpec.id)
  const channelStats = stats.channels.map((channel) => channel.stdev)
  const maxStandardDeviation = channelStats.length > 0 ? Math.max(...channelStats) : 0
  if (maxStandardDeviation < 2) addIssue(issues, 'error', 'blank-image', '输出图像方差过低，疑似空白', assetSpec.id)

  if (assetSpec.role === 'white-background' && metadata.width && metadata.height) {
    const size = Math.min(20, metadata.width, metadata.height)
    const regions = [
      { left: 0, top: 0, width: size, height: size },
      { left: metadata.width - size, top: 0, width: size, height: size },
      { left: 0, top: metadata.height - size, width: size, height: size },
      { left: metadata.width - size, top: metadata.height - size, width: size, height: size },
    ]
    const cornerBuffers = await Promise.all(regions.map((region) => sharp(outputPath).extract(region).png().toBuffer()))
    const cornerStats = await Promise.all(cornerBuffers.map((buffer) => sharp(buffer).stats()))
    const cornersWhite = cornerStats.every((corner) => corner.channels.every((channel) => channel.mean > 245 && channel.stdev < 8))
    if (!cornersWhite) addIssue(issues, 'error', 'white-corner-failed', '白底图四角不是稳定纯白：' + cornerStats.map((corner) => corner.channels.map((channel) => ({ mean: Number(channel.mean.toFixed(2)), stdev: Number(channel.stdev.toFixed(2)) }))).map((channels) => JSON.stringify(channels)).join(' | '), assetSpec.id)
    addIssue(issues, 'info', 'white-background-manual-review', '已执行边缘连通背景分割，但未验证吊卡、包装或遮挡区域是否与商品分离；平台白底图合规性仍需人工复核', assetSpec.id)
  }

  if (assetSpec.sceneVariant && assetSpec.role !== 'white-background') {
    const reference = join(dirname(outputPath), assetSpec.id + '-product-layer.png')
    try {
      await access(reference)
      // Fusion is defined on the composed scene before final resizing and text
      // post-processing. The product layer shares that exact pixel grid.
      const composed = join(dirname(outputPath), assetSpec.id + '-composed.png')
      let fusionImagePath = outputPath
      try { await access(composed); fusionImagePath = composed } catch { /* older artifacts may not retain the composed image */ }
      const metrics = await assessSceneFusion({ imagePath: fusionImagePath, productLayerPath: reference })
      addIssue(issues, 'info', 'scene-fusion-metrics', '本地融合指标（越高越好：阴影存在/尺度合理；越低越好：边缘污染）' + JSON.stringify(metrics), assetSpec.id)
      if (metrics.shadowPresence < 0.18) addIssue(issues, 'warning', 'scene-shadow-missing', '未检测到足够接触阴影：暗像素占比 ' + (metrics.shadowDarkPixelRatio * 100).toFixed(1) + '% < 12%，商品可能呈贴图感', assetSpec.id)
      if (metrics.edgePollution > 0.35) addIssue(issues, 'warning', 'scene-edge-pollution', '商品边缘背景匹配或外侧色晕偏高：' + (metrics.edgePollution * 100).toFixed(1) + '% > 35%', assetSpec.id)
      if (metrics.scaleReasonableness < 0.55) addIssue(issues, 'warning', 'scene-scale-unreasonable', '商品尺度/落地位置不合理：' + metrics.reasons.filter((reason) => !reason.includes('阴影') && !reason.includes('边缘')).join('；'), assetSpec.id)
    } catch (error) {
      if (error instanceof Error && error.message.includes('dimensions')) throw error
      addIssue(issues, 'warning', 'scene-fusion-reference-missing', '场景图缺少可对齐的商品图层，无法量化阴影、边缘污染与尺度；需人工复核', assetSpec.id)
    }
  }

  const hasError = issues.some((issue) => issue.severity === 'error')
  const hasWarning = issues.some((issue) => issue.severity === 'warning')
  return reviewReportSchema.parse({
    status: hasError ? 'failed' : hasWarning ? 'needs-human' : 'passed',
    issues,
    checkedAt: new Date().toISOString(),
    reviewer: 'local-rules',
  })
}
