import type { StructuredPrompt } from '../core/types.ts'

export const QWEN_IMAGE_DIRECT_WORKFLOW_ID = 'qwen-image-2.1-direct-v1'

export function isQwenImageDirectWorkflow(value: unknown): boolean {
  return value === QWEN_IMAGE_DIRECT_WORKFLOW_ID
}

const HAN_CHARACTER = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const SENTENCE_TERMINATOR = /[。！？!?]/
const CLAUSE_SEPARATOR = /[，,、;；]/

/**
 * Qwen-Image-2.1 is driven by natural-language instructions, not tag lists.
 * Returns a deterministic issue string, or undefined when the text is usable.
 * The input string is never trimmed, normalized or rewritten.
 */
export function qwenNaturalPromptIssue(value: unknown, label = 'Qwen prompt'): string | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return label + ' must be a non-empty Chinese natural sentence'
  }
  const trimmed = value.trim()
  if (!HAN_CHARACTER.test(trimmed)) {
    return label + ' must be written in Chinese natural language'
  }
  const hanCount = (trimmed.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) ?? []).length
  const latinCount = (trimmed.match(/[A-Za-z]/g) ?? []).length
  if (latinCount > hanCount * 2) {
    return label + ' must be written in Chinese natural language'
  }
  const clauses = trimmed.split(/[，,、;；]/).map((part) => part.trim()).filter(Boolean)
  const hasSentenceEnd = SENTENCE_TERMINATOR.test(trimmed)
  const hasClauseSeparator = CLAUSE_SEPARATOR.test(trimmed)
  const looksLikeTags = clauses.length >= 3 && clauses.every((part) => part.length <= 4)
  if (!hasSentenceEnd && (!hasClauseSeparator || trimmed.length < 10 || looksLikeTags || (clauses.length >= 2 && clauses.every((part) => part.length <= 4)))) {
    return label + ' must be a complete Chinese natural sentence, not a keyword list'
  }
  return undefined
}

export function assertQwenNaturalPrompt(value: unknown, label = 'Qwen prompt'): string {
  const issue = qwenNaturalPromptIssue(value, label)
  if (issue) throw new Error(issue)
  return value as string
}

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

const QWEN_IMAGE_21: ModelProfile = {
  id: 'qwen-image-2.1',
  family: 'qwen-image',
  label: 'Qwen-Image-2.1',
  promptLanguage: 'mixed',
  promptStyle: 'sentence',
  supportsNegative: true,
  defaultCfg: 3,
  defaultSteps: 25,
  nativeResolution: [864, 864],
  requiredNegativeTags: [],
  checkpointPatterns: ['qwen-image-2.1'],
}

const PROFILES: readonly ModelProfile[] = [SDXL, SD15, QWEN_IMAGE_21, GENERIC]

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
  if (profile.family === 'qwen-image') {
    // Qwen receives authored natural-language sentences verbatim. Tag splitting,
    // local negative merging and whitespace trimming are legacy SDXL behaviour.
    const positive = assertQwenNaturalPrompt(prompt.positivePrompt, 'Qwen positive prompt')
    const negative = assertQwenNaturalPrompt(prompt.negativePrompt, 'Qwen negative prompt')
    return { profileId: profile.id, family: profile.family, positive, negative }
  }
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
