import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APPEARANCE_LEDGER_SCHEMA_VERSION,
  appendAppearanceEntry,
  appearanceFingerprintId,
  appearanceFingerprintSchema,
  appearanceRecordSchema,
  compareAppearance,
  describeAppearanceCollision,
  findAppearanceCollisions,
  paletteSimilarity,
  plannedAppearanceFingerprint,
  readAppearanceLedger,
  type AppearanceFingerprint,
  type AppearanceRecord,
} from '../src/strategy/appearanceLedger.ts'

const directory = mkdtempSync(join(tmpdir(), 'dsh-appearance-ledger-'))
after(() => rmSync(directory, { recursive: true, force: true }))

function fingerprint(overrides: Partial<AppearanceFingerprint> = {}): AppearanceFingerprint {
  return appearanceFingerprintSchema.parse({
    palette: ['#FFFFFF', '#202124', '#C8A97E'],
    background: 'flat',
    composition: 'centered',
    lighting: 'even',
    texture: 'smooth',
    ...overrides,
  })
}

function record(assetId: string, overrides: Partial<AppearanceFingerprint> = {}): AppearanceRecord {
  return {
    schemaVersion: APPEARANCE_LEDGER_SCHEMA_VERSION,
    taskId: 'agent_task_' + 'a'.repeat(24),
    productId: 'product-1',
    assetId,
    role: 'main-square',
    styleId: 'sharp-clean-editorial',
    directionId: 'sharp-clean-editorial',
    recordedAt: '2026-12-11T00:00:00.000Z',
    fingerprint: fingerprint(overrides),
  }
}

test('fingerprints are validated and hashed deterministically', () => {
  const parsed = appearanceFingerprintSchema.parse(fingerprint())
  assert.equal(appearanceFingerprintId(parsed), appearanceFingerprintId(fingerprint()))
  assert.notEqual(appearanceFingerprintId(parsed), appearanceFingerprintId(fingerprint({ composition: 'off-center' })))
  assert.throws(() => appearanceFingerprintSchema.parse({ ...fingerprint(), palette: [] }))
  assert.throws(() => appearanceFingerprintSchema.parse({ ...fingerprint(), extra: 1 }))
  assert.throws(() => appearanceFingerprintSchema.parse({ ...fingerprint(), palette: ['white'] }))
})

test('identical skeletons collide even when the palette changed', () => {
  const comparison = compareAppearance(
    fingerprint({ palette: ['#FF0000', '#00FF00'] }),
    fingerprint({ palette: ['#0000FF', '#FFFF00'] }),
  )
  assert.ok(comparison.collisions.includes('composition'))
  assert.ok(comparison.collisions.includes('lighting'))
  assert.ok(comparison.score >= 0.5)
  const collisions = findAppearanceCollisions(
    fingerprint({ palette: ['#FF0000', '#00FF00'] }),
    [record('asset-1')],
    { threshold: 0.5 },
  )
  assert.equal(collisions.length, 1)
  assert.match(describeAppearanceCollision(collisions[0]!), /换构图骨架或换来源/)
})

test('a different composition or lighting is not a collision', () => {
  const candidate = fingerprint({ composition: 'off-center', lighting: 'left' })
  const entries = [record('asset-1', { composition: 'centered', lighting: 'even' })]
  assert.deepEqual(findAppearanceCollisions(candidate, entries, { threshold: 0.6 }), [])
  const shiftedLighting = [record('asset-2', { composition: 'off-center', lighting: 'right' })]
  assert.deepEqual(findAppearanceCollisions(candidate, shiftedLighting, { threshold: 0.95 }), [])
})

test('palette similarity is a distance measure and never alone reports a collision', () => {
  assert.equal(paletteSimilarity(['#FFFFFF'], ['#FFFFFF']), 1)
  assert.ok(paletteSimilarity(['#FFFFFF'], ['#000000']) < 0.1)
  const sameStructure = [record('asset-1', { palette: ['#111111'], composition: 'off-center', lighting: 'left' })]
  const candidate = fingerprint({ palette: ['#FEFEFE'], composition: 'centered', lighting: 'even' })
  assert.deepEqual(findAppearanceCollisions(candidate, sameStructure, { threshold: 0.1 }), [])
})

test('the planned fingerprint is a coarse direction-derived heuristic', () => {
  const centered = plannedAppearanceFingerprint({
    palette: ['#FFF', '#FFFFFF'],
    backgroundGuidance: '纯净白色摄影台',
    composition: '商品居中对称',
    lighting: '均匀柔光',
  })
  assert.deepEqual(centered.palette, ['#FFFFFF'])
  assert.equal(centered.composition, 'centered')
  assert.equal(centered.lighting, 'even')
  const dark = plannedAppearanceFingerprint({
    palette: ['#111111', '#C9A96A'],
    backgroundGuidance: '深色丝绒背景',
    composition: '大面积负空间，商品偏左',
    lighting: '右侧硬光',
  })
  assert.equal(dark.background, 'dark')
  assert.equal(dark.composition, 'off-center')
  assert.equal(dark.lighting, 'right')
})

test('the ledger appends and reads back entries, failing closed on corrupt lines', async () => {
  const path = join(directory, 'nested', 'appearance-ledger.jsonl')
  assert.deepEqual(await readAppearanceLedger(path), [])
  const first = record('asset-1')
  const second = record('asset-2', { composition: 'off-center' })
  await appendAppearanceEntry(path, first)
  await appendAppearanceEntry(path, second)
  assert.deepEqual(await readAppearanceLedger(path), [first, second])

  const corrupt = join(directory, 'corrupt.jsonl')
  writeFileSync(corrupt, JSON.stringify(first) + '\nnot-json\n')
  await assert.rejects(readAppearanceLedger(corrupt), /not valid JSON/)
  const invalid = join(directory, 'invalid.jsonl')
  writeFileSync(invalid, JSON.stringify({ ...first, fingerprint: { palette: [] } }) + '\n')
  await assert.rejects(readAppearanceLedger(invalid))
  assert.equal(appearanceRecordSchema.safeParse({ ...first, extra: 1 }).success, false)
})
