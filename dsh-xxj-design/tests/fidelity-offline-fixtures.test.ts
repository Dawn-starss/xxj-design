import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import sharp from 'sharp'
import { FIDELITY_CHECK_KEYS, evaluateFidelityCase, type FidelityCase } from '../src/evaluation/fidelity.ts'
import {
  SYNTHETIC_FIDELITY_EVIDENCE_CLASS,
  SYNTHETIC_FIDELITY_FAMILIES,
  SYNTHETIC_FIDELITY_NOTICE,
  SYNTHETIC_PIPELINE_FAULTS,
  SYNTHETIC_SHAPE_KINDS,
  applySyntheticPipelineFault,
  buildSyntheticManualReview,
  loadOfflineFidelityFixtures,
  materializeOfflineFidelityCase,
  materializeOfflineFidelityRun,
  renderSyntheticPixelImage,
  type MaterializedOfflineFidelityRun,
  type OfflineFidelityCase,
  type OfflineFidelityEvaluationFixture,
  type OfflineFidelityFixturesFile,
  type SyntheticPixelFile,
} from '../src/evaluation/fidelityFixtures.ts'

const fixturesPath = fileURLToPath(new URL('../fixtures/fidelity-offline-cases.json', import.meta.url))

interface MaterializedCase {
  spec: OfflineFidelityCase
  fidelityCase: FidelityCase
  sourceFile: SyntheticPixelFile
  run: MaterializedOfflineFidelityRun
}

interface OfflineWorkspace {
  root: string
  file: OfflineFidelityFixturesFile
  cases: MaterializedCase[]
}

let workspacePromise: Promise<OfflineWorkspace> | undefined

function loadWorkspace(): Promise<OfflineWorkspace> {
  workspacePromise ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-fidelity-offline-'))
    try {
      const file = await loadOfflineFidelityFixtures(fixturesPath)
      const cases: MaterializedCase[] = []
      for (const spec of file.cases) {
        const caseRoot = join(root, spec.id)
        const materialized = await materializeOfflineFidelityCase(spec, join(caseRoot, 'source'))
        const run = await materializeOfflineFidelityRun({
          fidelityCase: materialized.fidelityCase,
          shapeKind: spec.shapeKind,
          sourceImage: spec.syntheticImage,
          outputDir: join(caseRoot, 'run'),
        })
        cases.push({
          spec,
          fidelityCase: materialized.fidelityCase,
          sourceFile: materialized.sourceFile,
          run,
        })
      }
      return { root, file, cases }
    } catch (error) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      throw error
    }
  })()
  return workspacePromise
}

