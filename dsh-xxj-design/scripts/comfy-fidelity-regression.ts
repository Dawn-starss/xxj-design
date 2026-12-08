import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { runSharpPipeline } from '../src/agent/orchestrator.ts'
import { regressionDirectionChoice } from './regression-direction.ts'
import { ComfyProvider } from '../src/providers/comfyProvider.ts'
import { buildFidelityContactSheet } from '../src/evaluation/contactSheet.ts'
import {
  buildFidelityReport,
  evaluateFidelityCase,
  fidelityCasesFileSchema,
  fidelityReviewsFileSchema,
  renderFidelityReportMarkdown,
  type FidelityCase,
  type FidelityCasesFile,
  type FidelityFileInspection,
  type FidelityManualReview,
  type FidelityPipelineResult,
  type FidelityReport,
} from '../src/evaluation/fidelity.ts'

interface CliOptions {
  casesPath: string
  outputDir: string
  reviewPath?: string
  reviewOnly: boolean
  minCases: number
  comfyuiUrl: string
  workflowPath: string
  requestTimeoutMs: number
  pollTimeoutMs: number
}

const here = dirname(fileURLToPath(import.meta.url))
const defaultWorkflowPath = resolve(here, '../workflows/comfyui/product-fidelity-v1.json')

function usage(): string {
  return [
    'Usage: tsx scripts/comfy-fidelity-regression.ts --cases <cases.json> --out <directory> [options]',
    '',
    'Options:',
    '  --review <reviews.json>       Manual visual review file',
    '  --review-only                 Re-evaluate existing manifests without generation',
    '  --min-cases <n>               Minimum approved source cases (default: 3)',
    '  --comfyui-url <url>           ComfyUI base URL (default: http://127.0.0.1:8188)',
    '  --workflow <path>             product-fidelity-v1 workflow path',
    '  --request-timeout-ms <n>      ComfyUI request timeout (default: 30000)',
    '  --poll-timeout-ms <n>         ComfyUI polling timeout (default: 300000)',
    '  --help                        Show this help',
  ].join('\n')
}

function parseArgs(argv: string[]): CliOptions {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--help' || arg === '-h') {
      console.log(usage())
      process.exit(0)
    }
    if (arg === '--review-only') {
      flags.add(arg)
      continue
    }
    if (!arg.startsWith('--')) throw new Error('Unexpected argument: ' + arg)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + arg)
    values.set(arg, value)
    index += 1
  }
  const casesPath = values.get('--cases')
  const outputDir = values.get('--out')
  if (!casesPath || !outputDir) throw new Error('--cases and --out are required')
  const minCases = Number(values.get('--min-cases') ?? '3')
  const requestTimeoutMs = Number(values.get('--request-timeout-ms') ?? '30000')
  const pollTimeoutMs = Number(values.get('--poll-timeout-ms') ?? '300000')
  if (!Number.isInteger(minCases) || minCases < 1) throw new Error('--min-cases must be a positive integer')
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) throw new Error('--request-timeout-ms must be a positive integer')
  if (!Number.isInteger(pollTimeoutMs) || pollTimeoutMs < 1) throw new Error('--poll-timeout-ms must be a positive integer')
  const reviewPath = values.get('--review')
  const workflowPath = values.get('--workflow')
  const comfyuiUrl = values.get('--comfyui-url')
  return {
    casesPath: resolve(casesPath),
    outputDir: resolve(outputDir),
    ...(reviewPath ? { reviewPath: resolve(reviewPath) } : {}),
    reviewOnly: flags.has('--review-only'),
    minCases,
    comfyuiUrl: comfyuiUrl ?? 'http://127.0.0.1:8188',
    workflowPath: workflowPath ? resolve(workflowPath) : defaultWorkflowPath,
    requestTimeoutMs,
    pollTimeoutMs,
  }
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown
}

async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

function resolveCasePath(casesPath: string, imagePath: string): string {
  return isAbsolute(imagePath) ? imagePath : resolve(dirname(casesPath), imagePath)
}

