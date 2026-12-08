import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import type { StructuredPrompt } from '../src/core/types.ts'
import type { PromptAuditRecord } from '../src/prompt/types.ts'
import { openLearningStore } from '../src/learning/store.ts'
import { recordGenerationAttempt } from '../src/learning/service.ts'
import { applyLearningSchema, learningMigrations } from '../src/learning/schema.ts'

const prompt: StructuredPrompt = {
  positivePrompt: 'product', negativePrompt: 'distortion', subjectLocks: ['product'], sceneBrief: 'clean',
  lightingBrief: 'soft', compositionBrief: 'center', colorBrief: 'natural', controlHints: [],
  textExclusion: ['text'], uncertaintyFlags: [], workflowRoute: 'sharp-layout', confidence: 0.9,
  reasoningSummary: 'facts first',
}

function audit(id: string, revision: number, inputHash = 'same-input'): PromptAuditRecord {
  return {
    id, productId: 'p1', assetId: 'a1', categoryId: 'necklace', revision, source: 'local-rules',
    inputHash, prompt, version: 'v1', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    validation: { valid: true, issues: [], checkedFactKeys: [], checkedAt: '2026-12-01T00:00:00.000Z' },
  }
}

test('prompt audit IDs persist independently while prompt_runs remains input-hash idempotent', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-audit-versions-'))
  const store = openLearningStore({ dataDir })
  try {
    const first = audit('audit-parent', 1)
    const child = audit('audit-no-retry-child', 2)
    assert.equal(store.recordPromptRun(first).id, first.id)
    assert.equal(store.recordPromptRun({ ...child, id: 'ignored-prompt-run-id' }).id, first.id)
    assert.deepEqual(store.recordPromptAudit(first), first)
    assert.deepEqual(store.recordPromptAudit(child), child)
    assert.deepEqual(store.recordPromptAudit({ ...child, revision: 99 }), child)
    assert.equal(store.getLearningSummary().promptRuns, 1)
    assert.deepEqual(store.listPromptAudits('same-input').map(item => item.id).sort(), ['audit-no-retry-child', 'audit-parent'])
    const reopened = openLearningStore({ dataDir })
    try {
      assert.deepEqual(reopened.getPromptAudit(first.id), first)
      assert.deepEqual(reopened.getPromptAudit(child.id), child)
      assert.equal(reopened.getPromptAudit('missing'), undefined)
    } finally { reopened.close() }
  } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('failed generation attempt usage is durable, retry-stable and separate from final generation', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-generation-attempt-'))
  const store = openLearningStore({ dataDir })
  try {
    const failed = {
      productId: 'p1', assetId: 'a1', providerId: 'mock', attemptNumber: 1, status: 'failed' as const,
      usage: { attempts: 1, successes: 0, cloudCalls: 2, tokens: 30 }, error: { code: 'PROVIDER_TIMEOUT' },
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    }
    const first = recordGenerationAttempt(store, failed)
    assert.deepEqual(recordGenerationAttempt(store, failed), first)
    assert.deepEqual(store.getGenerationAttempt(first.id), first)
    assert.equal(store.getLearningSummary().generationRuns, 0)
    const db = new DatabaseSync(store.databasePath)
    try {
      const row = db.prepare('SELECT usage_json, status FROM generation_attempts WHERE id = ?').get(first.id) as { usage_json: string; status: string }
      assert.deepEqual(JSON.parse(row.usage_json), failed.usage)
      assert.equal(row.status, 'failed')
    } finally { db.close() }
  } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('v4 databases migrate repeatedly without losing prompt or embedded audit history', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-v4-migration-'))
  const path = join(dataDir, 'product-designer.sqlite')
  const legacyAudit = audit('legacy-audit', 1, 'legacy-hash')
  const db = new DatabaseSync(path)
  try {
    for (const migration of learningMigrations.filter(item => item.version <= 4)) {
      migration.up(db)
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, '2026-12-01T00:00:00.000Z')
    }
    db.prepare('INSERT INTO prompt_runs (id, input_hash, prompt_json, version, created_at, updated_at, audit_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('legacy-prompt', legacyAudit.inputHash, JSON.stringify(prompt), 'v1', legacyAudit.createdAt, legacyAudit.updatedAt, JSON.stringify(legacyAudit))
    applyLearningSchema(db)
    applyLearningSchema(db)
    const migrations = db.prepare('SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 5').get() as { count: number }
    const preserved = db.prepare('SELECT audit_json FROM prompt_runs WHERE id = ?').get('legacy-prompt') as { audit_json: string }
    const versions = db.prepare('SELECT id, audit_json FROM prompt_audit_versions').all() as { id: string; audit_json: string }[]
    assert.equal(migrations.count, 1)
    assert.deepEqual(JSON.parse(preserved.audit_json), legacyAudit)
    assert.equal(versions.length, 1)
    assert.equal(versions[0]?.id, legacyAudit.id)
    assert.deepEqual(JSON.parse(versions[0]!.audit_json), legacyAudit)
  } finally {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('recordPromptRun persists its audit version atomically and rolls back mismatched hashes', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-atomic-prompt-audit-'))
  const store = openLearningStore({ dataDir })
  try {
    const first = audit('atomic-audit', 1, 'atomic-input')
    store.recordPromptRun({ ...first, audit: first })
    assert.deepEqual(store.getPromptAudit(first.id), first)
    assert.deepEqual(store.getPromptRun(first.id)?.audit, first)

    const invalid = audit('atomic-audit-invalid', 1, 'different-input')
    assert.throws(() => store.recordPromptRun({ ...invalid, inputHash: 'top-level-different', audit: invalid }), /must match its prompt run/)
    assert.equal(store.getPromptRun(invalid.id), undefined)
    assert.equal(store.getPromptAudit(invalid.id), undefined)
    assert.equal(store.getLearningSummary().promptRuns, 1)
  } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
