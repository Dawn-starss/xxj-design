import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { computeDirectionPixelHash, inspectImageBytes } from '../image-runtime/index.ts'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import type { DirectionCandidate } from '../strategy/directionCandidates.ts'

export const AGENT_DIRECTION_SAMPLE_EVIDENCE_SCHEMA_VERSION = 1 as const

const nonEmptyString = z.string().trim().min(1)
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)

export const agentDirectionSampleEvidenceSchema = z.object({
  schemaVersion: z.literal(AGENT_DIRECTION_SAMPLE_EVIDENCE_SCHEMA_VERSION),
  taskId: nonEmptyString,
  productId: nonEmptyString,
  sampleSetId: nonEmptyString,
  sourceImageIds: z.array(nonEmptyString).min(1),
  /**
   * The group member whose bytes were actually sampled. Legacy single-source
   * evidence predates this field and falls back to its only source image.
   */
  sourceImageId: nonEmptyString.optional(),
  sourceImageHashes: z.record(z.string(), sha256Hex),
  analysisHash: sha256Hex,
  categoryProfileHash: sha256Hex,
  candidatesHash: sha256Hex,
  providerId: z.literal('comfyui'),
  workflowId: nonEmptyString,
  workflowHash: sha256Hex,
  endpointOrigin: nonEmptyString,
  localOnly: z.literal(true),
  cloudCalls: z.literal(0),
  executions: z.array(z.object({
    candidateId: nonEmptyString,
    executionId: nonEmptyString,
    requestHash: sha256Hex,
    outputHash: sha256Hex,
  }).strict()).length(3),
  createdAt: nonEmptyString,
}).strict().superRefine((evidence, context) => {
  if (new Set(evidence.sourceImageIds).size !== evidence.sourceImageIds.length) {
    context.addIssue({ code: 'custom', path: ['sourceImageIds'], message: 'Direction sample source image IDs must be unique' })
  }
  if (JSON.stringify(Object.keys(evidence.sourceImageHashes).sort()) !== JSON.stringify([...evidence.sourceImageIds].sort())) {
    context.addIssue({ code: 'custom', path: ['sourceImageHashes'], message: 'Direction sample source hashes must cover exactly the source image IDs' })
  }
  if (evidence.sourceImageId !== undefined) {
    if (!evidence.sourceImageIds.includes(evidence.sourceImageId)) {
      context.addIssue({ code: 'custom', path: ['sourceImageId'], message: 'Direction sample selected source image must belong to the product group source images' })
    }
  } else if (evidence.sourceImageIds.length > 1) {
    context.addIssue({ code: 'custom', path: ['sourceImageId'], message: 'Direction sample evidence requires a selected source image for multi-source groups' })
  }
  if (new Set(evidence.executions.map((execution) => execution.candidateId)).size !== 3) {
    context.addIssue({ code: 'custom', path: ['executions'], message: 'Direction sample executions must cover three unique candidates' })
  }
  if (new Set(evidence.executions.map((execution) => execution.executionId)).size !== 3) {
    context.addIssue({ code: 'custom', path: ['executions'], message: 'Direction sample execution IDs must be unique' })
  }
  if (new Set(evidence.executions.map((execution) => execution.outputHash)).size !== 3) {
    context.addIssue({ code: 'custom', path: ['executions'], message: 'Direction sample outputs must have three distinct hashes' })
  }
  try {
    const url = new URL(evidence.endpointOrigin)
    const hostname = url.hostname.toLowerCase()
    const loopback = hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
    if (!['http:', 'https:'].includes(url.protocol) || !loopback || url.origin !== evidence.endpointOrigin) {
      context.addIssue({ code: 'custom', path: ['endpointOrigin'], message: 'Direction samples require a loopback ComfyUI origin' })
    }
  } catch {
    context.addIssue({ code: 'custom', path: ['endpointOrigin'], message: 'Direction sample endpoint origin is invalid' })
  }
})

export type AgentDirectionSampleEvidence = z.infer<typeof agentDirectionSampleEvidenceSchema>

const verifiedDirectionSampleEvidenceBrand = Symbol('VerifiedAgentDirectionSampleEvidence')
const verifiedDirectionSampleEvidence = new WeakSet<object>()
export type VerifiedAgentDirectionSampleEvidence = AgentDirectionSampleEvidence & { readonly [verifiedDirectionSampleEvidenceBrand]: true }

export function assertVerifiedAgentDirectionSampleEvidence(evidence: AgentDirectionSampleEvidence): asserts evidence is VerifiedAgentDirectionSampleEvidence {
  if (!verifiedDirectionSampleEvidence.has(evidence)) throw new Error('Direction sample evidence must be produced and verified by the trusted sample boundary')
}

export interface VerifyAgentDirectionSampleEvidenceOptions {
  readonly taskId: string
  readonly productId: string
  readonly sourceImages: readonly { id: string; hash: string }[]
  readonly analysis: ProductFacts
  readonly categoryProfile: CategoryProfile
  readonly candidates: readonly DirectionCandidate[]
  readonly reviews: readonly {
    candidateId: string
    sampleSetId: string
    imagePath: string
    imageHash: string
    width: number
    height: number
    scorer?: { readonly sourceImageHash?: string | undefined } | undefined
  }[]
}

