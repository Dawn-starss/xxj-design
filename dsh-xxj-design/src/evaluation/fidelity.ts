import { z } from 'zod'
import type { AssetSpec, GenerationResult, ReviewReport } from '../core/types.ts'
import type { ProviderMode } from '../agent/orchestrator.ts'

export const FIDELITY_CHECK_KEYS = [
  'productQuantityPreserved',
  'silhouettePreserved',
  'colorPatternMaterialPreserved',
  'backgroundIntentional',
  'noExtraOrDuplicatedProduct',
  'textPostProcessingCorrect',
] as const

export type FidelityCheckKey = (typeof FIDELITY_CHECK_KEYS)[number]
export type FidelityStatus = 'passed' | 'failed' | 'needs-human'

export const fidelityCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/),
  label: z.string().min(1),
  categoryId: z.string().min(1),
  imagePath: z.string().min(1),
  imageSha256: z.string().regex(/^[a-f0-9]{64}$/),
  productId: z.string().min(1).optional(),
  headline: z.string().optional(),
  subline: z.string().optional(),
  expected: z.object({
    productKind: z.string().min(1),
    quantity: z.number().int().positive(),
    features: z.array(z.string().min(1)).min(1),
    visualChecks: z.array(z.string().min(1)).min(1),
  }),
})

export const fidelityCasesFileSchema = z.object({
  schemaVersion: z.literal(1),
  cases: z.array(fidelityCaseSchema).min(1),
})

const fidelityChecksSchema = z.object({
  productQuantityPreserved: z.boolean(),
  silhouettePreserved: z.boolean(),
  colorPatternMaterialPreserved: z.boolean(),
  backgroundIntentional: z.boolean(),
  noExtraOrDuplicatedProduct: z.boolean(),
  textPostProcessingCorrect: z.boolean(),
})

export const fidelityManualReviewSchema = z.object({
  schemaVersion: z.literal(1),
  caseId: z.string().min(1),
  reviewer: z.string().min(1),
  reviewedAt: z.string().min(1),
  decision: z.enum(['passed', 'failed', 'needs-human']),
  checks: fidelityChecksSchema,
  notes: z.array(z.string()).optional(),
})

export const fidelityReviewsFileSchema = z.object({
  schemaVersion: z.literal(1),
  reviews: z.array(fidelityManualReviewSchema).min(1),
})

export type FidelityCase = z.infer<typeof fidelityCaseSchema>
export type FidelityCasesFile = z.infer<typeof fidelityCasesFileSchema>
export type FidelityManualReview = z.infer<typeof fidelityManualReviewSchema>
export type FidelityReviewsFile = z.infer<typeof fidelityReviewsFileSchema>

export interface FidelityPipelineResult {
  assets: AssetSpec[]
  generations: GenerationResult[]
  reviews: ReviewReport[]
  outputDir: string
  createdAt: string
  providerMode: ProviderMode
  usage: {
    attempts: number
    successes: number
    cloudCalls: number
    providerCalls: number
  }
}

export interface FidelityFileInspection {
  path: string
  exists: boolean
  bytes: number
  width?: number | undefined
  height?: number | undefined
  error?: string | undefined
}

export interface FidelityCheckResult {
  code: string
  status: 'passed' | 'failed' | 'warning' | 'info'
  message: string
}

export interface FidelityAssetResult {
  assetId: string
  role: string
  kind: AssetSpec['kind']
  expectedDimensions: { width: number; height: number }
  providerId: string
  workflowId?: string | undefined
  outputPaths: string[]
  files: FidelityFileInspection[]
  localReview: ReviewReport
}

export interface FidelityCaseResult {
  caseId: string
  label: string
  categoryId: string
  sourceImagePath: string
  expectedSourceSha256: string
  actualSourceSha256: string
  expected: FidelityCase['expected']
  outputDir: string
  createdAt: string
  providerMode: ProviderMode
  usage: FidelityPipelineResult['usage']
  checks: FidelityCheckResult[]
  assets: FidelityAssetResult[]
  manualReview?: FidelityManualReview | undefined
  localStatus: FidelityStatus
  status: FidelityStatus
}

export interface FidelityEvaluationInput {
  fidelityCase: FidelityCase
  result: FidelityPipelineResult
  actualSourceSha256: string
  files: Record<string, FidelityFileInspection>
  manualReview?: FidelityManualReview | undefined
}

export interface FidelityReport {
  schemaVersion: 1
  generatedAt: string
  workflow: {
    id: 'product-fidelity-v1'
    path: string
    sha256: string
    checkpoint: string
    denoise: number
    steps: number
    cfg: number
    sampler: string
    scheduler: string
  }
  summary: {
    total: number
    passed: number
    failed: number
    needsHuman: number
    cloudCalls: number
    comfyuiGenerations: number
    sharpGenerations: number
  }
  cases: FidelityCaseResult[]
}

