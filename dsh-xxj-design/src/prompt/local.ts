import { buildStructuredPrompt } from './builder.ts'
import type { PromptBuildInput, AIStructuredPromptPatch } from './types.ts'
import type { StructuredPrompt } from '../core/types.ts'

export function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function ratio(width: number, height: number): string {
  const gcd = (a: number, b: number): number => b === 0 ? a : gcd(b, a % b)
  const divisor = gcd(width, height)
  return (width / divisor) + ':' + (height / divisor)
}

/** Deterministic section 8.1/8.2 baseline. AI is optional, never required for a result. */
export function buildLocalPrompt(input: PromptBuildInput): { prompt: StructuredPrompt; warnings: string[] } {
  const warnings: string[] = []
  const asset = { ...input.assetSpec }
  if (input.userCopy?.headline) asset.headline = input.userCopy.headline
  if (input.userCopy?.subline) asset.subline = input.userCopy.subline
  const baseline = buildStructuredPrompt(asset, input.productFacts, input.categoryProfile, input.direction)
  const flags = unique([...baseline.uncertaintyFlags, ...input.productFacts.uncertainties])
  const hints = [...baseline.controlHints]
  const { capabilities } = input.provider
  if (capabilities.localOnly && !input.budget.allowCloud && !hints.includes('local-only')) hints.push('local-only')
  if (!capabilities.textRendering) {
    hints.push('local-text-layout')
    flags.push('文字由本地确定性排版，不交由视觉模型生成')
  }
  if (!capabilities.supportedRatios.includes(ratio(asset.width, asset.height)) &&
      !capabilities.supportedRatios.includes(asset.width + ':' + asset.height) &&
      !capabilities.supportedRatios.includes(asset.width + '×' + asset.height)) {
    warnings.push('输出比例 ' + ratio(asset.width, asset.height) + ' 不在 Provider 支持列表中；执行层需裁切或拒绝')
    flags.push('输出比例需 Provider 适配')
  }
  if (baseline.workflowRoute === 'comfyui-inpaint' && !capabilities.maskInpaint) {
    baseline.workflowRoute = 'sharp-layout'
    warnings.push('Provider 不支持 mask inpaint，回退 sharp-layout')
    flags.push('Provider 不支持蒙版重绘')
  }
  if (baseline.workflowRoute.startsWith('comfyui') && !capabilities.imageToImage) {
    baseline.workflowRoute = 'sharp-layout'
    warnings.push('Provider 不支持 image-to-image，回退 sharp-layout')
    flags.push('Provider 不支持图生图')
  }
  if (baseline.workflowRoute === 'cloud-explore' && (!input.budget.allowCloud || input.budget.maxCloudCalls === 0)) {
    baseline.workflowRoute = 'sharp-layout'
    warnings.push('云调用预算未授权，回退 sharp-layout')
    flags.push('云调用未授权')
  }
  if (input.styleDirection?.positiveHint) {
    baseline.positivePrompt += '\n风格方向 ' + input.styleDirection.id + '：' + input.styleDirection.positiveHint
  }
  if (input.revisionInstructions?.length) {
    baseline.positivePrompt += '\n本轮修订要求：' + input.revisionInstructions.join('；')
    baseline.reasoningSummary += ' 已应用 ' + input.revisionInstructions.length + ' 条修订要求。'
  }
  if (input.experience?.rules?.length) {
    baseline.reasoningSummary += ' 参考经验仅作风格建议，不替代商品事实。'
    hints.push(...input.experience.rules.map((rule) => 'experience-rule:' + rule))
  }
  baseline.controlHints = unique(hints)
  baseline.uncertaintyFlags = unique(flags)
  return { prompt: baseline, warnings }
}

export function applyAIPatch(baseline: StructuredPrompt, patch: AIStructuredPromptPatch): StructuredPrompt {
  return {
    ...baseline,
    positivePrompt: patch.positivePrompt,
    negativePrompt: patch.negativePrompt,
    sceneBrief: patch.sceneBrief,
    lightingBrief: patch.lightingBrief,
    compositionBrief: patch.compositionBrief,
    colorBrief: patch.colorBrief,
    controlHints: unique([...baseline.controlHints, ...patch.controlHints]),
    reasoningSummary: patch.reasoningSummary,
  }
}
