import type { AgentTaskState, AgentTaskEvent, AgentAssetReference, AgentProductionExecution } from '../src/agent/interaction.ts'
import { transitionAgentTask } from '../src/agent/interaction.ts'
import { confirmSkuPlan, proposeSkuPlan } from '../src/publish/skuContract.ts'
import type { FileAgentTaskStateStore } from '../src/agent/taskStateStore.ts'
import { buildAgentPublishReadiness, type AgentPublishReadinessAssetReport } from '../src/agent/publishReadiness.ts'
import { agentDeliveryContractSchema, buildAgentDeliveryContract } from '../src/agent/delivery.ts'
import type { PlatformProfile } from '../src/strategy/platformProfile.ts'

const analysisHistory = new WeakMap<AgentTaskState, AgentTaskState[]>()

/** Supply the same deterministic local execution evidence the real host producer returns. */
export function localProductionOutputForTest(
  assets: readonly AgentAssetReference[],
  delivery?: AgentTaskState['delivery'],
): {
  assets: AgentAssetReference[]
  execution: AgentProductionExecution
} {
  const copied = assets.map((asset) => ({ ...asset }))
  const plannedById = new Map((delivery?.products ?? []).flatMap((product) => product.imagePlan.items).map((item) => [item.id, item]))
  return {
    assets: copied,
    execution: {
      mode: 'local',
      primaryProvider: 'comfyui',
      routes: copied.map((asset) => {
        const planned = plannedById.get(asset.assetId)
        const providerId: 'comfyui' | 'sharp' = planned?.processingRoute === 'white-background-composite' ? 'sharp' : 'comfyui'
        const attempts: Array<'comfyui' | 'sharp'> = [providerId]
        return {
          assetId: asset.assetId,
          assetHash: asset.hash,
          providerId,
          attempts,
          fallbackUsed: false,
          cloudCalls: 0,
          ...(planned?.processingRoute
            ? {
                processingRoute: planned.processingRoute,
                ...(planned.workflowId ? { workflowId: planned.workflowId } : {}),
              }
            : {}),
        }
      }),
    },
  }
}

/** Complete the mandatory SKU confirmation gate for tests that are not exercising SKU behavior. */
export function completeAnalysisForTest(
  state: AgentTaskState,
  event: Extract<AgentTaskEvent, { type: 'analysis-completed' }>,
  now: string,
  options: { storageKey: Uint8Array | string },
): AgentTaskState {
  let next = transitionAgentTask(state, event, now, options)
  const history: AgentTaskState[] = [next]
  for (const group of next.groups) {
    const analysis = next.productAnalyses.find((item) => item.productId === group.productId)
    if (!analysis || !next.categoryProfile) throw new Error('Missing analyzed product for SKU fixture: ' + group.productId)
    const proposal = proposeSkuPlan({
      productId: group.productId,
      categoryProfile: next.categoryProfile,
      sourceImages: analysis.sourceImages,
    })
    const categoryId = next.categoryProfile.publishSchema.skuClassification.categories[0]?.id ?? ''
    const decisions = proposal.candidates.map((candidate, index) => index === 0
      ? {
          candidateKey: candidate.candidateKey,
          action: 'confirm' as const,
          sourceImageId: candidate.proposedSourceImageIds[0]!,
          name: candidate.name,
          specs: { color: '黑色', size: '均码' },
          categoryId,
          attributeValues: { color: '黑色', size: '均码' },
        }
      : { candidateKey: candidate.candidateKey, action: 'reject' as const })
    const plan = confirmSkuPlan({
      plan: proposal,
      categoryProfile: next.categoryProfile,
      sourceImages: analysis.sourceImages,
      decisions,
      confirmationRevision: 1,
    })
    next = transitionAgentTask(next, { type: 'skus-proposed', productId: group.productId, plan: proposal }, now, options)
    history.push(next)
    next = transitionAgentTask(next, { type: 'skus-confirmed', productId: group.productId, plan }, now, options)
    history.push(next)
  }
  analysisHistory.set(next, history)
  return next
}

/** Persist every revision introduced by completeAnalysisForTest so file anchors stay contiguous. */
export async function saveAnalysisForTest(store: FileAgentTaskStateStore, state: AgentTaskState): Promise<void> {
  for (const revision of analysisHistory.get(state) ?? [state]) await store.save(revision)
}

