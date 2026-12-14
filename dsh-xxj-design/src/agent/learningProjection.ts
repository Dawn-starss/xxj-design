import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { canonicalAgentLearningPayload, type AgentLearningEventInput, type AgentLearningEventRecord } from '../learning/agentLearning.ts'
import type { LearningStore } from '../learning/store.ts'
import { computeAgentLearningReceiptHash, type AgentLearningReceipt as AgentTaskLearningReceipt } from './interaction.ts'
import type { AgentTaskState } from './interaction.ts'

function eventId(taskId: string, eventType: AgentLearningEventInput['eventType'], identity: string): string {
  return sha256(stableJson([taskId, eventType, identity]))
}

function sourceHash(value: unknown): string {
  return sha256(stableJson(value))
}

function categoryId(state: AgentTaskState): string | undefined {
  return state.categoryProfile?.categoryId
}

function basePayload(state: AgentTaskState, productIds: string[]) {
  return {
    schemaVersion: 1 as const,
    ...(categoryId(state) === undefined ? {} : { categoryId: categoryId(state)! }),
    productIds,
  }
}

/** Derive replayable learning inputs only from signed, committed task evidence. */
export function deriveAgentLearningEvents(state: AgentTaskState): AgentLearningEventInput[] {
  const events: AgentLearningEventInput[] = []
  const createdAt = state.updatedAt
  const sourceRevision = state.revision

  for (const [productId, evidence] of Object.entries(state.directionSampleEvidence)) {
    // Sample evidence is immutable. Selection is projected separately so an
    // explicit override cannot rewrite an already-applied event identity.
    const payload = {
      ...basePayload(state, [productId]),
      evidence: {
        sampleSetId: evidence.sampleSetId,
        analysisHash: evidence.analysisHash,
        sourceImageHashesHash: sourceHash(evidence.sourceImageHashes),
        candidatesHash: evidence.candidatesHash,
      },
    }
    events.push({
      id: eventId(state.taskId, 'direction-samples-reviewed', evidence.sampleSetId),
      taskId: state.taskId,
      eventType: 'direction-samples-reviewed',
      sourceRevision,
      sourceStateHash: sourceHash({ taskId: state.taskId, productId, evidence }),
      payload,
      createdAt,
    })

    const selected = state.selectedDirections[productId]
    const candidate = selected?.status === 'selected'
      ? state.directionCandidates[productId]?.find((item) => item.id === selected.candidateId)
      : undefined
    if (selected?.status === 'selected' && candidate) {
      const selectionMethod = selected.selectionMethod ?? 'automatic-five-dimension-score'
      const selectionPayload = {
        ...basePayload(state, [productId]),
        directionIds: [candidate.directionId],
        selectionMethod,
        sourceStrength: selectionMethod === 'explicit-user-override' ? 'strong' as const : 'weak' as const,
        evidence: {
          sampleSetId: evidence.sampleSetId,
          candidateId: candidate.id,
          selectionHash: sourceHash(selected),
        },
      }
      events.push({
        id: eventId(state.taskId, 'direction-selected', stableJson([evidence.sampleSetId, candidate.id, selectionMethod])),
        taskId: state.taskId,
        eventType: 'direction-selected',
        sourceRevision,
        sourceStateHash: selectionPayload.evidence.selectionHash,
        payload: selectionPayload,
        createdAt,
      })
    }
  }

  for (const plan of Object.values(state.skuPlans)) {
    if (plan.status !== 'confirmed') continue
    if (plan.confirmationRevision === undefined) {
      throw new Error('Confirmed SKU plan is missing confirmationRevision: ' + plan.productId)
    }
    const confirmationRevision = plan.confirmationRevision
    const eventType = confirmationRevision > 1 ? 'sku-corrected' as const : 'sku-confirmed' as const
    const matrixHash = sourceHash(plan.matrix)
    const payload = {
      ...basePayload(state, [plan.productId]),
      skuCategoryId: plan.categoryId,
      skuSpecKeys: [...plan.matrix.dimensions].sort(),
      skuIds: plan.records.map((record) => record.skuId).sort(),
      skuCorrection: confirmationRevision > 1,
      evidence: {
        proposedHash: plan.proposedHash,
        confirmationRevision: String(confirmationRevision),
        matrixHash,
      },
    }
    events.push({
      id: sha256(stableJson([
        state.taskId,
        eventType,
        plan.productId,
        plan.proposedHash,
        confirmationRevision,
      ])),
      taskId: state.taskId,
      eventType,
      sourceRevision,
      sourceStateHash: sourceHash(plan),
      payload,
      createdAt,
    })
  }

  const appendProductionAttempt = (
    productionAttempt: number,
    productionRun: NonNullable<AgentTaskState['productionRun']>,
    assets: AgentTaskState['assets'],
    review: AgentTaskState['review'],
    attemptSourceRevision: number,
    attemptCreatedAt: string,
  ): void => {
    const productionHash = sourceHash(assets.map((asset) => ({ assetId: asset.assetId, hash: asset.hash })))
    const productionIdentity = productionAttempt === 1 ? productionHash : stableJson([productionAttempt, productionHash])
    const productionPayload = {
      ...basePayload(state, [...productionRun.productIds]),
      assetIds: assets.map((asset) => asset.assetId),
      evidence: {
        productionHash,
        mode: productionRun.execution?.mode ?? 'local',
      },
    }
    events.push({
      id: eventId(state.taskId, 'production-completed', productionIdentity),
      taskId: state.taskId,
      eventType: 'production-completed',
      sourceRevision: attemptSourceRevision,
      sourceStateHash: productionHash,
      payload: productionPayload,
      createdAt: attemptCreatedAt,
    })

    if (review.status !== 'passed' && review.status !== 'failed') return
    const reviewHash = sourceHash({
      status: review.status,
      assets: assets.map((asset) => ({ assetId: asset.assetId, hash: asset.hash })),
    })
    const reviewIdentity = productionAttempt === 1 ? reviewHash : stableJson([productionAttempt, reviewHash])
    const reviewPayload = {
      ...basePayload(state, state.groups.map((group) => group.productId)),
      assetIds: assets.map((asset) => asset.assetId),
      outcome: review.status,
      evidence: {
        reviewHash,
        reviewStatus: review.status,
      },
    }
    events.push({
      id: eventId(state.taskId, 'review-completed', reviewIdentity),
      taskId: state.taskId,
      eventType: 'review-completed',
      sourceRevision: attemptSourceRevision,
      sourceStateHash: reviewHash,
      payload: reviewPayload,
      createdAt: attemptCreatedAt,
    })
  }

  for (const attempt of state.attempts) {
    appendProductionAttempt(attempt.productionAttempt, attempt.productionRun, attempt.assets, attempt.review, attempt.sourceRevision, attempt.archivedAt)
  }
  if (state.productionRun) {
    appendProductionAttempt(state.productionAttempt, state.productionRun, state.assets, state.review, state.revision, state.updatedAt)
  }

  if (state.packageManifest) {
    const payload = {
      ...basePayload(state, [...state.packageManifest.productIds]),
      assetIds: state.packageManifest.assets.map((asset) => asset.assetId),
      evidence: {
        packageHash: state.packageManifest.packageHash,
        reviewStatus: state.packageManifest.reviewStatus,
      },
    }
    events.push({
      id: eventId(state.taskId, 'package-created', state.packageManifest.packageHash),
      taskId: state.taskId,
      eventType: 'package-created',
      sourceRevision,
      sourceStateHash: state.packageManifest.packageHash,
      payload,
      createdAt,
    })
  }

  return events
}

