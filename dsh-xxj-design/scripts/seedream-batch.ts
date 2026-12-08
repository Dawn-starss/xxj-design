import { createHash } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { CloudProvider } from '../src/providers/cloudProvider.ts'
import { generateBatch } from '../src/providers/batch.ts'
import {
  isSeedream4Model,
  renderSeedreamPrompt,
  requestSeedreamImageSize,
  SeedreamImagesTransport,
} from '../src/providers/seedreamTransport.ts'
import { buildFidelityContactSheet } from '../src/evaluation/contactSheet.ts'
import type { GenerationRequest, StructuredPrompt } from '../src/core/types.ts'

export interface SeedreamBatchCase {
  id: string
  imagePath: string
  subject: string
  scene: string
}

export interface SeedreamBatchCliOptions {
  inputPath: string
  outputDir: string
  baseUrl: string
  model: string
  apiKeyEnv: string
  timeoutMs: number
  maxCloudCalls: number
  concurrency: number
  allowCloud: boolean
  allowUpload: boolean
}

function usage(): string {
  return [
    'Usage: npm run seedream-batch -- --input <cases.json> --out <dir> --allow-cloud --allow-upload [options]',
    '',
    'Options:',
    '  --input <path>         JSON array of {id,imagePath,subject,scene}',
    '  --out <dir>            Output directory; refuses to overwrite report.json',
    '  --max-cloud-calls <n>  Hard cloud-call cap for the whole batch (default: 4)',
    '  --concurrency <n>      Bounded concurrency, 1-4 (default: 2)',
    '  --base-url <url>       Seedream-compatible API base',
    '  --model <model>        Seedream 4.0 model',
    '  --api-key-env <name>   Environment variable holding the API key',
    '  --timeout-ms <ms>      Per-request timeout (default: 180000)',
    '  --allow-cloud          Explicitly authorize cloud calls within the cap',
    '  --allow-upload         Explicitly authorize uploading source images',
    '  --help                 Show this help',
  ].join('\n')
}

export function parseSeedreamBatchArgs(argv: string[]): SeedreamBatchCliOptions | undefined {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token) continue
    if (token === '--help' || token === '-h') {
      console.log(usage())
      return undefined
    }
    if (token === '--allow-cloud' || token === '--allow-upload') {
      flags.add(token)
      continue
    }
    if (!token.startsWith('--')) throw new Error('Unexpected argument: ' + token)
    const key = token.slice(2)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + token)
    values.set(key, value)
    index += 1
  }
  const inputPath = values.get('input')
  const outputDir = values.get('out')
  if (!inputPath) throw new Error('--input is required')
  if (!outputDir) throw new Error('--out is required')
  const timeoutMs = Number(values.get('timeout-ms') ?? 180_000)
  const maxCloudCalls = Number(values.get('max-cloud-calls') ?? 4)
  const concurrency = Number(values.get('concurrency') ?? 2)
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('--timeout-ms must be a positive integer')
  if (!Number.isInteger(maxCloudCalls) || maxCloudCalls < 1) throw new Error('--max-cloud-calls must be a positive integer')
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new Error('--concurrency must be an integer from 1 to 4')
  return {
    inputPath: resolve(inputPath),
    outputDir: resolve(outputDir),
    baseUrl: values.get('base-url') ?? process.env.SEEDREAM_BASE_URL ?? 'http://127.0.0.1:3425/v1',
    model: values.get('model') ?? process.env.SEEDREAM_MODEL ?? 'volcengine/doubao-seedream-4-0-20260415',
    apiKeyEnv: values.get('api-key-env') ?? 'SEEDREAM_API_KEY',
    timeoutMs,
    maxCloudCalls,
    concurrency,
    allowCloud: flags.has('--allow-cloud'),
    allowUpload: flags.has('--allow-upload'),
  }
}

export function buildSeedreamBatchPrompt(subject: string, scene: string): StructuredPrompt {
  const safeSubject = subject.replace(/\s+/g, ' ').trim()
  const safeScene = scene.replace(/\s+/g, ' ').trim()
  if (!safeSubject) throw new Error('Batch case subject is required')
  if (!safeScene) throw new Error('Batch case scene is required')
  return {
    positivePrompt: '',
    negativePrompt: '',
    subjectLocks: ['参考商品真实外形', '配色', '材质', '结构', '数量'],
    sceneBrief: safeSubject + '，' + safeScene,
    lightingBrief: '柔和自然光，光照方向与参考图一致，保留真实明暗与高光',
    compositionBrief: '商品主体完整，数量与轮廓不变，背景简洁，主体清晰',
    colorBrief: '色彩自然，不改变商品本身颜色',
    controlHints: [],
    textExclusion: ['文字', '水印', '标志'],
    uncertaintyFlags: [],
    workflowRoute: 'cloud-explore',
    confidence: 1,
    reasoningSummary: 'Seedream 4.0 controlled batch enhancement with explicit product preservation boundaries',
  }
}