export function evaluateFidelityCase(input: FidelityEvaluationInput): FidelityCaseResult {
  const checks: FidelityCheckResult[] = []
  const add = (code: string, ok: boolean, message: string, severity: FidelityCheckResult['status'] = ok ? 'passed' : 'failed'): void => {
    checks.push({ code, status: severity, message })
  }
  const { fidelityCase, result, actualSourceSha256, files } = input
  add('source.hash', actualSourceSha256 === fidelityCase.imageSha256, 'Source SHA-256 ' + (actualSourceSha256 === fidelityCase.imageSha256 ? 'matches the approved fixture.' : 'does not match the approved fixture.'))
  add('provider.mode', result.providerMode === 'comfyui', 'Pipeline provider mode is ' + result.providerMode + '.')
  add('usage.cloud-calls', result.usage.cloudCalls === 0, 'Cloud calls: ' + result.usage.cloudCalls + '.')
  add('usage.successes', result.usage.successes === result.assets.length, 'Successful generations: ' + result.usage.successes + '/' + result.assets.length + '.')
  add('usage.provider-calls', result.usage.providerCalls === result.assets.length, 'Provider calls: ' + result.usage.providerCalls + '/' + result.assets.length + '.')
  add('usage.attempts', result.usage.attempts >= result.assets.length, 'Generation attempts: ' + result.usage.attempts + '/' + result.assets.length + '.')

  const assetResults: FidelityAssetResult[] = []
  let comfyuiGenerations = 0
  let sharpGenerations = 0
  for (const asset of result.assets) {
    const generation = result.generations.find((item) => item.assetId === asset.id)
    const assetReview = generation ? result.reviews[result.generations.indexOf(generation)] : undefined
    add('asset.' + asset.id + '.generation', Boolean(generation), 'Generation exists for ' + asset.role + '.')
    add('asset.' + asset.id + '.review', assetReview?.status === 'passed', 'Local review for ' + asset.role + ' is ' + (assetReview?.status ?? 'missing') + '.')
    if (!generation) continue

    const expectedProvider = asset.role === 'white-background' ? 'sharp' : 'comfyui'
    add('asset.' + asset.id + '.provider', generation.providerId === expectedProvider, asset.role + ' used ' + generation.providerId + '; expected ' + expectedProvider + '.')
    if (generation.providerId === 'comfyui') {
      comfyuiGenerations += 1
      add('asset.' + asset.id + '.workflow', generation.workflowId === 'product-fidelity-v1', 'ComfyUI workflow is ' + (generation.workflowId ?? 'missing') + '.')
      add('asset.' + asset.id + '.provenance', generation.provenance.inputHashes.includes(fidelityCase.imageSha256), 'ComfyUI provenance includes the approved source hash.')
    } else if (generation.providerId === 'sharp') {
      sharpGenerations += 1
    }
    add('asset.' + asset.id + '.cloud-calls', generation.usage.cloudCalls === 0, asset.role + ' cloud calls: ' + generation.usage.cloudCalls + '.')

    const inspectedFiles = generation.outputPaths.map((path) => files[path] ?? { path, exists: false, bytes: 0, error: 'File was not inspected.' })
    for (const file of inspectedFiles) {
      add('asset.' + asset.id + '.file-exists', file.exists, 'Output exists: ' + file.path)
      add('asset.' + asset.id + '.file-size', file.exists && file.bytes > 1024, 'Output is larger than 1 KiB: ' + file.path)
      add('asset.' + asset.id + '.dimensions', file.exists && file.width === asset.width && file.height === asset.height, 'Output dimensions match ' + asset.width + '×' + asset.height + ': ' + file.path)
    }
    assetResults.push({
      assetId: asset.id,
      role: asset.role,
      kind: asset.kind,
      expectedDimensions: { width: asset.width, height: asset.height },
      providerId: generation.providerId,
      ...(generation.workflowId === undefined ? {} : { workflowId: generation.workflowId }),
      outputPaths: generation.outputPaths,
      files: inspectedFiles,
      localReview: assetReview ?? { status: 'failed', issues: [{ severity: 'error', code: 'missing-review', message: 'Missing local review for ' + asset.id, assetId: asset.id }], checkedAt: result.createdAt, reviewer: 'local-rules' },
    })
  }
  add('provider.comfyui-present', comfyuiGenerations > 0, 'At least one non-white asset was generated by ComfyUI.')
  add('provider.sharp-present', sharpGenerations > 0, 'At least one white-background asset was generated by Sharp.')

  const localStatus: FidelityStatus = checks.some((check) => check.status === 'failed') ? 'failed' : 'passed'
  let status: FidelityStatus = localStatus
  if (input.manualReview) {
    const review = input.manualReview
    add('manual.case-id', review.caseId === fidelityCase.id, 'Manual review belongs to ' + review.caseId + '.')
    const failedChecks = FIDELITY_CHECK_KEYS.filter((key) => !review.checks[key])
    add('manual.checklist', failedChecks.length === 0, failedChecks.length === 0 ? 'All six visual fidelity checks passed.' : 'Failed visual checks: ' + failedChecks.join(', ') + '.')
    if (review.caseId !== fidelityCase.id || review.decision === 'failed' || failedChecks.length > 0) status = 'failed'
    else if (review.decision === 'needs-human') status = 'needs-human'
    else if (localStatus === 'passed') status = 'passed'
  } else {
    status = localStatus === 'failed' ? 'failed' : 'needs-human'
    checks.push({ code: 'manual.review', status: 'warning', message: 'Manual visual review is required before this case can pass.' })
  }

  return {
    caseId: fidelityCase.id,
    label: fidelityCase.label,
    categoryId: fidelityCase.categoryId,
    sourceImagePath: fidelityCase.imagePath,
    expectedSourceSha256: fidelityCase.imageSha256,
    actualSourceSha256,
    expected: fidelityCase.expected,
    outputDir: result.outputDir,
    createdAt: result.createdAt,
    providerMode: result.providerMode,
    usage: result.usage,
    checks,
    assets: assetResults,
    ...(input.manualReview ? { manualReview: input.manualReview } : {}),
    localStatus,
    status,
  }
}

