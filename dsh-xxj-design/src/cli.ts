import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { runSharpPipeline } from './agent/orchestrator.ts'
import type { SharpPipelineInput } from './agent/orchestrator.ts'
import { publishInputFileSchema } from './core/schemas.ts'
import { analyzeProductImage, toProductFacts } from './product/imageAnalysis.ts'
import { getCategoryProfile } from './category/profile.ts'
import { buildSalesStrategy } from './strategy/salesStrategy.ts'
import { buildDirectionCandidates } from './strategy/directionCandidates.ts'
import { CloudProvider } from './providers/cloudProvider.ts'
import { SeedreamImagesTransport } from './providers/seedreamTransport.ts'
import { disposeImageRuntime } from './image-runtime/index.ts'

const { values } = parseArgs({
  options: {
    help: { type: 'boolean', short: 'h' },
    image: { type: 'string' },
    category: { type: 'string' },
    out: { type: 'string' },
    product: { type: 'string' },
    headline: { type: 'string' },
    subline: { type: 'string' },
    'main-count': { type: 'string' },
    'detail-count': { type: 'string' },
    'publish-input': { type: 'string' },
    'data-dir': { type: 'string' },
    database: { type: 'string' },
    'no-learning': { type: 'boolean' },
    'direction-choice': { type: 'string' },
    'title-candidate': { type: 'string' },
    'selling-point-candidate': { type: 'string' },
    'require-direction-choice': { type: 'boolean' },
    'style-feedback': { type: 'string' },
    provider: { type: 'string' },
    'allow-cloud': { type: 'boolean' },
    'allow-upload': { type: 'boolean' },
    'max-cloud-calls': { type: 'string' },
    'seedream-base-url': { type: 'string' },
    'seedream-model': { type: 'string' },
    'seedream-api-key-env': { type: 'string' },
    'seedream-timeout-ms': { type: 'string' },
    mode: { type: 'string' },
    'refine-asset': { type: 'string' },
    'comfyui-url': { type: 'string' },
    'comfyui-workflow': { type: 'string' },
    'scene-workflow': { type: 'string' },
    'scene-variants': { type: 'boolean' },
    'provider-timeout-ms': { type: 'string' },
    'provider-poll-interval-ms': { type: 'string' },
    'provider-poll-timeout-ms': { type: 'string' },
    'no-fallback': { type: 'boolean' },
    'batch-concurrency': { type: 'string' },
    'batch-stop-on-error': { type: 'boolean' },
    analyze: { type: 'boolean' },
  },
})

if (values.help) {
  console.log('Usage: npm run cli -- --image <path> [--category <id>] --out <dir> [--provider sharp|comfyui|auto|seedream] [--mode explore|production|refine] [--refine-asset <id>] [--allow-cloud --allow-upload --max-cloud-calls N] [--seedream-base-url <url>] [--seedream-model <model>] [--seedream-api-key-env <name>] [--seedream-timeout-ms <ms>] [--direction-choice <json>]')
  process.exit(0)
}

function parseDirectionChoice(value: string | undefined): SharpPipelineInput['directionChoice'] {
  if (!value) return undefined
  const parsed: unknown = JSON.parse(value)
  if (typeof parsed !== 'object' || parsed === null) throw new Error('--direction-choice must be a JSON object')
  const record = parsed as Record<string, unknown>
  if (typeof record.candidateId !== 'string' || typeof record.selected !== 'boolean') {
    throw new Error('--direction-choice requires candidateId:string and selected:boolean')
  }
  if (record.feedback !== undefined && typeof record.feedback !== 'string') {
    throw new Error('--direction-choice feedback must be a string')
  }
  return {
    candidateId: record.candidateId,
    selected: record.selected,
    ...(typeof record.feedback === 'string' ? { feedback: record.feedback } : {}),
  }
}

