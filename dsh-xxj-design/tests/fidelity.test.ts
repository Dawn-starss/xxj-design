import assert from 'node:assert/strict'
import test from 'node:test'
import type { AssetSpec, GenerationResult, ReviewReport } from '../src/core/types.ts'
import {
  buildFidelityReport,
  evaluateFidelityCase,
  renderFidelityReportMarkdown,
  type FidelityCase,
  type FidelityFileInspection,
  type FidelityManualReview,
  type FidelityPipelineResult,
} from '../src/evaluation/fidelity.ts'

const sourceHash = 'a'.repeat(64)
const now = '2026-12-01T00:00:00.000Z'
const fidelityCase: FidelityCase = {
  id: 'hair-clip-01',
  label: '发夹保真用例',
  categoryId: '饰品/流行首饰/时尚饰品新/发饰',
  imagePath: '/fixtures/hair-clip.png',
  imageSha256: sourceHash,
  expected: {
    productKind: '发夹',
    quantity: 1,
    features: ['米色织物', '珍珠装饰'],
    visualChecks: ['轮廓一致', '无复制商品'],
  },
}

const assets: AssetSpec[] = [
  {
    id: 'main-square', kind: 'main', role: 'main-square', salesTask: '主图', width: 1440, height: 1440,
    sourceImageId: 'source', requiredFacts: ['商品主体'], priority: 1,
  },
  {
    id: 'white-background', kind: 'main', role: 'white-background', salesTask: '白底图', width: 800, height: 800,
    sourceImageId: 'source', requiredFacts: ['商品主体'], priority: 2,
  },
]

function generation(asset: AssetSpec): GenerationResult {
  const isSharp = asset.role === 'white-background'
  const outputPath = '/fixtures/' + asset.id + '.png'
  return {
    assetId: asset.id,
    providerId: isSharp ? 'sharp' : 'comfyui',
    ...(isSharp ? {} : { workflowId: 'product-fidelity-v1' }),
    outputPaths: [outputPath],
    editableLayers: [],
    usage: { attempts: 1, successes: 1, cloudCalls: 0 },
    warnings: [],
    provenance: { inputHashes: [sourceHash], promptVersion: 'test-v1', createdAt: now },
  }
}

function review(): ReviewReport {
  return { status: 'passed', issues: [], checkedAt: now, reviewer: 'local-rules' }
}

function result(): FidelityPipelineResult {
  return {
    assets,
    generations: assets.map(generation),
    reviews: assets.map(review),
    outputDir: '/fixtures/run',
    createdAt: now,
    providerMode: 'comfyui',
    usage: { attempts: 2, successes: 2, cloudCalls: 0, providerCalls: 2 },
  }
}

function files(): Record<string, FidelityFileInspection> {
  return Object.fromEntries(assets.map((asset) => [generation(asset).outputPaths[0]!, {
    path: generation(asset).outputPaths[0]!, exists: true, bytes: 2048, width: asset.width, height: asset.height,
  }]))
}

function manualReview(decision: FidelityManualReview['decision'] = 'passed'): FidelityManualReview {
  return {
    schemaVersion: 1,
    caseId: fidelityCase.id,
    reviewer: 'lead',
    reviewedAt: now,
    decision,
    checks: {
      productQuantityPreserved: true,
      silhouettePreserved: true,
      colorPatternMaterialPreserved: true,
      backgroundIntentional: true,
      noExtraOrDuplicatedProduct: true,
      textPostProcessingCorrect: true,
    },
  }
}

test('a locally valid case still needs human visual review', () => {
  const evaluation = evaluateFidelityCase({ fidelityCase, result: result(), actualSourceSha256: sourceHash, files: files() })
  assert.equal(evaluation.localStatus, 'passed')
  assert.equal(evaluation.status, 'needs-human')
  assert.ok(evaluation.checks.some((check) => check.code === 'manual.review' && check.status === 'warning'))
})

test('a complete manual review can pass only when local checks also pass', () => {
  const evaluation = evaluateFidelityCase({ fidelityCase, result: result(), actualSourceSha256: sourceHash, files: files(), manualReview: manualReview() })
  assert.equal(evaluation.localStatus, 'passed')
  assert.equal(evaluation.status, 'passed')
  assert.equal(evaluation.manualReview?.reviewer, 'lead')
})

test('source hash drift is a hard failure', () => {
  const evaluation = evaluateFidelityCase({ fidelityCase, result: result(), actualSourceSha256: 'b'.repeat(64), files: files(), manualReview: manualReview() })
  assert.equal(evaluation.status, 'failed')
  assert.ok(evaluation.checks.some((check) => check.code === 'source.hash' && check.status === 'failed'))
})

test('cloud calls and silent Sharp fallback are hard failures', () => {
  const cloudResult = result()
  cloudResult.usage.cloudCalls = 1
  cloudResult.generations[0]!.usage.cloudCalls = 1
  const cloud = evaluateFidelityCase({ fidelityCase, result: cloudResult, actualSourceSha256: sourceHash, files: files(), manualReview: manualReview() })
  assert.equal(cloud.status, 'failed')

  const fallbackResult = result()
  fallbackResult.generations[0] = { ...fallbackResult.generations[0]!, providerId: 'sharp', workflowId: undefined }
  const fallback = evaluateFidelityCase({ fidelityCase, result: fallbackResult, actualSourceSha256: sourceHash, files: files(), manualReview: manualReview() })
  assert.equal(fallback.status, 'failed')
  assert.ok(fallback.checks.some((check) => check.code === 'asset.main-square.provider' && check.status === 'failed'))
})

test('a failed manual checklist overrides a passed local review', () => {
  const review = manualReview('failed')
  review.checks.silhouettePreserved = false
  const evaluation = evaluateFidelityCase({ fidelityCase, result: result(), actualSourceSha256: sourceHash, files: files(), manualReview: review })
  assert.equal(evaluation.status, 'failed')
  assert.ok(evaluation.checks.some((check) => check.code === 'manual.checklist' && check.status === 'failed'))
})

test('report markdown preserves provider totals and the six visual checks', () => {
  const passed = evaluateFidelityCase({ fidelityCase, result: result(), actualSourceSha256: sourceHash, files: files(), manualReview: manualReview() })
  const report = buildFidelityReport({
    id: 'product-fidelity-v1', path: '/workflow.json', sha256: 'c'.repeat(64), checkpoint: 'test.safetensors',
    denoise: 0.25, steps: 20, cfg: 6.5, sampler: 'dpmpp_2m', scheduler: 'karras',
  }, [passed], now)
  assert.deepEqual(report.summary, { total: 1, passed: 1, failed: 0, needsHuman: 0, cloudCalls: 0, comfyuiGenerations: 1, sharpGenerations: 1 })
  const markdown = renderFidelityReportMarkdown(report)
  assert.match(markdown, /ComfyUI 1 次，Sharp 1 次/)
  assert.match(markdown, /productQuantityPreserved：通过/)
  assert.match(markdown, /textPostProcessingCorrect：通过/)
})