export function buildFidelityReport(workflow: FidelityReport['workflow'], cases: FidelityCaseResult[], generatedAt = new Date().toISOString()): FidelityReport {
  return {
    schemaVersion: 1,
    generatedAt,
    workflow,
    summary: {
      total: cases.length,
      passed: cases.filter((item) => item.status === 'passed').length,
      failed: cases.filter((item) => item.status === 'failed').length,
      needsHuman: cases.filter((item) => item.status === 'needs-human').length,
      cloudCalls: cases.reduce((total, item) => total + item.usage.cloudCalls, 0),
      comfyuiGenerations: cases.reduce((total, item) => total + item.assets.filter((asset) => asset.providerId === 'comfyui').length, 0),
      sharpGenerations: cases.reduce((total, item) => total + item.assets.filter((asset) => asset.providerId === 'sharp').length, 0),
    },
    cases,
  }
}

function markdownPath(path: string): string {
  return '<' + path.replaceAll('\\', '/') + '>'
}

export function renderFidelityReportMarkdown(report: FidelityReport): string {
  const lines: string[] = [
    '# ComfyUI 多类目商品保真回归报告',
    '',
    '- 生成时间：' + report.generatedAt,
    '- 工作流：' + report.workflow.id + '（denoise ' + report.workflow.denoise + '，steps ' + report.workflow.steps + '，cfg ' + report.workflow.cfg + '，' + report.workflow.sampler + '/' + report.workflow.scheduler + '）',
    '- 工作流文件：[' + report.workflow.path + '](' + markdownPath(report.workflow.path) + ')',
    '- 工作流 SHA-256：`' + report.workflow.sha256 + '`',
    '- 汇总：' + report.summary.passed + ' passed / ' + report.summary.failed + ' failed / ' + report.summary.needsHuman + ' needs-human；云端调用 ' + report.summary.cloudCalls,
    '- Provider：ComfyUI ' + report.summary.comfyuiGenerations + ' 次，Sharp ' + report.summary.sharpGenerations + ' 次',
    '',
    '## 用例结果',
    '',
    '| 用例 | 类目 | 源图哈希 | 本地检查 | 人工复核 | 最终状态 | 产物 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const item of report.cases) {
    const manual = item.manualReview?.decision ?? 'pending'
    lines.push('| ' + item.label + ' | ' + item.categoryId + ' | `' + item.actualSourceSha256.slice(0, 12) + '` | ' + item.localStatus + ' | ' + manual + ' | **' + item.status + '** | [fidelity.json](' + markdownPath(item.outputDir + '/fidelity.json') + ') · [manifest.json](' + markdownPath(item.outputDir + '/manifest.json') + ') |')
  }
  lines.push('', '## 人工视觉复核清单', '')
  for (const item of report.cases) {
    lines.push('### ' + item.label, '')
    lines.push('- 源图：[' + item.sourceImagePath + '](' + markdownPath(item.sourceImagePath) + ')')
    lines.push('- 期望商品：' + item.expected.productKind + '；数量 ' + item.expected.quantity + '；特征 ' + item.expected.features.join('、'))
    lines.push('- 联系表：[' + item.caseId + '-contact.jpg](' + markdownPath(item.outputDir + '/' + item.caseId + '-contact.jpg') + ')')
    lines.push('- 本地状态：' + item.localStatus + '；最终状态：' + item.status)
    if (item.manualReview) {
      lines.push('- 复核人：' + item.manualReview.reviewer + '；结论：' + item.manualReview.decision)
      for (const key of FIDELITY_CHECK_KEYS) lines.push('  - ' + key + '：' + (item.manualReview.checks[key] ? '通过' : '未通过'))
      if (item.manualReview.notes?.length) lines.push('- 备注：' + item.manualReview.notes.join('；'))
    } else {
      lines.push('- 人工复核：待完成。必须逐项确认商品数量、轮廓、花色/材质、背景、无额外或重复商品、文字后处理。')
    }
    const failures = item.checks.filter((check) => check.status === 'failed')
    if (failures.length) {
      lines.push('', '失败检查：')
      for (const failure of failures) lines.push('- ' + failure.code + '：' + failure.message)
    }
    lines.push('')
  }
  return lines.join('\n')
}