/** Build a deterministic delivery plan whose checklist and preflight can pass readiness. */
export function planPublishReadyDeliveryForTest(
  state: AgentTaskState,
  now: string,
  options: { storageKey: Uint8Array | string; platform?: PlatformProfile | undefined },
): AgentTaskState {
  if (!state.categoryProfile) throw new Error('Delivery fixture requires a bound category profile')
  const draft = buildAgentDeliveryContract({
    createdAt: now,
    groups: state.groups,
    sourceImages: state.sourceImages,
    productAnalyses: state.productAnalyses,
    categoryProfile: state.categoryProfile,
    selectedDirections: state.selectedDirections,
    skuPlans: state.skuPlans,
    ...(options.platform ? { platform: options.platform } : {}),
    productInputs: state.groups.map((group) => ({
      productId: group.productId,
      attributeDecisions: state.categoryProfile!.publishSchema.importantAttributes.map((attribute) => ({
        key: attribute.key,
        status: 'confirmed' as const,
        value: attribute.allowedValues?.[0] ?? '示例',
      })),
      logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递', returnService: '七天无理由' },
    })),
  })
  // Platform-less fixtures model the legacy signed contract, which predates workflow selection.
  const compatibleDraft = options.platform
    ? draft
    : agentDeliveryContractSchema.parse({
        ...draft,
        products: draft.products.map((product) => ({
          ...product,
          imagePlan: {
            ...product.imagePlan,
            items: product.imagePlan.items.map((item) => {
              const { workflowId: _workflowId, processingRoute: _processingRoute, ...legacyItem } = item
              return legacyItem
            }),
          },
        })),
      })
  const delivery = agentDeliveryContractSchema.parse({
    ...compatibleDraft,
    products: compatibleDraft.products.map((product) => {
      const selectedTitleCandidateId = product.copy.strategy.titleCandidates[0]?.id
      const checks = product.publishChecklist.checks.map((check) => check.code.startsWith('asset.role.') || (check.code === 'title.selected' && selectedTitleCandidateId)
        ? { ...check, status: 'passed' as const }
        : check)
      const status = checks.some((check) => check.status === 'failed')
        ? 'failed'
        : checks.some((check) => check.status === 'needs-human') ? 'needs-human' : 'passed'
      return {
        ...product,
        copy: { ...product.copy, ...(selectedTitleCandidateId ? { selectedTitleCandidateId } : {}) },
        generatedAssetIds: product.imagePlan.items.map((item) => item.id),
        publishChecklist: { status, checks },
      }
    }),
  })
  return transitionAgentTask(state, { type: 'delivery-planned', delivery }, now, options)
}

/** Build complete passed reports for the signed delivery image plan. */
export function passedAssetReportsForTest(state: AgentTaskState, now: string): AgentPublishReadinessAssetReport[] {
  if (!state.delivery) throw new Error('Review fixture requires a frozen delivery plan')
  return state.delivery.products.flatMap((product) => product.imagePlan.items.map((item) => ({
    assetId: item.id,
    status: 'passed' as const,
    issues: [],
    checkedAt: now,
    reviewer: 'local-rules' as const,
  })))
}

/** Evaluate the mandatory publish-readiness gate for tests that are not exercising readiness behavior. */
export function evaluateReadinessForTest(
  state: AgentTaskState,
  now: string,
  options: { storageKey: Uint8Array | string },
): AgentTaskState {
  if (!state.delivery || !state.categoryProfile) throw new Error('Readiness fixture requires a frozen delivery plan')
  if (state.review.status === 'not-started') throw new Error('Readiness fixture requires a completed review')
  const assetReports = state.review.assetReports ?? (state.review.status === 'passed'
    ? passedAssetReportsForTest(state, now)
    : undefined)
  const readiness = buildAgentPublishReadiness({
    delivery: state.delivery,
    categoryProfile: state.categoryProfile,
    review: {
      status: state.review.status,
      ...(assetReports ? { assetReports } : {}),
      ...(state.review.pageReports ? { pageReports: state.review.pageReports } : {}),
    },
    productionAttempt: state.productionAttempt,
    assetHashes: Object.fromEntries(state.assets.map((asset) => [asset.assetId, asset.hash])),
    ...(state.detailPages ? { detailPages: state.detailPages } : {}),
    now,
  })
  return transitionAgentTask(state, { type: 'readiness-evaluated', readiness }, now, options)
}

/** Persist the readiness revision after the contiguous analysis/SKU history has been saved. */
export async function saveReadinessForTest(
  store: FileAgentTaskStateStore,
  state: AgentTaskState,
  now: string,
  options: { storageKey: Uint8Array | string },
): Promise<AgentTaskState> {
  const ready = evaluateReadinessForTest(state, now, options)
  await store.save(ready)
  return ready
}
