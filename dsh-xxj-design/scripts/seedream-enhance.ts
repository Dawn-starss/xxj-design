import { createHash } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { CloudProvider } from '../src/providers/cloudProvider.ts'
import {
  isSeedream4Model,
  renderSeedreamPrompt,
  requestSeedreamImageSize,
  SeedreamImagesTransport,
} from '../src/providers/seedreamTransport.ts'
import { buildFidelityContactSheet } from '../src/evaluation/contactSheet.ts'
import type { GenerationRequest, StructuredPrompt } from '../src/core/types.ts'

interface CliOptions {
  imagePath: string
  outputDir: string
  baseUrl: string
  model: string
  apiKeyEnv: string
  subject: string
  scene: string
  timeoutMs: number
  allowCloud: boolean
  allowUpload: boolean
}

function usage(): string {
  return [
    'Usage: npm run seedream -- --image <path> --out <dir> --allow-cloud --allow-upload [options]',
    '',
    'Options:',
    '  --base-url <url>       Seedream-compatible API base (default: SEEDREAM_BASE_URL or http://127.0.0.1:3425/v1)',
    '  --model <model>        Seedream 4.0 model (default: SEEDREAM_MODEL or volcengine/doubao-seedream-4-0-20260415)',
    '  --api-key-env <name>   Environment variable holding the API key (default: SEEDREAM_API_KEY)',
    '  --subject <text>       Product subject phrase (default: 商品)',
    '  --scene <text>         Scene brief (default: warm linen tabletop, soft window light)',
    '  --timeout-ms <ms>      Request timeout (default: 180000)',
    '  --allow-cloud          Explicitly authorize one cloud call',
    '  --allow-upload         Explicitly authorize uploading the source image',
    '  --help                 Show this help',
  ].join('\n')
}

function parseArgs(argv: string[]): CliOptions | undefined {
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
  const imagePath = values.get('image')
  const outputDir = values.get('out')
  if (!imagePath) throw new Error('--image is required')
  if (!outputDir) throw new Error('--out is required')
  const timeoutMs = Number(values.get('timeout-ms') ?? 180_000)
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('--timeout-ms must be a positive integer')
  return {
    imagePath: resolve(imagePath),
    outputDir: resolve(outputDir),
    baseUrl: values.get('base-url') ?? process.env.SEEDREAM_BASE_URL ?? 'http://127.0.0.1:3425/v1',
    model: values.get('model') ?? process.env.SEEDREAM_MODEL ?? 'volcengine/doubao-seedream-4-0-20260415',
    apiKeyEnv: values.get('api-key-env') ?? 'SEEDREAM_API_KEY',
    subject: values.get('subject') ?? '商品',
    scene: values.get('scene') ?? '明亮温暖的米色亚麻桌面，柔和自然窗光，真实接触阴影，简洁高级电商摄影',
    timeoutMs,
    allowCloud: flags.has('--allow-cloud'),
    allowUpload: flags.has('--allow-upload'),
  }
}

async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

