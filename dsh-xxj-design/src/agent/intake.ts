import { z } from 'zod'
import { deterministicId } from '../core/ids.ts'
import {
  createAgentTaskStateFromVerifiedSourceImages,
  intakeVerifiedSourceImages,
  transitionAgentTask,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
  type TransitionAgentTaskOptions,
} from './interaction.ts'

const nonEmptyString = z.string().trim().min(1)
const nonEmptyPath = z.string().min(1).refine((value) => value.trim().length > 0, 'Path must not be blank')

export const agentImageInputSchema = z.object({
  id: nonEmptyString,
  path: nonEmptyPath,
}).strict()

export type AgentImageInput = z.infer<typeof agentImageInputSchema>

export const semanticProductGroupInputSchema = z.object({
  id: nonEmptyString.optional(),
  productId: nonEmptyString,
  sourceImageIds: z.array(nonEmptyString).min(1),
  primaryImageId: nonEmptyString,
}).strict()

export type SemanticProductGroupInput = z.infer<typeof semanticProductGroupInputSchema>

export interface AgentSemanticGroupingContext {
  readonly taskId: string
  readonly sourceImages: readonly Readonly<AgentSourceImage>[]
}

export type AgentSemanticGrouper = (
  context: AgentSemanticGroupingContext,
) => readonly SemanticProductGroupInput[] | Promise<readonly SemanticProductGroupInput[]>

export interface CreateAgentTaskFromImagesInput {
  readonly images: readonly AgentImageInput[]
  readonly now?: string | undefined
  readonly storageKey?: Uint8Array | string | undefined
  readonly allowedSourceRoots?: readonly string[] | undefined
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

/** Reads every supplied file once and binds its canonical path, bytes and dimensions. */
export async function intakeAgentImages(
  images: readonly AgentImageInput[],
  options: { readonly allowedSourceRoots?: readonly string[] | undefined } = {},
): Promise<readonly AgentSourceImage[]> {
  z.array(agentImageInputSchema).min(1).parse(images)
  return intakeVerifiedSourceImages(images, options)
}

/** Convenience entry that still passes through the trusted state-machine file verification. */
export async function createAgentTaskFromImages(input: CreateAgentTaskFromImagesInput): Promise<AgentTaskState> {
  const sourceImages = await intakeVerifiedSourceImages(input.images, {
    ...(input.allowedSourceRoots !== undefined ? { allowedSourceRoots: input.allowedSourceRoots } : {}),
  })
  return createAgentTaskStateFromVerifiedSourceImages({
    sourceImages,
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.storageKey !== undefined ? { storageKey: input.storageKey } : {}),
  })
}

export function normalizeProductGroups(
  drafts: readonly SemanticProductGroupInput[],
  sourceImages: readonly AgentSourceImage[],
): ProductGroup[] {
  const parsed = z.array(semanticProductGroupInputSchema).min(1).parse(drafts)
  const sourceIds = new Set(sourceImages.map((image) => image.id))
  const seenSourceIds = new Set<string>()
  const productIds = new Set<string>()
  const groupIds = new Set<string>()

  const groups = parsed.map((draft) => {
    if (productIds.has(draft.productId)) throw new Error('Product IDs must be unique across source image groups')
    productIds.add(draft.productId)

    const sourceImageIds = [...draft.sourceImageIds].sort(compareCodeUnits)
    for (const sourceImageId of sourceImageIds) {
      if (!sourceIds.has(sourceImageId)) throw new Error('Product group references an unknown source image: ' + sourceImageId)
      if (seenSourceIds.has(sourceImageId)) throw new Error('Each source image must belong to exactly one product group: ' + sourceImageId)
      seenSourceIds.add(sourceImageId)
    }
    if (!sourceImageIds.includes(draft.primaryImageId)) {
      throw new Error('Primary image must belong to its product group: ' + draft.primaryImageId)
    }

    const id = draft.id ?? deterministicId('product_group', { productId: draft.productId, sourceImageIds })
    if (groupIds.has(id)) throw new Error('Product group IDs must be unique')
    groupIds.add(id)
    return {
      id,
      productId: draft.productId,
      sourceImageIds,
      primaryImageId: draft.primaryImageId,
      status: 'grouped' as const,
    }
  })

  if (seenSourceIds.size !== sourceImages.length) {
    throw new Error('Product groups must cover every source image exactly once')
  }
  return groups.sort((left, right) => compareCodeUnits(left.productId, right.productId))
}

/** Applies an explicit semantic partition after validating the complete intake-to-group boundary. */
export function groupAgentProducts(
  state: AgentTaskState,
  groups: readonly SemanticProductGroupInput[],
  now?: string,
  options: TransitionAgentTaskOptions = {},
): AgentTaskState {
  if (state.phase !== 'intake') throw new Error('Products can only be grouped during agent task intake')
  const normalized = normalizeProductGroups(groups, state.sourceImages)
  return transitionAgentTask(state, { type: 'products-grouped', groups: normalized }, now, options)
}

/**
 * Delegates semantic identity to the host agent or another explicit vision-capable grouper.
 * This function never infers product identity from filenames, colors, or background similarity.
 */
export async function groupAgentProductsWithSemanticGrouper(
  state: AgentTaskState,
  grouper: AgentSemanticGrouper,
  now?: string,
  options: TransitionAgentTaskOptions = {},
): Promise<AgentTaskState> {
  if (state.phase !== 'intake') throw new Error('Products can only be grouped during agent task intake')
  const context = deepFreeze({
    taskId: state.taskId,
    sourceImages: state.sourceImages.map((image) => Object.freeze({ ...image })),
  })
  const groups = await grouper(context)
  return groupAgentProducts(state, groups, now, options)
}
