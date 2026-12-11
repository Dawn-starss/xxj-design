import { computeDirectionPixelHash, scoreDirectionSample, type JsonObject } from '../image-runtime/index.ts'
import { stableJson } from '../core/ids.ts'
import type { DirectionCandidate } from '../strategy/directionCandidates.ts'
import { directionSampleScorerMetadataSchema } from './directionSampleScorerSchema.ts'

export {
  AGENT_DIRECTION_SAMPLE_SCORER_NAME,
  AGENT_DIRECTION_SAMPLE_SCORER_VERSION,
  LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION,
  OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION,
  directionSampleScorerMetadataSchema,
} from './directionSampleScorerSchema.ts'
export type { AgentDirectionSampleScorerMetadata, DirectionSampleScorerMetrics } from './directionSampleScorerSchema.ts'

export interface DirectionSampleScorerSourceImage {
  readonly id: string
  readonly path: string
  readonly hash: string
  readonly width: number
  readonly height: number
}

export interface AgentDirectionSampleScorerInput {
  readonly candidate: DirectionCandidate
  readonly sourceImage: DirectionSampleScorerSourceImage
  readonly imagePath: string
  readonly imageHash: string
  readonly width: number
  readonly height: number
  readonly scorerVersion?: 2 | 3 | 4
}

export interface AgentDirectionSampleScores {
  productFidelity: number
  brandFit: number
  platformReadability: number
  composition: number
  differentiation: number
  /** D4.5 sixth dimension; only present for scorer v4. */
  realism?: number | undefined
}

export interface AgentDirectionSampleScorerResult {
  scores: AgentDirectionSampleScores
  issues: string[]
  scorer: import('./directionSampleScorerSchema.ts').AgentDirectionSampleScorerMetadata
}

/** Hashes decoded visible pixels after deterministic normalization, independent of PNG encoding. */
export async function computeAgentDirectionSamplePixelHash(bytes: Buffer, expectedWidth: number, expectedHeight: number): Promise<string> {
  return (await computeDirectionPixelHash({ dataBase64: bytes.toString('base64'), width: expectedWidth, height: expectedHeight })).hash
}

export async function scoreAgentDirectionSample(input: AgentDirectionSampleScorerInput): Promise<AgentDirectionSampleScorerResult> {
  return await scoreDirectionSample({
    candidate: input.candidate as unknown as JsonObject,
    sourceImage: {
      id: input.sourceImage.id,
      path: input.sourceImage.path,
      hash: input.sourceImage.hash,
      width: input.sourceImage.width,
      height: input.sourceImage.height,
    },
    imagePath: input.imagePath,
    imageHash: input.imageHash,
    width: input.width,
    height: input.height,
    ...(input.scorerVersion === undefined ? {} : { scorerVersion: input.scorerVersion }),
  }) as unknown as AgentDirectionSampleScorerResult
}

export async function verifyAgentDirectionSampleScorerMetadata(
  review: { readonly scores: AgentDirectionSampleScores; readonly issues: readonly string[]; readonly scorer: import('./directionSampleScorerSchema.ts').AgentDirectionSampleScorerMetadata },
  input: AgentDirectionSampleScorerInput,
): Promise<void> {
  const expected = await scoreAgentDirectionSample({ ...input, scorerVersion: review.scorer.version })
  if (stableJson(review.scores) !== stableJson(expected.scores)) throw new Error('Direction sample scores do not match the deterministic scorer')
  if (stableJson(review.issues) !== stableJson(expected.issues)) throw new Error('Direction sample issues do not match the deterministic scorer')
  if (stableJson(review.scorer) !== stableJson(expected.scorer)) throw new Error('Direction sample scorer metadata does not match the deterministic scorer')
}