async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function loadCases(inputPath: string): Promise<SeedreamBatchCase[]> {
  const parsed = JSON.parse(await readFile(inputPath, 'utf8')) as unknown
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('Batch input must be a non-empty JSON array')
  const ids = new Set<string>()
  const baseDir = dirname(inputPath)
  const cases: SeedreamBatchCase[] = []
  for (const [index, value] of parsed.entries()) {
    if (!value || typeof value !== 'object') throw new Error('Batch case ' + index + ' must be an object')
    const item = value as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const imagePath = typeof item.imagePath === 'string' ? item.imagePath.trim() : ''
    const subject = typeof item.subject === 'string' ? item.subject.trim() : ''
    const scene = typeof item.scene === 'string' ? item.scene.trim() : ''
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Batch case ' + index + ' has an invalid id')
    if (ids.has(id)) throw new Error('Duplicate batch case id: ' + id)
    if (!imagePath || !subject || !scene) throw new Error('Batch case ' + id + ' requires imagePath, subject and scene')
    ids.add(id)
    const resolvedImagePath = resolve(baseDir, imagePath)
    await access(resolvedImagePath)
    cases.push({ id, imagePath: resolvedImagePath, subject, scene })
  }
  return cases
}

function renderMarkdown(report: Record<string, unknown>): string {
  const items = Array.isArray(report.items) ? report.items as Array<Record<string, unknown>> : []
  return [
    '# Seedream 4.0 受控批量云增强',
    '',
    '- 状态：' + String(report.status),
    '- 请求案例：' + String(report.requestedCalls),
    '- 云调用上限：' + String(report.maxCloudCalls),
    '- 成功云调用：' + String(report.successfulCloudCalls),
    '- 实际 Provider 调用：' + String(report.providerCalls),
    '- 总 usage：' + JSON.stringify(report.usage),
    '- 人工视觉复核：needs-human',
    '',
    '| 案例 | 商品 | 状态 | 输出 | 错误 |',
    '| --- | --- | --- | --- | --- |',
    ...items.map((item) => '| ' + String(item.id) + ' | ' + String(item.subject) + ' | ' + String(item.status) + ' | ' + String(item.outputPath ?? 'none') + ' | ' + String(item.error ?? '') + ' |'),
    '',
    '## 边界',
    '',
    '本批次不重试、不切模型、不超云调用上限；技术成功不等于人工视觉验收，也不证明长期批量稳定性或成本。',
    '',
  ].join('\n')
}

