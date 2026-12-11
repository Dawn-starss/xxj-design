import type { AgentTaskState } from '../agent/interaction.ts'
import type { AgentDeliveryProduct } from '../agent/delivery.ts'
import type { LearningStore } from './store.ts'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { moduleForAssetRole } from '../strategy/detailModules.ts'
import { getStyle } from '../strategy/styles.ts'
import { recordRecipeObservation, type RecipeObservationInput } from './recipeObservation.ts'

/**
 * Internal terminal-state adapter for the write-only observation layer.
 *
 * This module is intentionally not exported from the package entry point. It
 * turns a completed/failed task into at most one row per generated asset and
 * skips any asset whose provenance is incomplete instead of inventing values.
 */

function copyHashFor(product: AgentDeliveryProduct): string | undefined {
  const titleId = product.copy.selectedTitleCandidateId
  const title = product.copy.strategy.titleCandidates.find((candidate) => candidate.id === titleId)?.text
  const selected = new Set(product.copy.selectedSellingPointCandidateIds)
  const sellingPoints = product.copy.strategy.sellingPointCandidates
    .filter((candidate) => selected.has(candidate.id))
    .map((candidate) => candidate.body)
  if (!title && sellingPoints.length === 0) return undefined
  return sha256(stableJson({ title: title ?? null, sellingPoints }))
}

/**
 * Builds observation candidates. Only terminal tasks with complete provenance
 * produce rows; every other asset is skipped. No product facts, user answers,
 * copy text, prompt text or source paths are copied into the result.
 */
export function buildRecipeObservations(state: AgentTaskState, now = new Date().toISOString()): RecipeObservationInput[] {
  if (state.phase !== 'completed' && state.phase !== 'failed') return []
  const categoryId = state.categoryProfile?.categoryId?.trim()
  if (!categoryId) return []
  const delivery = state.delivery
  const execution = state.productionRun?.execution
  if (!delivery || !execution) return []
  const routes = new Map(execution.routes.map((route) => [route.assetId, route]))
  const assets = new Map(state.assets.map((asset) => [asset.assetId, asset]))
  const reviewStatus = state.review.status === 'not-started' ? 'failed' : state.review.status
  const outcome = state.phase === 'completed' && state.review.status === 'passed' ? 'passed' : 'failed'
  const observations: RecipeObservationInput[] = []
  for (const product of delivery.products) {
    const scores = state.selectedDirections[product.productId]?.scores
    const copyHash = copyHashFor(product)
    for (const item of product.imagePlan.items) {
      if (item.role === 'white-background') continue
      const asset = assets.get(item.id)
      const route = routes.get(item.id)
      if (!asset || !route) continue
      // White-background plates are deterministic Sharp composites, not recipes.
      if (route.providerId === 'sharp') continue
      if (!route.workflowId || !route.workflowHash || !route.promptHash || !route.promptSource) continue
      // AI-authored prompts must identify the model and seed they were executed with.
      if (route.promptSource === 'ai' && (!route.model || route.seed === undefined)) continue
      const styleId = item.styleDirectionId
      if (!styleId) continue
      const style = getStyle(styleId)
      if (!style) continue
      const moduleId = item.moduleId ?? moduleForAssetRole(item.role)?.id
      if (!moduleId) continue
      const report = state.review.assetReports?.find((entry) => entry.assetId === item.id)
      const firstError = report?.issues.find((issue) => issue.severity === 'error')
      observations.push({
        observationId: 'recipe_obs_' + sha256(state.taskId + ':' + state.productionRun!.attempt + ':' + item.id).slice(0, 24),
        taskId: state.taskId,
        recordedAt: now,
        categoryId,
        moduleIds: [moduleId],
        styleId,
        styleVersion: style.version,
        ...(item.directionId ? { directionId: item.directionId } : {}),
        providerId: route.providerId,
        workflowId: route.workflowId,
        workflowHash: route.workflowHash,
        source: route.promptSource,
        ...(route.model ? { model: route.model } : {}),
        ...(route.seed === undefined ? {} : { seed: route.seed }),
        promptHash: route.promptHash,
        ...(route.promptVersion ? { promptVersion: route.promptVersion } : {}),
        ...(copyHash ? { copyHash } : {}),
        outcome,
        reviewStatus,
        ...(scores ? { scores: Object.fromEntries(Object.entries(scores).filter(([, value]) => typeof value === 'number')) as Record<string, number> } : {}),
        ...(outcome === 'failed' ? { failureCode: state.failure?.code ?? firstError?.code ?? 'review-' + reviewStatus } : {}),
        assetHashes: [asset.hash],
        reliability: outcome === 'passed' && asset.hash === route.assetHash ? 'verified' : 'unverified',
      })
    }
  }
  return observations
}

/** Writes every valid observation for a terminal task. Returns the number of rows attempted. */
export function recordTaskRecipeObservations(store: LearningStore, state: AgentTaskState, now = new Date().toISOString()): number {
  const observations = buildRecipeObservations(state, now)
  for (const observation of observations) recordRecipeObservation(store, observation)
  return observations.length
}
