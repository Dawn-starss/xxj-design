import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import {
  agentLearningDirectionChoiceId,
  agentLearningEventInputSchema,
  agentLearningPayloadSchema,
  type AgentLearningEventInput,
  type AgentLearningPayload,
} from '../src/learning/agentLearning.ts'
import { openEphemeralLearningStore, openLearningStore, type LearningStore } from '../src/learning/store.ts'

function withStore(run: (store: LearningStore, dataDir: string) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-agent-learning-'))
  const store = openLearningStore({ dataDir })
  try { run(store, dataDir) } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

function withDatabase<T>(store: LearningStore, run: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(store.databasePath)
  try { return run(database) } finally { database.close() }
}

function directionInput(overrides: Partial<AgentLearningEventInput> = {}): AgentLearningEventInput {
  const payload: AgentLearningPayload = {
    schemaVersion: 1,
    categoryId: 'earrings',
    productIds: ['p1'],
    directionIds: ['d1'],
    selectionMethod: 'explicit-user-override',
    sourceStrength: 'strong',
    evidence: { sourceStateHash: 'state-hash' },
  }
  return {
    id: 'event-1', taskId: 'task-1', eventType: 'direction-selected',
    sourceRevision: 1, sourceStateHash: 'state-hash', payload,
    createdAt: '2026-01-01T00:00:00.000Z', ...overrides,
  }
}

test('ephemeral stores interleave safely while sharing migration and persisted events', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-agent-learning-ephemeral-'))
  const first = openEphemeralLearningStore({ dataDir })
  const second = openEphemeralLearningStore({ dataDir })
  try {
    for (let index = 0; index < 20; index += 1) {
      const input = directionInput({ id: `ephemeral-${index}`, taskId: 'ephemeral-task' })
      const target = index % 2 === 0 ? first : second
      target.prepareAgentLearningEvent(input)
      if (index % 3 === 0) (index % 2 === 0 ? second : first).applyAgentLearningEvent(input.id)
    }
    assert.equal(first.listAgentLearningEvents('ephemeral-task').length, 20)
    assert.equal(second.listAgentLearningEvents('ephemeral-task').filter(event => event.status === 'applied').length, 7)
    assert.equal(second.getAgentLearningEvent('ephemeral-0')?.status, 'applied')
  } finally {
    first.close()
    second.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('prepare is canonical and idempotent without resetting lifecycle fields', () => withStore(store => {
  const input = directionInput()
  const first = store.prepareAgentLearningEvent(input)
  assert.equal(first.status, 'pending')
  assert.equal(first.attemptCount, 0)
  assert.equal(first.payloadHash, sha256(stableJson(input.payload)))
  assert.equal(first.createdAt, input.createdAt)
  assert.equal(first.updatedAt, input.createdAt)
  const reordered: AgentLearningPayload = {
    evidence: { sourceStateHash: 'state-hash' }, directionIds: ['d1'],
    selectionMethod: 'explicit-user-override', sourceStrength: 'strong',
    productIds: ['p1'], categoryId: 'earrings', schemaVersion: 1,
  }
  const duplicate = store.prepareAgentLearningEvent({ ...input, payload: reordered, createdAt: '2027-01-01T00:00:00.000Z' })
  assert.deepEqual(duplicate, first)
  assert.equal(store.listAgentLearningEvents('task-1').length, 1)
  assert.equal(store.listAgentLearningEvents('other-task').length, 0)
  assert.equal(store.getAgentLearningEvent('missing'), undefined)
}))

test('prepare fails closed on every identity mismatch', () => withStore(store => {
  const input = directionInput()
  store.prepareAgentLearningEvent(input)
  const mismatches: AgentLearningEventInput[] = [
    { ...input, taskId: 'task-2' },
    {
      ...input, eventType: 'review-completed',
      payload: { schemaVersion: 1, productIds: ['p1'], evidence: { sourceStateHash: 'state-hash' } },
    },
    { ...input, sourceRevision: 2 },
    { ...input, sourceStateHash: 'other-state-hash' },
    { ...input, payload: { ...input.payload, evidence: { sourceStateHash: 'other-evidence' } } },
  ]
  for (const mismatch of mismatches) {
    assert.throws(() => store.prepareAgentLearningEvent(mismatch), /Agent learning event identity conflict/)
  }
  assert.equal(store.listAgentLearningEvents().length, 1)
  assert.equal(store.getAgentLearningEvent(input.id)?.sourceRevision, 1)
}))

test('superseding a pending sample event retains its immutable row and never supersedes applied history', () => withStore(store => {
  const reviewed = (id: string, sampleSetId: string): AgentLearningEventInput => directionInput({
    id,
    eventType: 'direction-samples-reviewed',
    payload: {
      schemaVersion: 1,
      categoryId: 'earrings',
      productIds: ['p1'],
      evidence: { sampleSetId },
    },
  })
  const first = reviewed('sample-round-1', 'sample-set-1')
  const second = reviewed('sample-round-2', 'sample-set-2')
  store.prepareAgentLearningEvent(first)
  store.prepareAgentLearningEvent(second)
  assert.equal(store.supersedeAgentLearningEvent(first.id, second.id), true)
  const superseded = store.getAgentLearningEvent(first.id)
  assert.equal(superseded?.status, 'superseded')
  assert.equal(superseded?.supersededBy, second.id)
  assert.deepEqual(store.listAgentLearningEvents('task-1').map((event) => event.id), [first.id, second.id])
  assert.equal(store.getLearningSummary().events, 0, 'superseding a pending projection has no learning side effect')
  assert.throws(() => store.applyAgentLearningEvent(first.id), /Superseded agent learning events cannot be applied/)

  assert.equal(store.applyAgentLearningEvent(second.id).status, 'applied')
  assert.equal(store.supersedeAgentLearningEvent(second.id, first.id), false, 'applied learning evidence remains immutable')
  assert.equal(store.getAgentLearningEvent(second.id)?.status, 'applied')
  assert.equal(store.getLearningSummary().events, 1)
}))

test('apply rejects missing events and mismatched direction pairs atomically', () => withStore(store => {
  assert.throws(() => store.applyAgentLearningEvent('missing'), /Agent learning event not found/)
  const input = directionInput({
    payload: {
      schemaVersion: 1, productIds: ['p1', 'p2'], directionIds: ['d1'],
      selectionMethod: 'explicit-user-override', sourceStrength: 'strong', evidence: { review: 'hash-1' },
    },
  })
  store.prepareAgentLearningEvent(input)
  assert.throws(() => store.applyAgentLearningEvent(input.id), /equal length/)
  const failed = store.getAgentLearningEvent(input.id)
  assert.equal(failed?.status, 'failed')
  assert.equal(failed?.attemptCount, 1)
  assert.equal(failed?.lastErrorCode, 'projection-failed')
  assert.equal(failed?.appliedAt, undefined)
  assert.deepEqual(store.prepareAgentLearningEvent(input), failed)
  assert.equal(store.getLearningSummary().directionChoices, 0)
  assert.equal(store.getLearningSummary().appearanceEntries, 0)
  assert.equal(store.getLearningSummary().preferences, 0)
  assert.equal(store.getLearningSummary().events, 0)
}))

test('a transient projection failure rolls back and the same event can retry successfully', () => withStore((store, dataDir) => {
  const input = directionInput()
  store.prepareAgentLearningEvent(input)
  withDatabase(store, database => {
    database.exec(`CREATE TRIGGER fail_agent_learning_choice BEFORE INSERT ON direction_choices
      BEGIN SELECT RAISE(ABORT, 'forced projection failure'); END`)
  })
  assert.throws(() => store.applyAgentLearningEvent(input.id), /forced projection failure/)
  const failed = store.getAgentLearningEvent(input.id)
  assert.equal(failed?.status, 'failed')
  assert.equal(failed?.attemptCount, 1)
  assert.equal(failed?.lastErrorCode, 'projection-failed')
  assert.equal(store.getLearningSummary().directionChoices, 0)
  assert.equal(store.getLearningSummary().preferences, 0)
  assert.equal(store.getLearningSummary().appearanceEntries, 0)
  withDatabase(store, database => { database.exec('DROP TRIGGER fail_agent_learning_choice') })
  const applied = store.applyAgentLearningEvent(input.id)
  assert.equal(applied.status, 'applied')
  assert.equal(applied.attemptCount, 2)
  assert.equal(applied.lastErrorCode, undefined)
  assert.ok(applied.appliedAt)
  assert.equal(store.applyAgentLearningEvent(input.id).attemptCount, 2)
  assert.equal(store.getLearningSummary().directionChoices, 1)
  assert.equal(store.getLearningSummary().appearanceEntries, 1)
  assert.equal(store.getLearningSummary().preferences, 1)
  assert.equal(join(dataDir, 'product-designer.sqlite'), store.databasePath)
}))

test('direction choices use stable IDs and add category preference weight exactly once', () => withStore(store => {
  const input = directionInput({
    payload: {
      schemaVersion: 1, categoryId: 'earrings', productIds: ['p1', 'p2'], directionIds: ['d1', 'd2'],
      selectionMethod: 'explicit-user-override', sourceStrength: 'strong',
      evidence: { reviewHash: 'review-hash' },
    },
  })
  store.prepareAgentLearningEvent(input)
  store.applyAgentLearningEvent(input.id)
  store.applyAgentLearningEvent(input.id)
  assert.equal(store.hasDirectionChoice(agentLearningDirectionChoiceId(input.id, 'p1', 'd1')), true)
  assert.equal(store.hasDirectionChoice(agentLearningDirectionChoiceId(input.id, 'p2', 'd2')), true)
  assert.equal(store.getLearningSummary().directionChoices, 2)
  assert.equal(store.getLearningSummary().appearanceEntries, 2)
  assert.equal(store.getLearningSummary().preferences, 2)
  withDatabase(store, database => {
    const rows = database.prepare(`SELECT scope, value, weight FROM design_preferences ORDER BY value`).all()
    assert.deepEqual(rows.map(row => ({ ...row })), [
      { scope: 'category:earrings', value: 'd1', weight: 1 },
      { scope: 'category:earrings', value: 'd2', weight: 1 },
    ])
  })
}))

test('automatic weak direction selection remains evidence without affecting planning preferences', () => withStore(store => {
  const weak = directionInput({
    id: 'weak-automatic',
    payload: {
      schemaVersion: 1, categoryId: 'earrings', productIds: ['p1'], directionIds: ['d1'],
      selectionMethod: 'automatic-five-dimension-score', sourceStrength: 'weak',
      evidence: { score: 'five-dimension-score-hash' },
    },
  })
  store.prepareAgentLearningEvent(weak)
  store.applyAgentLearningEvent(weak.id)
  store.applyAgentLearningEvent(weak.id)
  assert.equal(store.hasDirectionChoice(agentLearningDirectionChoiceId(weak.id, 'p1', 'd1')), true)
  assert.deepEqual(store.getStylePlanningContext('earrings'), { reasons: [] })
  assert.deepEqual(store.getAgentLearningContext('earrings'), { reasons: [], sourceEventIds: [], scope: 'none' })
  assert.equal(store.getLearningSummary().directionChoices, 1)
  assert.equal(store.getLearningSummary().appearanceEntries, 1)
  assert.equal(store.getLearningSummary().preferences, 0)
  assert.equal(store.getLearningSummary().events, 0)

  const strong = directionInput({
    id: 'strong-explicit',
    payload: {
      schemaVersion: 1, categoryId: 'earrings', productIds: ['p1'], directionIds: ['d1'],
      selectionMethod: 'explicit-user-override', sourceStrength: 'strong',
      evidence: { override: 'user-choice-hash' },
    },
  })
  store.prepareAgentLearningEvent(strong)
  store.applyAgentLearningEvent(strong.id)
  assert.equal(store.getStylePlanningContext('earrings').preferredStyleDirectionId, 'd1')
  assert.deepEqual(store.getAgentLearningContext('earrings').sourceEventIds, ['strong-explicit'])
  withDatabase(store, database => {
    const preferences = database.prepare(`SELECT scope, value, weight FROM design_preferences`).all()
    assert.deepEqual(preferences.map(row => ({ ...row })), [
      { scope: 'category:earrings', value: 'd1', weight: 1 },
    ])
    const appearances = database.prepare(`SELECT reason FROM appearance_ledger ORDER BY rowid`).all()
    assert.deepEqual(appearances.map(row => ({ ...row })), [
      { reason: 'direction-selected:automatic-five-dimension-score:weak' },
      { reason: 'direction-selected:explicit-user-override:strong' },
    ])
  })
}))

test('direction selection schemas reject missing fields and inconsistent strength', () => withStore(store => {
  const base = directionInput()
  const invalidEvents: Array<{ name: string; event: unknown }> = [
    {
      name: 'selected without directionIds',
      event: { ...base, payload: { schemaVersion: 1, productIds: ['p1'], selectionMethod: 'explicit-user-override', sourceStrength: 'strong', evidence: { choice: 'hash' } } },
    },
    {
      name: 'selected without selection metadata',
      event: { ...base, payload: { schemaVersion: 1, productIds: ['p1'], directionIds: ['d1'], evidence: { choice: 'hash' } } },
    },
    {
      name: 'automatic with strong strength',
      event: { ...base, payload: { ...base.payload, selectionMethod: 'automatic-five-dimension-score', sourceStrength: 'strong' } },
    },
    {
      name: 'explicit with weak strength',
      event: { ...base, payload: { ...base.payload, selectionMethod: 'explicit-user-override', sourceStrength: 'weak' } },
    },
    {
      name: 'reviewed samples with directionIds',
      event: { ...base, eventType: 'direction-samples-reviewed' },
    },
    {
      name: 'reviewed samples with selection metadata',
      event: {
        ...base, eventType: 'direction-samples-reviewed',
        payload: { schemaVersion: 1, productIds: ['p1'], selectionMethod: 'automatic-five-dimension-score', sourceStrength: 'weak', evidence: { samples: 'hash' } },
      },
    },
    {
      name: 'production with direction selection fields',
      event: { ...base, eventType: 'production-completed' },
    },
  ]
  for (const { name, event } of invalidEvents) {
    assert.equal(agentLearningEventInputSchema.safeParse(event).success, false, name)
    assert.throws(() => store.prepareAgentLearningEvent(event as AgentLearningEventInput), /./, name)
  }
  assert.equal(agentLearningPayloadSchema.safeParse({
    schemaVersion: 1, productIds: ['p1'], directionIds: ['d1'],
    selectionMethod: 'automatic-five-dimension-score', sourceStrength: 'strong', evidence: { score: 'hash' },
  }).success, false)
  assert.equal(agentLearningEventInputSchema.safeParse(directionInput({
    payload: {
      schemaVersion: 1, productIds: ['p1'], directionIds: ['d1'],
      selectionMethod: 'automatic-five-dimension-score', sourceStrength: 'weak', evidence: { score: 'hash' },
    },
  })).success, true)
  assert.equal(store.listAgentLearningEvents().length, 0)
}))

test('legacy direction-samples-reviewed without directionIds projects immutable sample evidence', () => withStore(store => {
  const input = directionInput({
    id: 'legacy-samples',
    eventType: 'direction-samples-reviewed',
    payload: {
      schemaVersion: 1, categoryId: 'earrings', productIds: ['p1'],
      evidence: { sampleIds: 'sample-hash', scoreCard: 'score-card-hash' },
    },
  })
  store.prepareAgentLearningEvent(input)
  store.applyAgentLearningEvent(input.id)
  store.applyAgentLearningEvent(input.id)
  assert.equal(store.getLearningSummary().events, 1)
  assert.equal(store.getLearningSummary().directionChoices, 0)
  assert.equal(store.getLearningSummary().appearanceEntries, 0)
  assert.equal(store.getLearningSummary().preferences, 0)
  assert.deepEqual(store.getStylePlanningContext('earrings'), { reasons: [] })
  withDatabase(store, database => {
    const row = database.prepare(`SELECT event_type, payload_json FROM learning_events`).get() as { event_type: string; payload_json: string }
    assert.equal(row.event_type, 'review')
    assert.deepEqual(JSON.parse(row.payload_json), input.payload)
  })
}))

test('automatic lifecycle events map to learning events without creating preferences', () => withStore(store => {
  const inputs: AgentLearningEventInput[] = [
    directionInput({
      id: 'production', eventType: 'production-completed',
      payload: { schemaVersion: 1, productIds: ['p1'], assetIds: ['a1'], outcome: 'passed', evidence: { run: 'hash-1' } },
    }),
    directionInput({
      id: 'review', eventType: 'review-completed',
      payload: { schemaVersion: 1, productIds: ['p1'], assetIds: [], outcome: 'passed', evidence: { review: 'hash-2' } },
    }),
    directionInput({
      id: 'package', eventType: 'package-created',
      payload: { schemaVersion: 1, productIds: ['p1'], assetIds: ['a1', 'a2'], outcome: 'passed', evidence: { package: 'hash-3' } },
    }),
    directionInput({
      id: 'blocked-directions', eventType: 'direction-samples-reviewed',
      payload: { schemaVersion: 1, productIds: ['p1'], outcome: 'failed', evidence: { review: 'hash-4' } },
    }),
  ]
  for (const input of inputs) {
    store.prepareAgentLearningEvent(input)
    store.applyAgentLearningEvent(input.id)
    store.applyAgentLearningEvent(input.id)
  }
  assert.equal(store.getLearningSummary().events, 4)
  assert.equal(store.getLearningSummary().directionChoices, 0)
  assert.equal(store.getLearningSummary().preferences, 0)
  assert.equal(store.getLearningSummary().appearanceEntries, 0)
  withDatabase(store, database => {
    const rows = database.prepare(`SELECT event_type, product_id, asset_id FROM learning_events ORDER BY rowid`).all()
    assert.deepEqual(rows.map(row => ({ ...row })), [
      { event_type: 'generation', product_id: 'p1', asset_id: 'a1' },
      { event_type: 'review', product_id: 'p1', asset_id: null },
      { event_type: 'edit', product_id: 'p1', asset_id: null },
      { event_type: 'review', product_id: 'p1', asset_id: null },
    ])
  })
}))

test('context reuses net-weight planning and isolates category/global event sources', () => withStore(store => {
  const make = (id: string, categoryId: string | undefined, directionId: string): AgentLearningEventInput => directionInput({
    id,
    payload: {
      schemaVersion: 1, ...(categoryId === undefined ? {} : { categoryId }),
      productIds: ['p1'], directionIds: [directionId],
      selectionMethod: 'explicit-user-override', sourceStrength: 'strong', evidence: { review: id },
    },
  })
  store.prepareAgentLearningEvent(make('cat-earrings', 'earrings', 'earring-style'))
  store.applyAgentLearningEvent('cat-earrings')
  store.prepareAgentLearningEvent(make('global-style', undefined, 'global-style'))
  store.applyAgentLearningEvent('global-style')
  store.prepareAgentLearningEvent(make('cat-necklaces', 'necklaces', 'necklace-style'))
  store.applyAgentLearningEvent('cat-necklaces')
  store.prepareAgentLearningEvent(make('cat-pending', 'earrings', 'earring-style'))
  const earrings = store.getAgentLearningContext('earrings')
  assert.deepEqual(earrings, {
    preferredStyleDirectionId: 'earring-style',
    reasons: store.getStylePlanningContext('earrings').reasons,
    sourceEventIds: ['cat-earrings'], scope: 'category',
  })
  assert.deepEqual(store.getAgentLearningContext('hairpins'), {
    preferredStyleDirectionId: 'global-style',
    reasons: store.getStylePlanningContext('hairpins').reasons,
    sourceEventIds: ['global-style'], scope: 'global',
  })
  assert.deepEqual(store.getAgentLearningContext('necklaces').sourceEventIds, ['cat-necklaces'])
  assert.equal('payload' in earrings, false)
  assert.deepEqual(store.getAgentLearningContext('empty-category').sourceEventIds, ['global-style'])
}))

test('context returns only the latest twenty matching sources ordered by event id', () => withStore(store => {
  for (let index = 0; index < 22; index++) {
    const id = `source-${String(index).padStart(2, '0')}`
    const input = directionInput({
      id,
      payload: {
        schemaVersion: 1, categoryId: 'earrings', productIds: ['p1'], directionIds: ['d1'],
        selectionMethod: 'explicit-user-override', sourceStrength: 'strong',
        evidence: { review: id },
      },
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    })
    store.prepareAgentLearningEvent(input)
    store.applyAgentLearningEvent(id)
  }
  const context = store.getAgentLearningContext('earrings')
  assert.equal(context.sourceEventIds.length, 20)
  assert.deepEqual(context.sourceEventIds, Array.from({ length: 20 }, (_, index) => `source-${String(index + 2).padStart(2, '0')}`))
}))

test('strict schemas reject dangerous keys recursively, empty evidence, and extra fields', () => withStore(store => {
  const dangerousKeys = ['path', 'imagePath', 'sourcePath', 'bytes', 'image', 'base64', 'token', 'cookie', 'secret', 'credential', 'apiKey', 'authorization']
  for (const key of dangerousKeys) {
    const payload = { ...directionInput().payload, evidence: { [key.toUpperCase()]: 'hash-or-reference' } }
    assert.equal(agentLearningPayloadSchema.safeParse(payload).success, false, key)
    assert.throws(() => store.prepareAgentLearningEvent(directionInput({ id: `bad-${key}`, payload: payload as AgentLearningPayload })))
  }
  assert.equal(agentLearningPayloadSchema.safeParse({
    schemaVersion: 1, productIds: ['p1'], evidence: { review: '' },
  }).success, false)
  assert.equal(agentLearningPayloadSchema.safeParse({
    schemaVersion: 1, productIds: [], evidence: { review: 'hash' },
  }).success, false)
  assert.equal(agentLearningPayloadSchema.safeParse({
    schemaVersion: 1, productIds: ['p1'], evidence: { review: 'hash' }, extra: 'not-allowed',
  }).success, false)
  assert.throws(() => store.prepareAgentLearningEvent({ ...directionInput(), extra: true } as AgentLearningEventInput))
  assert.equal(store.listAgentLearningEvents().length, 0)
}))

test('cold reopen preserves outbox records, applied status, preferences, and context', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-agent-learning-reopen-'))
  const first = openLearningStore({ dataDir })
  let reopened: LearningStore | undefined
  try {
    const input = directionInput()
    first.prepareAgentLearningEvent(input)
    first.applyAgentLearningEvent(input.id)
    const applied = first.getAgentLearningEvent(input.id)
    first.close()
    reopened = openLearningStore({ dataDir })
    assert.deepEqual(reopened.getAgentLearningEvent(input.id), applied)
    assert.deepEqual(reopened.listAgentLearningEvents('task-1'), [applied])
    assert.equal(reopened.getAgentLearningContext('earrings').preferredStyleDirectionId, 'd1')
    assert.deepEqual(reopened.getAgentLearningContext('earrings').sourceEventIds, [input.id])
    assert.equal(reopened.getLearningSummary().preferences, 1)
  } finally {
    if (reopened) reopened.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