async function main(): Promise<number> {
  const options = parseSeedreamBatchArgs(process.argv.slice(2))
  if (!options) return 0
  if (!options.allowCloud) throw new Error('Cloud calls require explicit --allow-cloud')
  if (!options.allowUpload) throw new Error('Source uploads require explicit --allow-upload')
  if (!isSeedream4Model(options.model)) throw new Error('This controlled script supports Seedream 4.0 models only')
  const apiKey = process.env[options.apiKeyEnv]
  if (!apiKey) throw new Error('Missing API key in environment variable ' + options.apiKeyEnv)
  const cases = await loadCases(options.inputPath)
  if (cases.length > options.maxCloudCalls) throw new Error('Batch case count exceeds --max-cloud-calls')
  if (await fileExists(resolve(options.outputDir, 'report.json'))) throw new Error('Refusing to overwrite an existing report.json')

  const requests: GenerationRequest[] = []
  const requestMeta = new Map<string, { prompt: string; sourceSha256: string; requestedSize: string }>()
  for (const item of cases) {
    const metadata = await sharp(item.imagePath).metadata()
    if (!metadata.width || !metadata.height) throw new Error('Cannot determine source image dimensions: ' + item.imagePath)
    const structuredPrompt = buildSeedreamBatchPrompt(item.subject, item.scene)
    const prompt = renderSeedreamPrompt(structuredPrompt)
    const sourceSha256 = await sha256File(item.imagePath)
    const requestedSize = requestSeedreamImageSize(metadata.width, metadata.height)
    const promptHash = createHash('sha256').update(prompt).digest('hex').slice(0, 16)
    requests.push({
      idempotencyKey: 'seedream-batch-' + item.id + '-' + sourceSha256 + '-' + promptHash,
      assetSpec: {
        id: item.id,
        kind: 'main',
        role: 'main-square',
        salesTask: 'controlled-cloud-batch-enhancement',
        width: metadata.width,
        height: metadata.height,
        sourceImageId: 'source',
        requiredFacts: [],
        priority: 1,
      },
      sourceImages: [item.imagePath],
      prompt: structuredPrompt,
      providerId: 'seedream',
      budget: { allowCloud: true, maxCloudCalls: 1, maxTotalCalls: 1 },
      privacy: { allowUpload: true },
    })
    requestMeta.set(item.id, { prompt, sourceSha256, requestedSize })
  }

  const transport = new SeedreamImagesTransport({
    baseUrl: options.baseUrl,
    apiKey,
    model: options.model,
    outputDirectory: options.outputDir,
    requestTimeoutMs: options.timeoutMs,
  })
  const provider = new CloudProvider({ id: 'seedream', model: options.model, transport, maxBatch: options.concurrency })
  const report: Record<string, unknown> = {
    schemaVersion: 1,
    experiment: 'batch-seedream-4-enhancement',
    status: 'failed',
    localStatus: 'failed',
    visualReview: 'needs-human',
    model: options.model,
    requestedCalls: cases.length,
    maxCloudCalls: options.maxCloudCalls,
    concurrency: options.concurrency,
    successfulCloudCalls: 0,
    providerCalls: 0,
    usage: { attempts: 0, successes: 0, cloudCalls: 0 },
    items: [],
    contactSheetPath: null,
  }
  await mkdir(options.outputDir, { recursive: true })
  try {
    const batch = await generateBatch(provider, requests, {
      concurrency: options.concurrency,
      stopOnError: false,
      maxCloudCalls: options.maxCloudCalls,
    })
    const resultById = new Map(batch.results.map((result) => [result.assetId, result]))
    const failureById = new Map(batch.failures.map((failure) => [failure.request.assetSpec.id, failure.error]))
    const contactItems: Array<{ label: string; path: string }> = []
    const itemReports: Array<Record<string, unknown>> = []
    for (const item of cases) {
      const meta = requestMeta.get(item.id)!
      const result = resultById.get(item.id)
      const error = failureById.get(item.id)
      contactItems.push({ label: item.id + ' SOURCE', path: item.imagePath })
      if (result) {
        const outputPath = result.outputPaths[0]
        if (!outputPath) throw new Error('Seedream transport returned no output path for ' + item.id)
        const outputMetadata = await sharp(outputPath).metadata()
        const caseContactSheetPath = resolve(options.outputDir, item.id + '-compare.jpg')
        await buildFidelityContactSheet({
          items: [
            { label: 'SOURCE', path: item.imagePath },
            { label: 'SEEDREAM 4.0', path: outputPath },
          ],
          outputPath: caseContactSheetPath,
          cellWidth: 480,
          cellHeight: 640,
        })
        contactItems.push({ label: item.id + ' SEEDREAM', path: outputPath })
        itemReports.push({
          id: item.id,
          subject: item.subject,
          scene: item.scene,
          status: 'completed',
          sourceImage: item.imagePath,
          sourceSha256: meta.sourceSha256,
          prompt: meta.prompt,
          requestedSize: meta.requestedSize,
          outputPath,
          outputSha256: await sha256File(outputPath),
          outputDimensions: { width: outputMetadata.width, height: outputMetadata.height },
          usage: result.usage,
          warnings: result.warnings,
          contactSheetPath: caseContactSheetPath,
        })
      } else {
        itemReports.push({
          id: item.id,
          subject: item.subject,
          scene: item.scene,
          status: 'failed',
          sourceImage: item.imagePath,
          sourceSha256: meta.sourceSha256,
          prompt: meta.prompt,
          requestedSize: meta.requestedSize,
          outputPath: null,
          outputSha256: null,
          error: error ?? 'No result returned',
        })
      }
    }
    const contactSheetPath = resolve(options.outputDir, 'batch-compare.jpg')
    await buildFidelityContactSheet({ items: contactItems, outputPath: contactSheetPath, cellWidth: 360, cellHeight: 480 })
    report.status = batch.failures.length === 0 ? 'completed' : batch.results.length > 0 ? 'partial' : 'failed'
    report.localStatus = batch.failures.length === 0 ? 'passed' : batch.results.length > 0 ? 'partial' : 'failed'
    report.successfulCloudCalls = batch.results.length
    report.providerCalls = provider.getCallCount()
    report.usage = batch.usage
    report.items = itemReports
    report.contactSheetPath = contactSheetPath
    report.failures = batch.failures.map((failure) => ({ index: failure.index, id: failure.request.assetSpec.id, error: failure.error }))
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
    report.providerCalls = provider.getCallCount()
  }
  await Promise.all([
    writeFile(resolve(options.outputDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8'),
    writeFile(resolve(options.outputDir, 'report.md'), renderMarkdown(report), 'utf8'),
  ])
  console.log(JSON.stringify({
    outputDir: options.outputDir,
    status: report.status,
    localStatus: report.localStatus,
    visualReview: report.visualReview,
    requestedCalls: report.requestedCalls,
    maxCloudCalls: report.maxCloudCalls,
    successfulCloudCalls: report.successfulCloudCalls,
    providerCalls: report.providerCalls,
    usage: report.usage,
    contactSheetPath: report.contactSheetPath,
    error: report.error,
  }, null, 2))
  return report.status === 'completed' ? 0 : 1
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  main().then((code) => {
    process.exitCode = code
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