/**
 * Identity of the candidates a sample set was generated from. `sampleState` is
 * bookkeeping the state machine derives from the committed reviews, so it is left
 * out: a candidate's planning content is the same before and after sampling.
 */
export function sampleCandidatesHash(candidates: readonly DirectionCandidate[]): string {
  return sha256(stableJson(candidates.map(({ sampleState: _sampleState, ...planning }) => planning)))
}

/**
 * States signed before `sampleState` was rewritten carry the hash of the exact
 * pre-sampling candidates and keep verifying; evidence produced since carries the
 * planning identity hash. Every other text is a mismatch.
 */
export function directionCandidatesMatchEvidenceHash(candidatesHash: string, candidates: readonly DirectionCandidate[]): boolean {
  return candidatesHash === sampleCandidatesHash(candidates) || candidatesHash === sha256(stableJson(candidates))
}

/** Revalidates durable evidence and its three real output files without trusting JSON alone. */
export async function verifyAgentDirectionSampleEvidence(
  input: unknown,
  options: VerifyAgentDirectionSampleEvidenceOptions,
): Promise<VerifiedAgentDirectionSampleEvidence> {
  const evidence = agentDirectionSampleEvidenceSchema.parse(input)
  if (evidence.taskId !== options.taskId || evidence.productId !== options.productId) {
    throw new Error('Direction sample evidence belongs to a different task or product')
  }
  if (stableJson(evidence.sourceImageIds) !== stableJson(options.sourceImages.map((image) => image.id))) {
    throw new Error('Direction sample evidence source images do not match the product group')
  }
  for (const source of options.sourceImages) {
    if (evidence.sourceImageHashes[source.id] !== source.hash) throw new Error('Direction sample evidence source hash does not match: ' + source.id)
  }
  const selectedSourceImageId = evidence.sourceImageId
    ?? (options.sourceImages.length === 1 ? options.sourceImages[0]!.id : undefined)
  if (!selectedSourceImageId) throw new Error('Direction sample evidence requires a selected source image for multi-source groups')
  if (!evidence.sourceImageIds.includes(selectedSourceImageId)) {
    throw new Error('Direction sample evidence selected source image does not belong to the product group: ' + selectedSourceImageId)
  }
  const selectedSource = options.sourceImages.find((source) => source.id === selectedSourceImageId)
  if (!selectedSource) throw new Error('Direction sample evidence selected source image is not a verified group member: ' + selectedSourceImageId)
  if (evidence.sourceImageHashes[selectedSourceImageId] !== selectedSource.hash) {
    throw new Error('Direction sample evidence selected source hash does not match: ' + selectedSourceImageId)
  }
  if (evidence.analysisHash !== sha256(stableJson(options.analysis))) throw new Error('Direction sample evidence analysis hash does not match')
  if (evidence.categoryProfileHash !== sha256(stableJson(options.categoryProfile))) throw new Error('Direction sample evidence category profile hash does not match')
  if (!directionCandidatesMatchEvidenceHash(evidence.candidatesHash, options.candidates)) throw new Error('Direction sample evidence candidates hash does not match')
  if (options.reviews.length !== 3 || new Set(options.reviews.map((review) => review.candidateId)).size !== 3) {
    throw new Error('Direction sample evidence requires three unique reviews')
  }
  if (new Set(options.reviews.map((review) => review.sampleSetId)).size !== 1 || options.reviews[0]?.sampleSetId !== evidence.sampleSetId) {
    throw new Error('Direction sample evidence sample set does not match reviews')
  }
  const candidateIds = options.candidates.map((candidate) => candidate.id)
  if (stableJson(candidateIds) !== stableJson(options.reviews.map((review) => review.candidateId))) {
    throw new Error('Direction sample evidence candidates do not match reviews')
  }
  for (const review of options.reviews) {
    const scorerSourceHash = review.scorer?.sourceImageHash
    if (scorerSourceHash !== undefined && scorerSourceHash !== selectedSource.hash) {
      throw new Error('Direction sample evidence selected source image does not match the review scorer source')
    }
  }
  const pixelHashes: string[] = []
  for (const execution of evidence.executions) {
    const review = options.reviews.find((item) => item.candidateId === execution.candidateId)
    if (!review || execution.outputHash !== review.imageHash) throw new Error('Direction sample evidence output hash does not match review')
    const bytes = await readFile(review.imagePath)
    if (sha256(bytes) !== review.imageHash) throw new Error('Direction sample hash does not match file: ' + review.imagePath)
    const metadata = await inspectImageBytes({ dataBase64: bytes.toString('base64') })
    if (metadata.width !== review.width || metadata.height !== review.height) throw new Error('Direction sample dimensions do not match file: ' + review.imagePath)
    pixelHashes.push((await computeDirectionPixelHash({ dataBase64: bytes.toString('base64'), width: review.width, height: review.height })).hash)
  }
  if (new Set(pixelHashes).size !== pixelHashes.length) {
    throw new Error('Direction samples must reference three distinct decoded pixel images')
  }
  const verified = Object.freeze(evidence) as VerifiedAgentDirectionSampleEvidence
  verifiedDirectionSampleEvidence.add(verified)
  return verified
}
