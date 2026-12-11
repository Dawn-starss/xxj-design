import type { StructuredPrompt } from '../core/types.ts'

/**
 * D3 model profiles.
 *
 * "SDXL first" means: detect the checkpoint family, compile the prompt for that
 * family, and validate the workflow against ComfyUI `/object_info` before queueing.
 * Flux / Qwen-Image / Seedream stay reserved in the family enum; only SDXL (and the
 * conservative SD1.5/generic fallbacks) carry behaviour today.
 */

export type ModelFamily = 'sdxl' | 'sd15' | 'generic' | 'flux' | 'qwen-image' | 'seedream'

export interface ModelProfile {
  readonly id: string
  readonly family: ModelFamily
  readonly label: string
  /** Language the positive prompt is authored in. */
  readonly promptLanguage: 'en' | 'zh' | 'mixed'
  /** Tag lists vs natural-language sentences. */
  readonly promptStyle: 'tags' | 'sentence'
  readonly supportsNegative: boolean
  readonly defaultCfg: number
  readonly defaultSteps: number
  readonly nativeResolution: readonly [number, number]
  /** Negative terms this family needs even when the caller supplied none. */
  readonly requiredNegativeTags: readonly string[]
  /** Checkpoint-name fragments (lowercase) that select this profile. */
  readonly checkpointPatterns: readonly string[]
}

const SDXL: ModelProfile = {
  id: 'sdxl',
  family: 'sdxl',
  label: 'SDXL',
  promptLanguage: 'en',
  promptStyle: 'tags',
  supportsNegative: true,
  defaultCfg: 7,
  defaultSteps: 28,
  nativeResolution: [1024, 1024],
  requiredNegativeTags: ['text', 'watermark', 'logo', 'low quality', 'blurry'],
  checkpointPatterns: ['juggernaut', 'sdxl', 'xl_', '_xl', '-xl', 'sd_xl', 'pony'],
}

const SD15: ModelProfile = {
  id: 'sd15',
  family: 'sd15',
  label: 'SD 1.5',
  promptLanguage: 'en',
  promptStyle: 'tags',
  supportsNegative: true,
  defaultCfg: 7,
  defaultSteps: 24,
  nativeResolution: [512, 512],
  requiredNegativeTags: ['text', 'watermark', 'logo', 'low quality'],
  checkpointPatterns: ['realisticvision', 'v1-5', 'sd15', '1.5'],
}

const GENERIC: ModelProfile = {
  id: 'generic',
  family: 'generic',
  label: '通用本地模型',
  promptLanguage: 'mixed',
  promptStyle: 'sentence',
  supportsNegative: true,
  defaultCfg: 7,
  defaultSteps: 24,
  nativeResolution: [1024, 1024],
  requiredNegativeTags: [],
  checkpointPatterns: [],
}

const PROFILES: readonly ModelProfile[] = [SDXL, SD15, GENERIC]

export function listModelProfiles(): ModelProfile[] {
  return [...PROFILES]
}

export function getModelProfile(id: string): ModelProfile | undefined {
  return PROFILES.find((profile) => profile.id === id)
}

/** Resolves a profile from the workflow's checkpoint name; unknown names stay generic. */
export function resolveModelProfileForCheckpoint(checkpointName: string | undefined): ModelProfile {
  if (!checkpointName) return GENERIC
  const normalized = checkpointName.toLocaleLowerCase()
  const match = PROFILES.find((profile) => profile !== GENERIC
    && profile.checkpointPatterns.some((pattern) => normalized.includes(pattern)))
  return match ?? GENERIC
}

export interface CompiledModelPrompt {
  readonly profileId: string
  readonly family: ModelFamily
  readonly positive: string
  readonly negative: string
}

function normalizeTag(value: string): string {
  return value.toLocaleLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * Applies the family contract to an already-built prompt.
 * It never rewrites the authored positive text; it only guarantees the family's
 * required negative tags are present exactly once.
 */
export function compilePromptForProfile(prompt: StructuredPrompt, profile: ModelProfile): CompiledModelPrompt {
  const positive = prompt.positivePrompt.trim()
  if (!profile.supportsNegative) {
    return { profileId: profile.id, family: profile.family, positive, negative: '' }
  }
  const existing = prompt.negativePrompt.split(/[,，;；]/).map((tag) => tag.trim()).filter(Boolean)
  const seen = new Set(existing.map(normalizeTag))
  const missing = profile.requiredNegativeTags.filter((tag) => !seen.has(normalizeTag(tag)))
  const negative = [...existing, ...missing].join(profile.promptStyle === 'tags' ? ', ' : '，')
  return { profileId: profile.id, family: profile.family, positive, negative }
}