function normalizeCases(file: FidelityCasesFile, casesPath: string): FidelityCase[] {
  const ids = new Set<string>()
  return file.cases.map((item) => {
    if (ids.has(item.id)) throw new Error('Duplicate fidelity case id: ' + item.id)
    ids.add(item.id)
    return { ...item, imagePath: resolveCasePath(casesPath, item.imagePath) }
  })
}

async function loadReviews(path?: string): Promise<Map<string, FidelityManualReview>> {
  if (!path) return new Map()
  const parsed = fidelityReviewsFileSchema.parse(await readJson(path))
  const reviews = new Map<string, FidelityManualReview>()
  for (const review of parsed.reviews) {
    if (reviews.has(review.caseId)) throw new Error('Duplicate manual review for case: ' + review.caseId)
    reviews.set(review.caseId, review)
  }
  return reviews
}

async function inspectFile(path: string): Promise<FidelityFileInspection> {
  try {
    const info = await stat(path)
    const metadata = await sharp(path).metadata()
    return { path, exists: true, bytes: info.size, width: metadata.width, height: metadata.height }
  } catch (error) {
    return { path, exists: false, bytes: 0, error: error instanceof Error ? error.message : String(error) }
  }
}

async function inspectOutputs(result: FidelityPipelineResult): Promise<Record<string, FidelityFileInspection>> {
  const paths = [...new Set(result.generations.flatMap((generation) => generation.outputPaths))]
  const entries = await Promise.all(paths.map(async (path) => [path, await inspectFile(path)] as const))
  return Object.fromEntries(entries)
}

async function workflowMetadata(path: string): Promise<FidelityReport['workflow']> {
  const workflow = JSON.parse(await readFile(path, 'utf8')) as {
    meta?: { id?: string; checkpoint?: string; denoise?: number; steps?: number; cfg?: number; sampler?: string; scheduler?: string }
    prompt?: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>
  }
  const meta = workflow.meta ?? {}
  const sampler = Object.values(workflow.prompt ?? {}).find((node) => node.class_type === 'KSampler')?.inputs
  return {
    id: 'product-fidelity-v1',
    path,
    sha256: await sha256(path),
    checkpoint: meta.checkpoint ?? String(sampler?.model ?? 'unknown'),
    denoise: meta.denoise ?? Number(sampler?.denoise ?? 0),
    steps: meta.steps ?? Number(sampler?.steps ?? 0),
    cfg: meta.cfg ?? Number(sampler?.cfg ?? 0),
    sampler: meta.sampler ?? String(sampler?.sampler_name ?? 'unknown'),
    scheduler: meta.scheduler ?? String(sampler?.scheduler ?? 'unknown'),
  }
}

async function loadExistingResult(caseOutputDir: string): Promise<FidelityPipelineResult> {
  const manifest = JSON.parse(await readFile(resolve(caseOutputDir, 'manifest.json'), 'utf8')) as FidelityPipelineResult
  return manifest
}

async function buildContactSheet(fidelityCase: FidelityCase, result: FidelityPipelineResult, caseOutputDir: string): Promise<string> {
  const items = [{ label: 'SOURCE', path: fidelityCase.imagePath }]
  for (const generation of result.generations) {
    const asset = result.assets.find((item) => item.id === generation.assetId)
    if (!asset) continue
    if (generation.providerId === 'comfyui') {
      const scenePath = resolve(dirname(generation.outputPaths[0]!), generation.assetId + '-scene.png')
      items.push({ label: asset.role.toUpperCase() + ' SCENE', path: scenePath })
    }
    items.push({ label: asset.role.toUpperCase(), path: generation.outputPaths[0]! })
  }
  const outputPath = resolve(caseOutputDir, fidelityCase.id + '-contact.jpg')
  await buildFidelityContactSheet({ items, outputPath })
  return outputPath
}