export function deriveAgentPackageLearningEvent(state: AgentTaskState, packageHash: string): AgentLearningEventInput {
  const payload = {
    ...basePayload(state, state.groups.map((group) => group.productId)),
    assetIds: state.assets.map((asset) => asset.assetId),
    evidence: {
      packageHash,
      reviewStatus: state.review.status,
    },
  }
  return {
    id: eventId(state.taskId, 'package-created', packageHash),
    taskId: state.taskId,
    eventType: 'package-created',
    sourceRevision: state.revision,
    sourceStateHash: packageHash,
    payload,
    createdAt: state.updatedAt,
  }
}

function prepareStableEvent(store: LearningStore, event: AgentLearningEventInput): void {
  const existing = store.getAgentLearningEvent(event.id)
  // The first committed projection owns the source revision. Later task
  // revisions must not rewrite that identity when replaying the same evidence.
  store.prepareAgentLearningEvent(existing ? { ...event, sourceRevision: existing.sourceRevision } : event)
}

function learningEvidenceHash(records: readonly AgentLearningEventRecord[]): string {
  return sha256(stableJson(records.map((record) => ({
    id: record.id,
    taskId: record.taskId,
    eventType: record.eventType,
    sourceRevision: record.sourceRevision,
    sourceStateHash: record.sourceStateHash,
    payloadHash: record.payloadHash,
    status: record.status,
    appliedAt: record.appliedAt,
  }))))
}

function requireMatchingAppliedRecord(store: LearningStore, event: AgentLearningEventInput): AgentLearningEventRecord {
  const record = store.getAgentLearningEvent(event.id)
  if (record?.status !== 'applied' || record.appliedAt === undefined) {
    throw new Error('Completed agent task learning evidence is missing or not applied')
  }
  const canonical = canonicalAgentLearningPayload(event.payload)
  if (record.taskId !== event.taskId
    || record.eventType !== event.eventType
    || record.sourceStateHash !== event.sourceStateHash
    || record.payloadHash !== canonical.payloadHash) {
    throw new Error('Completed agent task learning evidence does not match committed task evidence')
  }
  return record
}