function buildPrompt(scene: string): StructuredPrompt {
  return {
    positivePrompt: '',
    negativePrompt: '',
    subjectLocks: ['参考商品真实外形', '配色', '材质', '链条结构', '数量'],
    sceneBrief: scene,
    lightingBrief: '柔和自然窗光，光照方向与参考图一致，保留真实明暗与高光',
    compositionBrief: '商品主体完整，数量与轮廓不变，背景简洁，主体清晰',
    colorBrief: '温暖米色与奶油色调，色彩自然，不改变商品本身颜色',
    controlHints: [],
    textExclusion: ['文字', '水印', '标志'],
    uncertaintyFlags: [],
    workflowRoute: 'cloud-explore',
    confidence: 1,
    reasoningSummary: 'Seedream 4.0 single-image enhancement with explicit product preservation boundaries',
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function renderMarkdown(report: Record<string, unknown>): string {
  return [
    '# Seedream 4.0 受控单图云增强',
    '',
    '- 状态：' + String(report.status),
    '- 本地结构检查：' + String(report.localStatus),
    '- 人工视觉复核：needs-human',
    '- 模型：' + String(report.model),
    '- 请求尺寸：' + String(report.requestedSize),
    '- 请求次数：' + String(report.requestedCalls),
    '- 成功云调用：' + String(report.successfulCloudCalls),
    '- 源图 SHA-256：' + String(report.sourceSha256),
    '- 输出：' + String(report.outputPath ?? 'none'),
    '- 输出 SHA-256：' + String(report.outputSha256 ?? 'none'),
    '- 请求字段：' + (report.requestFields as string[] | undefined)?.join(', '),
    '',
    '## 结论',
    '',
    String(report.conclusion ?? ''),
    '',
  ].join('\n')
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2))
  if (!options) return 0
  if (!options.allowCloud) throw new Error('Cloud call requires explicit --allow-cloud')
  if (!options.allowUpload) throw new Error('Source upload requires explicit --allow-upload')
  if (!isSeedream4Model(options.model)) throw new Error('This controlled script supports Seedream 4.0 models only')
  const apiKey = process.env[options.apiKeyEnv]
  if (!apiKey) throw new Error('Missing API key in environment variable ' + options.apiKeyEnv)
  await access(options.imagePath)
  const sourceMetadata = await sharp(options.imagePath).metadata()
  if (!sourceMetadata.width || !sourceMetadata.height) throw new Error('Cannot determine source image dimensions')
  if (await fileExists(resolve(options.outputDir, 'report.json'))) throw new Error('Refusing to overwrite an existing report.json')

  const structuredPrompt = buildPrompt(options.subject + '，' + options.scene)
  const prompt = renderSeedreamPrompt(structuredPrompt)
  const requestedSize = requestSeedreamImageSize(sourceMetadata.width, sourceMetadata.height)
  const request: GenerationRequest = {
    idempotencyKey: 'seedream-enhance-' + await sha256File(options.imagePath) + '-' + createHash('sha256').update(prompt).digest('hex').slice(0, 16),
    assetSpec: {
      id: 'seedream-enhancement',
      kind: 'main',
      role: 'main-square',
      salesTask: 'cloud-enhancement',
      width: sourceMetadata.width,
      height: sourceMetadata.height,
      sourceImageId: 'source',
      requiredFacts: [],
      priority: 1,
    },
    sourceImages: [options.imagePath],
    prompt: structuredPrompt,
    providerId: 'seedream',
    budget: { allowCloud: true, maxCloudCalls: 1, maxTotalCalls: 1 },
    privacy: { allowUpload: true },
  }
  const transport = new SeedreamImagesTransport({
    baseUrl: options.baseUrl,
    apiKey,
    model: options.model,
    outputDirectory: options.outputDir,
    requestTimeoutMs: options.timeoutMs,
  })
  const provider = new CloudProvider({ id: 'seedream', model: options.model, transport, maxBatch: 1 })
  const report: Record<string, unknown> = {
    schemaVersion: 1,
    experiment: 'single-image-seedream-4-enhancement',
    status: 'failed',
    localStatus: 'failed',
    visualReview: 'needs-human',
    sourceImage: options.imagePath,
    sourceSha256: await sha256File(options.imagePath),
    model: options.model,
    requestedSize,
    requestedCalls: 1,
    successfulCloudCalls: 0,
    providerChannel: 'seedream-4.0-images-transport',
    prompt,
    requestFields: ['prompt', 'model', 'size', 'response_format', 'watermark', 'sequential_image_generation', 'image'],
    outputPath: null,
    outputSha256: null,
    usage: null,
    contactSheetPath: null,
    conclusion: 'No image was generated.',
  }
  await mkdir(options.outputDir, { recursive: true })
  try {
    const result = await provider.generate(request, {})
    const outputPath = result.outputPaths[0]
    if (!outputPath) throw new Error('Seedream transport returned no output path')
    const outputMetadata = await sharp(outputPath).metadata()
    const contactSheetPath = resolve(options.outputDir, 'seedream-compare.jpg')
    await buildFidelityContactSheet({
      items: [
        { label: 'SOURCE', path: options.imagePath },
        { label: 'SEEDREAM 4.0', path: outputPath },
      ],
      outputPath: contactSheetPath,
      cellWidth: 720,
      cellHeight: 720,
    })
    report.status = 'completed'
    report.localStatus = 'passed'
    report.successfulCloudCalls = 1
    report.providerCalls = provider.getCallCount()
    report.outputPath = outputPath
    report.outputSha256 = await sha256File(outputPath)
    report.outputDimensions = { width: outputMetadata.width, height: outputMetadata.height }
    report.usage = result.usage
    report.contactSheetPath = contactSheetPath
    report.warnings = result.warnings
    report.conclusion = 'One Seedream 4.0 request completed. Technical output is available; aesthetic quality and product fidelity still require human visual review.'
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error)
    report.providerCalls = provider.getCallCount()
    report.conclusion = 'The controlled request failed; no retry and no provider/model switch was attempted.'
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
    model: report.model,
    requestedSize: report.requestedSize,
    successfulCloudCalls: report.successfulCloudCalls,
    providerCalls: report.providerCalls,
    outputPath: report.outputPath,
    outputSha256: report.outputSha256,
    contactSheetPath: report.contactSheetPath,
    error: report.error,
  }, null, 2))
  return report.status === 'completed' ? 0 : 1
}

main().then((code) => {
  process.exitCode = code
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
