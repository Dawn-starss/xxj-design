import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runSharpPipeline } from '../src/agent/orchestrator.ts'
import type { SharpPipelineResult } from '../src/agent/orchestrator.ts'
import { regressionDirectionChoice } from './regression-direction.ts'
import { buildFidelityContactSheet } from '../src/evaluation/contactSheet.ts'
import type { FidelityContactItem } from '../src/evaluation/contactSheet.ts'
import { ComfyProvider } from '../src/providers/comfyProvider.ts'
import { assertComfyuiQueueIdle } from '../src/providers/comfyQueue.ts'

interface CliOptions {
  imagePath: string
  outputDir: string
  categoryId?: string
  productId?: string
  headline?: string
  subline?: string
  comfyuiUrl: string
  workflowPath: string
  requestTimeoutMs: number
  pollTimeoutMs: number
}

interface SceneWorkflowMetadata {
  id: string
  path: string
  sha256: string
  checkpoint: string
  denoise: number
  steps: number
  cfg: number
  sampler: string
  scheduler: string
}

interface SceneSmokeCheck {
  code: string
  status: 'passed' | 'failed'
  detail: string
}

interface SceneSmokeReport {
  schemaVersion: 1
  localStatus: 'passed' | 'failed'
  visualReview: 'needs-human'
  sourceImagePath: string
  sourceSha256: string
  outputDir: string
  workflow: SceneWorkflowMetadata
  checks: SceneSmokeCheck[]
  assetCount: number
  sceneAssetCount: number
  uniqueSceneIds: string[]
  reviewPassed: number
  reviewFailed: number
  usage: SharpPipelineResult['usage']
  contactSheetPath: string
  note: string
}

const here = dirname(fileURLToPath(import.meta.url))
const defaultWorkflowPath = resolve(here, '../workflows/comfyui/product-scene-variants-v2.json')

function usage(): string {
  return [
    'Usage: tsx scripts/comfy-scene-variants.ts --image <path> --out <directory> [options]',
    '',
    'Options:',
    '  --category <id>              Category id (default: accessory fallback)',
    '  --product <id>               Stable product id',
    '  --headline <text>            Local Sharp headline',
    '  --subline <text>             Local Sharp subline',
    '  --comfyui-url <url>          ComfyUI base URL (default: http://127.0.0.1:8188)',
    '  --workflow <path>            product-scene-variants-v2 workflow path (default: SDXL v2)',
    '  --request-timeout-ms <n>     ComfyUI request timeout (default: 30000)',
    '  --poll-timeout-ms <n>        ComfyUI polling timeout (default: 300000)',
    '  --help                       Show this help',
  ].join('\n')
}

function positiveInteger(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(name + ' must be a positive integer')
  return parsed
}

function parseArgs(argv: string[]): CliOptions {
  const values = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--help' || arg === '-h') {
      console.log(usage())
      process.exit(0)
    }
    if (!arg.startsWith('--')) throw new Error('Unexpected argument: ' + arg)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + arg)
    values.set(arg, value)
    index += 1
  }
  const imagePath = values.get('--image')
  const outputDir = values.get('--out')
  if (!imagePath || !outputDir) throw new Error('--image and --out are required')
  const categoryId = values.get('--category')
  const productId = values.get('--product')
  const headline = values.get('--headline')
  const subline = values.get('--subline')
  const workflow = values.get('--workflow')
  return {
    imagePath: resolve(imagePath),
    outputDir: resolve(outputDir),
    ...(categoryId ? { categoryId } : {}),
    ...(productId ? { productId } : {}),
    ...(headline ? { headline } : {}),
    ...(subline ? { subline } : {}),
    comfyuiUrl: values.get('--comfyui-url') ?? 'http://127.0.0.1:8188',
    workflowPath: workflow ? resolve(workflow) : defaultWorkflowPath,
    requestTimeoutMs: positiveInteger(values.get('--request-timeout-ms'), '--request-timeout-ms', 30000),
    pollTimeoutMs: positiveInteger(values.get('--poll-timeout-ms'), '--poll-timeout-ms', 300000),
  }
}

async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