async function assertComfyuiReady(options: CliOptions): Promise<void> {
  const provider = new ComfyProvider({
    outputDir: options.outputDir,
    baseUrl: options.comfyuiUrl,
    requestTimeoutMs: options.requestTimeoutMs,
    workflowPath: options.workflowPath,
  })
  const health = await provider.healthcheck()
  if (!health.ok) {
    throw new Error('ComfyUI preflight failed at ' + options.comfyuiUrl + ': ' + health.detail + '. Start the local service or explicitly authorize a local-only start; fidelity regression never falls back to Sharp.')
  }
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2))
  const casesFile = fidelityCasesFileSchema.parse(await readJson(options.casesPath))
  const cases = normalizeCases(casesFile, options.casesPath)
  if (cases.length < options.minCases) throw new Error('At least ' + options.minCases + ' approved source cases are required; got ' + cases.length)
  const reviews = await loadReviews(options.reviewPath)
  const workflow = await workflowMetadata(options.workflowPath)
  if (!options.reviewOnly) await assertComfyuiReady(options)
  await mkdir(options.outputDir, { recursive: true })
  const results: Awaited<ReturnType<typeof evaluateFidelityCase>>[] = []

  for (const fidelityCase of cases) {
    const caseOutputDir = resolve(options.outputDir, fidelityCase.id)
    let result: FidelityPipelineResult
    if (options.reviewOnly) {
      result = await loadExistingResult(caseOutputDir)
    } else {
      console.log('[fidelity] run ' + fidelityCase.id + ' -> ' + caseOutputDir)
      const directionChoice = await regressionDirectionChoice(fidelityCase.imagePath, fidelityCase.categoryId, fidelityCase.productId)
      result = await runSharpPipeline({
        directionChoice,
        imagePath: fidelityCase.imagePath,
        outputDir: caseOutputDir,
        categoryId: fidelityCase.categoryId,
        ...(fidelityCase.productId ? { productId: fidelityCase.productId } : {}),
        ...(fidelityCase.headline ? { headline: fidelityCase.headline } : {}),
        ...(fidelityCase.subline ? { subline: fidelityCase.subline } : {}),
        mainCount: 2,
        detailCount: 1,
        includeWhiteBackground: true,
        providerMode: 'comfyui',
        comfyuiUrl: options.comfyuiUrl,
        comfyuiWorkflowPath: options.workflowPath,
        providerRequestTimeoutMs: options.requestTimeoutMs,
        providerPollTimeoutMs: options.pollTimeoutMs,
        fallbackToSharp: false,
        learningEnabled: false,
      })
    }
    const actualSourceSha256 = await sha256(fidelityCase.imagePath)
    const files = await inspectOutputs(result)
    const evaluation = evaluateFidelityCase({
      fidelityCase,
      result,
      actualSourceSha256,
      files,
      ...(reviews.has(fidelityCase.id) ? { manualReview: reviews.get(fidelityCase.id) } : {}),
    })
    await mkdir(caseOutputDir, { recursive: true })
    await Promise.all([
      writeFile(resolve(caseOutputDir, 'fidelity.json'), JSON.stringify(evaluation, null, 2), 'utf8'),
      buildContactSheet(fidelityCase, result, caseOutputDir),
    ])
    results.push(evaluation)
    console.log('[fidelity] ' + fidelityCase.id + ': ' + evaluation.localStatus + ' -> ' + evaluation.status)
  }

  const report = buildFidelityReport(workflow, results)
  await Promise.all([
    writeFile(resolve(options.outputDir, 'fidelity-report.json'), JSON.stringify(report, null, 2), 'utf8'),
    writeFile(resolve(options.outputDir, 'fidelity-report.md'), renderFidelityReportMarkdown(report), 'utf8'),
  ])
  console.log('[fidelity] summary: ' + report.summary.passed + ' passed, ' + report.summary.failed + ' failed, ' + report.summary.needsHuman + ' needs-human, cloudCalls=' + report.summary.cloudCalls)
  console.log('[fidelity] report: ' + relative(process.cwd(), resolve(options.outputDir, 'fidelity-report.md')))
  if (report.summary.failed > 0) return 1
  if (report.summary.needsHuman > 0) return 2
  return 0
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exitCode = 1
})