test.after(async () => {
  if (!workspacePromise) return
  const workspace = await workspacePromise.catch(() => undefined)
  if (workspace) await rm(workspace.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

test('offline synthetic fixture manifest declares synthetic-only evidence and covers required families', async () => {
  const workspace = await loadWorkspace()
  const file = workspace.file
  assert.equal(file.schemaVersion, 1)
  assert.equal(file.evidenceClass, SYNTHETIC_FIDELITY_EVIDENCE_CLASS)
  assert.equal(file.notice, SYNTHETIC_FIDELITY_NOTICE)
  assert.match(file.notice, /合成/)
  assert.match(file.notice, /不能作为真实/)
  assert.equal(file.cases.length, 5)
  assert.deepEqual(
    [...new Set(file.cases.map((item) => item.family))].sort(),
    [...SYNTHETIC_FIDELITY_FAMILIES].sort(),
  )
  assert.deepEqual(
    [...new Set(file.cases.map((item) => item.shapeKind))].sort(),
    [...SYNTHETIC_SHAPE_KINDS].sort(),
  )
  assert.equal(new Set(file.cases.map((item) => item.categoryId)).size, 5)
  assert.ok(file.cases.every((item) => item.label.includes('合成')))
  assert.equal(file.cases.find((item) => item.id === 'synthetic-slim-hair-clip-pair')?.expected.quantity, 2)
  assert.equal(file.cases.find((item) => item.id === 'synthetic-food-pepper-crate')?.expected.quantity, 6)
  const raw = await readFile(fixturesPath, 'utf8')
  assert.doesNotMatch(raw, /dsh-image-gen|\.\.\/|https?:\/\//)
  assert.ok(file.cases.every((item) => !Object.hasOwn(item, 'imagePath') && !Object.hasOwn(item, 'imageSha256')))
})

test('offline fixture fault samples cover every supported fault and declare manual failure checks', async () => {
  const workspace = await loadWorkspace()
  assert.deepEqual(
    workspace.file.faults.map((item) => item.fault).sort(),
    [...SYNTHETIC_PIPELINE_FAULTS].sort(),
  )
  assert.ok(workspace.file.faults.every((item) => item.expectedFailedCodes.length > 0 && item.label.length > 0))
  const failedManualChecks = workspace.file.cases
    .map((item) => item.manualFailure.check)
    .filter((check) => check !== 'textPostProcessingCorrect')
    .sort()
  assert.deepEqual(failedManualChecks, [
    'backgroundIntentional',
    'colorPatternMaterialPreserved',
    'noExtraOrDuplicatedProduct',
    'productQuantityPreserved',
    'silhouettePreserved',
  ])
  assert.ok(workspace.file.cases.every((item) => item.manualFailure.note.includes('失败样本')))
})

test('code-generated synthetic pixel images are deterministic, distinct PNGs matching declared hashes', async () => {
  const workspace = await loadWorkspace()
  const hashes = new Set<string>()
  for (const item of workspace.cases) {
    const source = item.sourceFile
    assert.equal(source.path, item.fidelityCase.imagePath)
    assert.ok(existsSync(source.path))
    const bytes = await readFile(source.path)
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const digest = createHash('sha256').update(bytes).digest('hex')
    assert.equal(digest, item.fidelityCase.imageSha256)
    assert.equal(source.sha256, item.fidelityCase.imageSha256)
    const metadata = await sharp(bytes).metadata()
    assert.equal(metadata.width, item.spec.syntheticImage.width)
    assert.equal(metadata.height, item.spec.syntheticImage.height)
    assert.equal(source.width, metadata.width)
    assert.equal(source.height, metadata.height)
    assert.ok(source.bytes > 0)
    assert.ok(item.fidelityCase.imagePath.startsWith(workspace.root))
    assert.equal(item.spec.label, item.fidelityCase.label)
    const first = await renderSyntheticPixelImage(item.spec.shapeKind, item.spec.syntheticImage)
    const second = await renderSyntheticPixelImage(item.spec.shapeKind, item.spec.syntheticImage)
    assert.ok(first.equals(second))
    assert.equal(createHash('sha256').update(first).digest('hex'), source.sha256)
    hashes.add(source.sha256)
  }
  assert.equal(hashes.size, workspace.cases.length)
})

test('valid synthetic fixtures pass local mechanical rules but remain needs-human without manual review', async () => {
  const workspace = await loadWorkspace()
  for (const item of workspace.cases) {
    const evaluation = evaluateFidelityCase({
      fidelityCase: item.fidelityCase,
      result: item.run.result,
      actualSourceSha256: item.sourceFile.sha256,
      files: item.run.files,
    })
    assert.equal(evaluation.localStatus, 'passed', item.spec.id)
    assert.equal(evaluation.status, 'needs-human', item.spec.id)
    assert.equal(evaluation.checks.some((check) => check.status === 'failed'), false)
    assert.ok(evaluation.checks.some((check) => check.code === 'manual.review' && check.status === 'warning'))
    assert.ok(evaluation.checks.some((check) => check.code === 'provider.comfyui-present' && check.status === 'passed'))
    assert.ok(evaluation.checks.some((check) => check.code === 'provider.sharp-present' && check.status === 'passed'))
    assert.equal(evaluation.assets.length, 2)
    assert.ok(evaluation.assets.every((asset) => asset.files.every((file) => file.exists && file.bytes > 1024)))
    assert.equal(evaluation.usage.cloudCalls, 0)
  }
})

test('synthetic manual review validates only the mechanical contract and states it is not real acceptance', async () => {
  const workspace = await loadWorkspace()
  for (const item of workspace.cases) {
    const review = buildSyntheticManualReview(item.spec)
    assert.match(review.reviewer, /synthetic/)
    assert.ok(review.notes?.some((note) => note.includes('不能作为真实')))
    const evaluation = evaluateFidelityCase({
      fidelityCase: item.fidelityCase,
      result: item.run.result,
      actualSourceSha256: item.sourceFile.sha256,
      files: item.run.files,
      manualReview: review,
    })
    assert.equal(evaluation.localStatus, 'passed', item.spec.id)
    assert.equal(evaluation.status, 'passed', item.spec.id)
    assert.equal(evaluation.manualReview?.decision, 'passed')
  }
})

test('each of the six manual fidelity checks independently fails the checklist', async () => {
  const workspace = await loadWorkspace()
  const item = workspace.cases[0]!
  for (const key of FIDELITY_CHECK_KEYS) {
    const review = buildSyntheticManualReview(item.spec, { failingCheck: key })
    const evaluation = evaluateFidelityCase({
      fidelityCase: item.fidelityCase,
      result: item.run.result,
      actualSourceSha256: item.sourceFile.sha256,
      files: item.run.files,
      manualReview: review,
    })
    assert.equal(evaluation.localStatus, 'passed', key)
    assert.equal(evaluation.status, 'failed', key)
    const manualChecklist = evaluation.checks.find((check) => check.code === 'manual.checklist')
    assert.equal(manualChecklist?.status, 'failed', key)
    assert.match(manualChecklist?.message ?? '', new RegExp(key))
  }
})

test('each category failure sample triggers its declared manual fidelity rule', async () => {
  const workspace = await loadWorkspace()
  for (const item of workspace.cases) {
    const review = buildSyntheticManualReview(item.spec, {
      failingCheck: item.spec.manualFailure.check,
      notes: [item.spec.manualFailure.note],
    })
    const evaluation = evaluateFidelityCase({
      fidelityCase: item.fidelityCase,
      result: item.run.result,
      actualSourceSha256: item.sourceFile.sha256,
      files: item.run.files,
      manualReview: review,
    })
    assert.equal(evaluation.localStatus, 'passed', item.spec.id)
    assert.equal(evaluation.status, 'failed', item.spec.id)
    const failed = evaluation.checks.find((check) => check.code === 'manual.checklist')
    assert.equal(failed?.status, 'failed')
    assert.match(failed?.message ?? '', new RegExp(item.spec.manualFailure.check))
    assert.equal(evaluation.manualReview?.decision, 'failed')
    assert.ok(evaluation.manualReview?.notes?.some((note) => note === item.spec.manualFailure.note))
  }
})

test('manual review bound to a different case id fails closed on synthetic fixtures', async () => {
  const workspace = await loadWorkspace()
  const item = workspace.cases[0]!
  const review = buildSyntheticManualReview(item.spec, { caseId: 'different-case' })
  const evaluation = evaluateFidelityCase({
    fidelityCase: item.fidelityCase,
    result: item.run.result,
    actualSourceSha256: item.sourceFile.sha256,
    files: item.run.files,
    manualReview: review,
  })
  assert.equal(evaluation.status, 'failed')
  assert.ok(evaluation.checks.some((check) => check.code === 'manual.case-id' && check.status === 'failed'))
})

test('offline fault samples trigger declared local fidelity rules across every category without masking', async () => {
  const workspace = await loadWorkspace()
  for (const item of workspace.cases) {
    const base: OfflineFidelityEvaluationFixture = {
      result: item.run.result,
      files: item.run.files,
      actualSourceSha256: item.sourceFile.sha256,
    }
    for (const sample of workspace.file.faults) {
      const faulted = applySyntheticPipelineFault(sample.fault, base)
      const evaluation = evaluateFidelityCase({
        fidelityCase: item.fidelityCase,
        result: faulted.result,
        actualSourceSha256: faulted.actualSourceSha256,
        files: faulted.files,
        manualReview: buildSyntheticManualReview(item.spec),
      })
      const context = item.spec.id + ':' + sample.fault
      assert.equal(evaluation.localStatus, 'failed', context)
      assert.equal(evaluation.status, 'failed', context)
      const failedCodes = new Set(evaluation.checks.filter((check) => check.status === 'failed').map((check) => check.code))
      for (const code of sample.expectedFailedCodes) {
        assert.ok(failedCodes.has(code), context + ' expected failed ' + code + '; got ' + [...failedCodes].join(', '))
      }
      const manualChecklist = evaluation.checks.find((check) => check.code === 'manual.checklist')
      assert.equal(manualChecklist?.status, 'passed', context)
    }
    const baseline = evaluateFidelityCase({
      fidelityCase: item.fidelityCase,
      result: base.result,
      actualSourceSha256: base.actualSourceSha256,
      files: base.files,
    })
    assert.equal(baseline.localStatus, 'passed', item.spec.id + ': base must not be mutated by fault injection')
  }
})