function parseStyleFeedback(value: string | undefined): SharpPipelineInput['styleFeedback'] {
  if (!value) return undefined
  const parsed: unknown = JSON.parse(value)
  if (typeof parsed !== 'object' || parsed === null) throw new Error('--style-feedback must be a JSON object')
  const record = parsed as Record<string, unknown>
  if (typeof record.assetId !== 'string' || typeof record.styleId !== 'string') {
    throw new Error('--style-feedback requires assetId:string and styleId:string')
  }
  if (record.outcome !== 'accepted' && record.outcome !== 'rejected' && record.outcome !== 'needs-work') {
    throw new Error('--style-feedback outcome must be accepted, rejected, or needs-work')
  }
  if (record.score !== undefined && (typeof record.score !== 'number' || !Number.isFinite(record.score))) {
    throw new Error('--style-feedback score must be a finite number')
  }
  if (record.note !== undefined && typeof record.note !== 'string') {
    throw new Error('--style-feedback note must be a string')
  }
  return {
    assetId: record.assetId,
    styleId: record.styleId,
    outcome: record.outcome,
    ...(typeof record.score === 'number' ? { score: record.score } : {}),
    ...(typeof record.note === 'string' ? { note: record.note } : {}),
  }
}

function parsePipelineMode(value: string | undefined): NonNullable<SharpPipelineInput['mode']> {
  if (value === undefined) return 'production'
  if (value === 'explore' || value === 'production' || value === 'refine') return value
  throw new Error('--mode must be explore, production, or refine')
}

function parseProviderMode(value: string | undefined): SharpPipelineInput['providerMode'] {
  if (value === undefined) return 'sharp'
  if (value === 'sharp' || value === 'comfyui' || value === 'auto' || value === 'seedream') return value
  throw new Error('--provider must be sharp, comfyui, auto, or seedream')
}

function parsePositiveInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(name + ' must be a positive integer')
  return parsed
}

