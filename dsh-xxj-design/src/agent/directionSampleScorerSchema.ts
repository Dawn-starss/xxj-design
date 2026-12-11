import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
export const AGENT_DIRECTION_SAMPLE_SCORER_NAME = 'deterministic-pixel-v1' as const
/** v4 adds the sixth `realism` dimension and its supporting metrics. */
export const AGENT_DIRECTION_SAMPLE_SCORER_VERSION = 4 as const
export const LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION = 3 as const
export const OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION = 2 as const

const baseMetricKeys = [
  'grayscaleSimilarity',
  'centralColorSimilarity',
  'edgeSimilarity',
  'paletteDistance',
  'backgroundUniformity',
  'contrast',
  'edgeDensity',
  'meanLuminance',
  'saturation',
  'warmth',
  'foregroundRatio',
  'centerOffset',
  'minimumMargin',
] as const

/** Realism metrics are optional so v2/v3 evidence keeps parsing unchanged. */
const realismMetricKeys = [
  'highFrequencyRatio',
  'noiseFloor',
  'shadowGradientContinuity',
  'oversaturationRatio',
  'haloRatio',
  'bottomRatio',
] as const

export type DirectionSampleScorerMetrics = Record<(typeof baseMetricKeys)[number], number>
  & Partial<Record<(typeof realismMetricKeys)[number], number>>

const baseMetricsSchema = z.object(Object.fromEntries(baseMetricKeys.map((key) => [key, z.number().finite()])) as Record<(typeof baseMetricKeys)[number], z.ZodNumber>)
const metricsSchema = baseMetricsSchema.extend(Object.fromEntries(realismMetricKeys.map((key) => [key, z.number().finite().optional()])) as Record<(typeof realismMetricKeys)[number], z.ZodOptional<z.ZodNumber>>).strict()

export const directionSampleScorerMetadataSchema = z.object({
  name: z.literal(AGENT_DIRECTION_SAMPLE_SCORER_NAME),
  version: z.union([
    z.literal(OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION),
    z.literal(LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION),
    z.literal(AGENT_DIRECTION_SAMPLE_SCORER_VERSION),
  ]),
  sourceImageHash: z.string().regex(/^[a-f0-9]{64}$/),
  sampleImageHash: z.string().regex(/^[a-f0-9]{64}$/),
  metrics: metricsSchema,
  rawMetrics: metricsSchema,
  metricsHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine((value, context) => {
  if (sha256(stableJson(value.rawMetrics)) !== value.metricsHash) {
    context.addIssue({ code: 'custom', path: ['metricsHash'], message: 'Direction sample scorer metrics hash does not match raw metrics' })
  }
  if (value.version === AGENT_DIRECTION_SAMPLE_SCORER_VERSION && realismMetricKeys.some((key) => value.rawMetrics[key] === undefined)) {
    context.addIssue({ code: 'custom', path: ['rawMetrics'], message: 'Version 4 scorer metadata requires realism metrics' })
  }
})

export type AgentDirectionSampleScorerMetadata = z.infer<typeof directionSampleScorerMetadataSchema>