async function workflowMetadata(path: string): Promise<SceneWorkflowMetadata> {
  const workflow = JSON.parse(await readFile(path, 'utf8')) as {
    meta?: { id?: string; checkpoint?: string; denoise?: number; steps?: number; cfg?: number; sampler?: string; scheduler?: string }
    prompt?: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>
  }
  const meta = workflow.meta ?? {}
  const sampler = Object.values(workflow.prompt ?? {}).find((node) => node.class_type === 'KSampler')?.inputs
  return {
    id: meta.id ?? 'product-scene-variants-v2',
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

async function assertComfyuiReady(options: CliOptions): Promise<void> {
  const provider = new ComfyProvider({
    outputDir: options.outputDir,
    baseUrl: options.comfyuiUrl,
    requestTimeoutMs: options.requestTimeoutMs,
    sceneWorkflowPath: options.workflowPath,
  })
  const health = await provider.healthcheck()
  if (!health.ok) {
    throw new Error('ComfyUI preflight failed at ' + options.comfyuiUrl + ': ' + health.detail + '. Start the local service or explicitly authorize a local-only start; scene variants never fall back to Sharp.')
  }
  await assertComfyuiQueueIdle(options.comfyuiUrl, fetch, options.requestTimeoutMs)
}

async function findScenePath(finalPath: string, assetId: string): Promise<string | undefined> {
  const directory = dirname(finalPath)
  const files = await readdir(directory)
  const exact = files.find((file) => file === assetId + '-scene.png')
  if (exact) return resolve(directory, exact)
  const candidate = files.find((file) =>
    file.startsWith(assetId + '-scene') &&
    file.endsWith('.png') &&
    !file.includes('canvas') &&
    !file.includes('mask') &&
    !file.includes('product-layer'),
  )
  return candidate ? resolve(directory, candidate) : undefined
}

async function buildContactSheet(options: CliOptions, result: SharpPipelineResult): Promise<string> {
  const items: FidelityContactItem[] = [{ label: 'SOURCE', path: options.imagePath }]
  for (const generation of result.generations) {
    const asset = result.assets.find((item) => item.id === generation.assetId)
    const finalPath = generation.outputPaths[0]
    if (!asset || !finalPath) continue
    if (asset.sceneVariant) {
      const scenePath = await findScenePath(finalPath, asset.id)
      if (scenePath) items.push({ label: asset.role.toUpperCase() + ' SCENE', path: scenePath })
    }
    items.push({ label: asset.role.toUpperCase(), path: finalPath })
  }
  const outputPath = resolve(options.outputDir, 'scene-contact.jpg')
  await buildFidelityContactSheet({ items, outputPath, cellWidth: 320, cellHeight: 320 })
  return outputPath
}

function buildChecks(result: SharpPipelineResult, expectedWorkflowId: string): SceneSmokeCheck[] {
  const sceneAssets = result.assets.filter((asset) => asset.sceneVariant)
  const sceneGenerations = result.generations.filter((generation) => sceneAssets.some((asset) => asset.id === generation.assetId))
  const uniqueSceneIds = [...new Set(sceneAssets.map((asset) => asset.sceneVariant!.sceneId))].sort()
  const nonWhiteAssets = result.assets.filter((asset) => asset.role !== 'white-background')
  const whiteAssets = result.assets.filter((asset) => asset.role === 'white-background')
  const checks: SceneSmokeCheck[] = [
    {
      code: 'manifest-scene-variants',
      status: result.assets.length > 0 && nonWhiteAssets.every((asset) => asset.sceneVariant) ? 'passed' : 'failed',
      detail: 'Every non-white asset must carry an explicit SceneVariant.',
    },
    {
      code: 'multiple-scene-directions',
      status: uniqueSceneIds.length >= 3 ? 'passed' : 'failed',
      detail: 'Observed scene ids: ' + (uniqueSceneIds.join(', ') || 'none'),
    },
    {
      code: 'scene-workflow-route',
      status: sceneGenerations.length === sceneAssets.length && sceneGenerations.every((generation) => generation.workflowId === expectedWorkflowId) ? 'passed' : 'failed',
      detail: 'Scene generations must use ' + expectedWorkflowId + '.',
    },
    {
      code: 'no-silent-sharp-fallback',
      status: sceneGenerations.length === sceneAssets.length && sceneGenerations.every((generation) => generation.providerId === 'comfyui') ? 'passed' : 'failed',
      detail: 'Every scene asset must be generated by ComfyUI; Sharp is allowed only for white-background.',
    },
    {
      code: 'white-background-stays-sharp',
      status: whiteAssets.every((asset) => result.generations.find((generation) => generation.assetId === asset.id)?.providerId === 'sharp') ? 'passed' : 'failed',
      detail: 'White-background assets must remain on the deterministic Sharp path.',
    },
    {
      code: 'zero-cloud-calls',
      status: result.usage.cloudCalls === 0 ? 'passed' : 'failed',
      detail: 'cloudCalls=' + result.usage.cloudCalls,
    },
    {
      code: 'no-failed-local-review',
      status: result.reviews.every((review) => review.status !== 'failed') ? 'passed' : 'failed',
      detail: 'failed=' + result.reviews.filter((review) => review.status === 'failed').length,
    },
  ]
  return checks
}

function renderMarkdown(report: SceneSmokeReport): string {
  return [
    '# 阶段 3.2 多场景创意变体烟测',
    '',
    '- 本地结构检查：' + report.localStatus,
    '- 人工视觉复核：needs-human（脚本不替代人工判断）',
    '- 源图 SHA-256：' + report.sourceSha256,
    '- 工作流：' + report.workflow.id + ' / denoise=' + report.workflow.denoise + ' / steps=' + report.workflow.steps,
    '- 素材：' + report.assetCount + '，其中场景素材 ' + report.sceneAssetCount,
    '- 场景方向：' + report.uniqueSceneIds.join(', '),
    '- Provider 用量：attempts=' + report.usage.attempts + ' / successes=' + report.usage.successes + ' / providerCalls=' + report.usage.providerCalls + ' / cloudCalls=' + report.usage.cloudCalls,
    '- 联系表：' + report.contactSheetPath,
    '',
    '## 检查',
    '',
    ...report.checks.map((check) => '- ' + check.code + '：' + check.status + ' — ' + check.detail),
    '',
    report.note,
    '',
  ].join('\n')
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2))
  await stat(options.imagePath)
  const workflow = await workflowMetadata(options.workflowPath)
  await assertComfyuiReady(options)
  await mkdir(options.outputDir, { recursive: true })
  const directionChoice = await regressionDirectionChoice(options.imagePath, options.categoryId, options.productId)
  const result = await runSharpPipeline({
    directionChoice,
    imagePath: options.imagePath,
    outputDir: options.outputDir,
    ...(options.categoryId ? { categoryId: options.categoryId } : {}),
    ...(options.productId ? { productId: options.productId } : {}),
    ...(options.headline ? { headline: options.headline } : {}),
    ...(options.subline ? { subline: options.subline } : {}),
    mainCount: 2,
    detailCount: 2,
    includeWhiteBackground: true,
    providerMode: 'comfyui',
    comfyuiUrl: options.comfyuiUrl,
    sceneWorkflowPath: options.workflowPath,
    providerRequestTimeoutMs: options.requestTimeoutMs,
    providerPollTimeoutMs: options.pollTimeoutMs,
    sceneVariants: true,
    fallbackToSharp: false,
    learningEnabled: false,
  })
  const contactSheetPath = await buildContactSheet(options, result)
  const checks = buildChecks(result, workflow.id)
  const sceneAssets = result.assets.filter((asset) => asset.sceneVariant)
  const report: SceneSmokeReport = {
    schemaVersion: 1,
    localStatus: checks.every((check) => check.status === 'passed') ? 'passed' : 'failed',
    visualReview: 'needs-human',
    sourceImagePath: options.imagePath,
    sourceSha256: await sha256(options.imagePath),
    outputDir: options.outputDir,
    workflow,
    checks,
    assetCount: result.assets.length,
    sceneAssetCount: sceneAssets.length,
    uniqueSceneIds: [...new Set(sceneAssets.map((asset) => asset.sceneVariant!.sceneId))].sort(),
    reviewPassed: result.reviews.filter((review) => review.status === 'passed').length,
    reviewFailed: result.reviews.filter((review) => review.status === 'failed').length,
    usage: result.usage,
    contactSheetPath,
    note: '本地检查只证明路由、素材契约、场景方向数量与零云调用；背景创意、商品保护、文字后处理仍需逐图人工视觉复核。',
  }
  await Promise.all([
    writeFile(resolve(options.outputDir, 'scene-report.json'), JSON.stringify(report, null, 2), 'utf8'),
    writeFile(resolve(options.outputDir, 'scene-report.md'), renderMarkdown(report), 'utf8'),
  ])
  console.log(JSON.stringify({
    outputDir: options.outputDir,
    localStatus: report.localStatus,
    visualReview: report.visualReview,
    assetCount: report.assetCount,
    sceneAssetCount: report.sceneAssetCount,
    uniqueSceneIds: report.uniqueSceneIds,
    usage: report.usage,
    contactSheetPath,
  }, null, 2))
  return report.localStatus === 'passed' ? 0 : 1
}

main().then((code) => {
  process.exitCode = code
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