/** Validate completed-state learning evidence without mutating the ledger. */
export function assertCompletedAgentLearningProjection(
  store: LearningStore,
  state: AgentTaskState,
  storageKey: Uint8Array | string,
  now = new Date().toISOString(),
): void {
  if (state.phase !== 'completed' || state.learningReceipt?.status === 'legacy-unverified') return
  const derived = deriveAgentLearningEvents(state)
  const receipt = state.learningReceipt
  if (receipt?.status !== 'applied') throw new Error('Completed agent task is missing an applied learning receipt')
  const records = derived.map((event) => requireMatchingAppliedRecord(store, event))
  const eventIds = records.map((record) => record.id).sort()
  const appliedAt = records.map((record) => record.appliedAt!).sort().at(-1) ?? now
  const evidenceHash = learningEvidenceHash(records)
  const receiptHash = computeAgentLearningReceiptHash({ ...receipt, eventIds, appliedAt, evidenceHash }, storageKey)
  if (JSON.stringify(eventIds) !== JSON.stringify([...receipt.eventIds].sort())
    || receipt.evidenceHash !== evidenceHash
    || receiptHash !== receipt.receiptHash) {
    throw new Error('Completed agent task learning receipt does not match applied evidence')
  }
}

/** Replay pending/failed projections after a crash before the task can mutate again. */
export function recoverAgentLearningProjection(store: LearningStore, state: AgentTaskState, now: string, storageKey: Uint8Array | string): number {
  if (state.learningReceipt?.status === 'legacy-unverified') return 0
  assertCompletedAgentLearningProjection(store, state, storageKey, now)
  const derived = deriveAgentLearningEvents(state)
  if (derived.length === 0) return 0
  const byId = new Map(derived.map((event) => [event.id, event]))
  let recovered = 0
  for (const record of store.listAgentLearningEvents(state.taskId)) {
    if (record.eventType === 'package-created' && !byId.has(record.id)) {
      if (store.discardAgentPackageLearningEvent(record.id)) recovered += 1
      continue
    }
    if (record.status === 'applied' || record.status === 'superseded') continue
    const event = byId.get(record.id)
    if (!event && record.eventType === 'direction-samples-reviewed') {
      const productIds = record.payload.productIds
      const oldSampleSetId = record.payload.evidence.sampleSetId
      const productId = productIds?.length === 1 ? productIds[0] : undefined
      const currentSampleSetId = productId === undefined ? undefined : state.directionSampleEvidence[productId]?.sampleSetId
      if (productId !== undefined && typeof oldSampleSetId === 'string'
        && currentSampleSetId !== undefined && oldSampleSetId !== currentSampleSetId) {
        const replacement = byId.get(eventId(state.taskId, 'direction-samples-reviewed', currentSampleSetId))
        if (replacement) {
          prepareStableEvent(store, replacement)
          const superseded = store.supersedeAgentLearningEvent(record.id, replacement.id)
          if (superseded) recovered += 1
          continue
        }
      }
    }
    if (!event) throw new Error('Agent learning event no longer matches committed task evidence: ' + record.id)
    prepareStableEvent(store, event)
    const applied = store.applyAgentLearningEvent(record.id)
    if (applied.status !== 'applied') throw new Error('Agent learning event recovery failed: ' + record.id)
    recovered += 1
  }
  if (state.phase === 'completed') return recovered
  // Also close the crash window where state committed before any outbox row was written.
  for (const event of derived) {
    const record = store.getAgentLearningEvent(event.id)
    if (record?.status === 'applied') continue
    prepareStableEvent(store, event)
    const applied = store.applyAgentLearningEvent(event.id)
    if (applied.status !== 'applied') throw new Error('Agent learning event recovery failed: ' + event.id)
    recovered += 1
  }
  void now
  return recovered
}

/** Prepare and apply every derivable event; retries are idempotent and conflicts fail closed. */
export function applyAgentLearningProjection(
  store: LearningStore,
  state: AgentTaskState,
  now: string,
  storageKey: Uint8Array | string,
  additionalEvents: readonly AgentLearningEventInput[] = [],
): AgentTaskLearningReceipt {
  const events = [...deriveAgentLearningEvents(state), ...additionalEvents]
  if (events.length === 0) throw new Error('Agent task has no committed learning evidence to project')
  const applied = events.map((event) => {
    prepareStableEvent(store, event)
    const record = store.applyAgentLearningEvent(event.id)
    if (record.status !== 'applied' || record.appliedAt === undefined) {
      throw new Error('Agent learning event was not applied: ' + event.id)
    }
    return record
  })
  const eventIds = applied.map((event) => event.id).sort()
  const appliedAt = applied.map((event) => event.appliedAt!).sort().at(-1) ?? now
  const evidenceHash = learningEvidenceHash(applied)
  const receipt: AgentTaskLearningReceipt = { status: 'applied', eventIds, projectionVersion: 1, receiptHash: '', evidenceHash, appliedAt }
  receipt.receiptHash = computeAgentLearningReceiptHash(receipt, storageKey)
  return receipt
}