const image = typeof values.image === 'string' ? values.image : undefined
if (!image) {
  console.error('Usage: npm run cli -- --image <path> [--category <id>] --out <dir> [--provider sharp|comfyui|auto|seedream] [--mode explore|production|refine] [--refine-asset <id>] [--comfyui-url <url>] [--comfyui-workflow <path>] [--scene-variants] [--scene-workflow <path>] [--allow-cloud --allow-upload --max-cloud-calls N] [--seedream-base-url <url>] [--seedream-model <model>] [--seedream-api-key-env <name>] [--seedream-timeout-ms <ms>] [--publish-input <publish.json>] [--headline <text>] [--subline <text>] [--direction-choice <json>] [--title-candidate <id>] [--selling-point-candidate <id>] [--require-direction-choice] [--batch-concurrency N] [--batch-stop-on-error]')
  console.error('       npm run cli -- --image <path> --analyze')
  process.exitCode = 1
} else if (values.analyze) {
  try {
    const analysis = await analyzeProductImage({ imagePath: image, ...(typeof values.product === 'string' ? { productId: values.product } : {}) })
    const facts = toProductFacts(analysis, typeof values.product === 'string' ? values.product : undefined)
    const profile = getCategoryProfile(typeof values.category === 'string' ? values.category : undefined)
    console.log(JSON.stringify({
      analysis,
      salesStrategy: buildSalesStrategy(facts, profile),
      directionCandidates: buildDirectionCandidates(facts, profile),
    }, null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  } finally {
    await disposeImageRuntime()
  }
} else {
  const out = typeof values.out === 'string' ? values.out : undefined
  if (!out) {
    console.error('Missing --out <dir>')
    process.exitCode = 1
  } else {
    try {
      const mainCount = typeof values['main-count'] === 'string' ? Number(values['main-count']) : undefined
      const detailCount = typeof values['detail-count'] === 'string' ? Number(values['detail-count']) : undefined
      const publishInputPath = typeof values['publish-input'] === 'string' ? values['publish-input'] : undefined
      const publishInput = publishInputPath
        ? publishInputFileSchema.parse(JSON.parse(await readFile(publishInputPath, 'utf8')))
        : undefined
      const mode = parsePipelineMode(typeof values.mode === 'string' ? values.mode : undefined)
      const refineAssetId = typeof values['refine-asset'] === 'string' ? values['refine-asset'] : undefined
      const providerMode = values['scene-variants'] && typeof values.provider !== 'string'
        ? 'auto'
        : parseProviderMode(typeof values.provider === 'string' ? values.provider : undefined)
      const providerRequestTimeoutMs = parsePositiveInteger(typeof values['provider-timeout-ms'] === 'string' ? values['provider-timeout-ms'] : undefined, '--provider-timeout-ms')
      const providerPollIntervalMs = parsePositiveInteger(typeof values['provider-poll-interval-ms'] === 'string' ? values['provider-poll-interval-ms'] : undefined, '--provider-poll-interval-ms')
      const providerPollTimeoutMs = parsePositiveInteger(typeof values['provider-poll-timeout-ms'] === 'string' ? values['provider-poll-timeout-ms'] : undefined, '--provider-poll-timeout-ms')
      const batchConcurrency = parsePositiveInteger(typeof values['batch-concurrency'] === 'string' ? values['batch-concurrency'] : undefined, '--batch-concurrency')
      const allowCloud = values['allow-cloud'] === true
      const allowUpload = values['allow-upload'] === true
      const maxCloudCalls = parsePositiveInteger(typeof values['max-cloud-calls'] === 'string' ? values['max-cloud-calls'] : undefined, '--max-cloud-calls')
      const seedreamBaseUrl = typeof values['seedream-base-url'] === 'string' ? values['seedream-base-url'] : process.env.SEEDREAM_BASE_URL ?? 'http://127.0.0.1:3425/v1'
      const seedreamModel = typeof values['seedream-model'] === 'string' ? values['seedream-model'] : process.env.SEEDREAM_MODEL ?? 'volcengine/doubao-seedream-4-0-20260415'
      const seedreamApiKeyEnv = typeof values['seedream-api-key-env'] === 'string' ? values['seedream-api-key-env'] : 'SEEDREAM_API_KEY'
      const seedreamTimeoutMs = parsePositiveInteger(typeof values['seedream-timeout-ms'] === 'string' ? values['seedream-timeout-ms'] : undefined, '--seedream-timeout-ms')
      const seedreamOptionsProvided = allowCloud || allowUpload || maxCloudCalls !== undefined ||
        typeof values['seedream-base-url'] === 'string' || typeof values['seedream-model'] === 'string' ||
        typeof values['seedream-api-key-env'] === 'string' || seedreamTimeoutMs !== undefined
      if (providerMode !== 'seedream' && seedreamOptionsProvided) {
        throw new Error('Seedream cloud options require --provider seedream')
      }
      let seedreamProvider: SharpPipelineInput['provider']
      if (providerMode === 'seedream' && mode !== 'explore') {
        if (!allowCloud || !allowUpload) {
          throw new Error('Seedream generation requires both --allow-cloud and --allow-upload')
        }
        if (maxCloudCalls === undefined) throw new Error('Seedream generation requires an explicit --max-cloud-calls budget')
        const apiKey = process.env[seedreamApiKeyEnv]
        if (!apiKey) throw new Error('Seedream API key is missing from environment variable ' + seedreamApiKeyEnv)
        const transport = new SeedreamImagesTransport({
          baseUrl: seedreamBaseUrl,
          model: seedreamModel,
          apiKey,
          outputDirectory: out,
          ...(seedreamTimeoutMs !== undefined ? { requestTimeoutMs: seedreamTimeoutMs } : {}),
        })
        seedreamProvider = new CloudProvider({ id: 'seedream', model: seedreamModel, transport, maxBatch: 1 })
      }
      const directionChoice = parseDirectionChoice(typeof values['direction-choice'] === 'string' ? values['direction-choice'] : undefined)
      const styleFeedback = parseStyleFeedback(typeof values['style-feedback'] === 'string' ? values['style-feedback'] : undefined)
      const result = await runSharpPipeline({
        imagePath: image,
        outputDir: out,
        ...(typeof values.category === 'string' ? { categoryId: values.category } : {}),
        ...(typeof values.product === 'string' ? { productId: values.product } : {}),
        ...(typeof values.headline === 'string' ? { headline: values.headline } : {}),
        ...(typeof values.subline === 'string' ? { subline: values.subline } : {}),
        ...(mainCount !== undefined ? { mainCount } : {}),
        ...(detailCount !== undefined ? { detailCount } : {}),
        providerMode,
        mode,
        ...(refineAssetId ? { refineAssetId } : {}),
        ...(typeof values['comfyui-url'] === 'string' ? { comfyuiUrl: values['comfyui-url'] } : {}),
        ...(typeof values['comfyui-workflow'] === 'string' ? { comfyuiWorkflowPath: values['comfyui-workflow'] } : {}),
        ...(typeof values['scene-workflow'] === 'string' ? { sceneWorkflowPath: values['scene-workflow'] } : {}),
        ...(values['scene-variants'] ? { sceneVariants: true } : {}),
        ...(providerRequestTimeoutMs !== undefined ? { providerRequestTimeoutMs } : {}),
        ...(providerPollIntervalMs !== undefined ? { providerPollIntervalMs } : {}),
        ...(providerPollTimeoutMs !== undefined ? { providerPollTimeoutMs } : {}),
        ...(values['no-fallback'] || values['scene-variants'] || providerMode === 'seedream' ? { fallbackToSharp: false } : {}),
        ...(seedreamProvider && maxCloudCalls !== undefined ? { provider: seedreamProvider, allowCloud: true, allowUpload: true, maxCloudCalls } : {}),
        ...(publishInput ? { publishInput } : {}),
        ...(typeof values['data-dir'] === 'string' ? { dataDir: values['data-dir'] } : {}),
        ...(typeof values.database === 'string' ? { databasePath: values.database } : {}),
        ...(values['no-learning'] ? { learningEnabled: false } : {}),
        ...(directionChoice ? { directionChoice } : {}),
        ...(typeof values['title-candidate'] === 'string' ? { titleCandidateId: values['title-candidate'] } : {}),
        ...(typeof values['selling-point-candidate'] === 'string' ? { sellingPointCandidateId: values['selling-point-candidate'] } : {}),
        ...(values['require-direction-choice'] ? { requireDirectionChoice: true } : {}),
        ...(styleFeedback ? { styleFeedback } : {}),
        ...(batchConcurrency !== undefined || values['batch-stop-on-error'] ? {
          batchGeneration: {
            ...(batchConcurrency !== undefined ? { concurrency: batchConcurrency } : {}),
            ...(values['batch-stop-on-error'] ? { stopOnError: true } : {}),
          },
        } : {}),
      })
      const failed = result.reviews.filter((review) => review.status === 'failed').length
      console.log(JSON.stringify({
        outputDir: result.outputDir,
        mode: result.mode,
        state: result.state,
        awaitingUserSelection: result.awaitingUserSelection,
        nextActions: result.nextActions,
        ...(result.refineAssetId ? { refineAssetId: result.refineAssetId } : {}),
        ...(result.mode === 'explore' ? {
          salesStrategy: result.salesStrategy,
          directionCandidates: result.directionCandidates,
        } : {}),
        category: result.categoryProfile.categoryId,
        assetCount: result.assets.length,
        reviewPassed: result.reviews.filter((review) => review.status === 'passed').length,
        reviewFailed: failed,
        providerMode: result.providerMode,
        cloudAuthorization: { allowCloud, allowUpload, maxCloudCalls: maxCloudCalls ?? null },
        sceneVariants: values['scene-variants'] ?? false,
        attempts: result.usage.attempts,
        successes: result.usage.successes,
        cloudCalls: result.usage.cloudCalls,
        providerCalls: result.usage.providerCalls,
        stylePlanningContext: result.stylePlanningContext,
        directionSelectionStatus: result.directionSelectionStatus,
        directionCandidateCount: result.directionCandidates.candidates.length,
        titleCandidateCount: result.salesStrategy.titleCandidates.length,
        sellingPointCandidateCount: result.salesStrategy.sellingPointCandidates.length,
        selectedDirectionId: result.selectedDirection?.directionId,
        selectedTitle: result.selectedTitle?.text,
        selectedSellingPoint: result.selectedSellingPoint?.body,
        learning: result.learning,
        publishPreflight: {
          status: result.publishPreflight.status,
          canAutoPublish: result.publishPreflight.canAutoPublish,
          importantAttributes: result.publishPreflight.importantAttributeChecks.length,
          skuClassifications: result.publishPreflight.skuClassificationChecks.length,
          requiredFields: result.publishPreflight.requiredFieldChecks.length,
          assets: result.publishPreflight.assetChecks.length,
          logistics: result.publishPreflight.logisticsChecks.length,
        },
      }, null, 2))
      if (failed > 0 || result.publishPreflight.status === 'failed') process.exitCode = 1
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    } finally {
      await disposeImageRuntime()
    }
  }
}
