import { sha256 } from '../core/hash.ts'
import { assertAssetProcessingRoute } from '../core/processingRoute.ts'
import { assetSpecSchema } from '../core/schemas.ts'
import type { AssetSpec, CategoryProfile, ImageProcessingRoute, ProductFacts, SceneVariant } from '../core/types.ts'
import { getSceneVariantForRole } from './scenePlan.ts'

export interface PlanAssetsOptions {
  mainCount?: number
  detailCount?: number
  includeWhiteBackground?: boolean
  headline?: string
  subline?: string
  preferredStyleDirectionId?: string
  sceneVariants?: boolean
  /** Omitted/`null` leaves non-white assets unpinned for legacy/stateless callers; orchestrator passes the explicit route. */
  processingRoute?: Exclude<ImageProcessingRoute, 'white-background-composite'> | null
}

function createAssetId(productId: string, role: string, sceneVariant?: SceneVariant): string {
  const identity = productId + ':' + role + (sceneVariant ? ':' + sceneVariant.key : '')
  return 'asset_' + sha256(identity).slice(0, 20)
}

function copyOptions(options: PlanAssetsOptions): Pick<AssetSpec, 'headline' | 'subline'> {
  return {
    ...(options.headline ? { headline: options.headline } : {}),
    ...(options.subline ? { subline: options.subline } : {}),
  }
}

export function planAssets(facts: ProductFacts, profile: CategoryProfile, options: PlanAssetsOptions = {}): AssetSpec[] {
  const sourceImage = facts.sourceImages[0]
  if (!sourceImage) throw new Error('ProductFacts must contain at least one source image')
  const mainCount = options.mainCount ?? 2
  const detailCount = options.detailCount ?? 1
  const includeWhiteBackground = options.includeWhiteBackground ?? true
  if (mainCount < 1) throw new Error('mainCount must be at least 1')
  if (detailCount < 0) throw new Error('detailCount cannot be negative')

  const requiredFacts = facts.facts
    .filter((item) => item.source === 'image' && item.confidence === 'high')
    .map((item) => item.key)
  const stableFacts = requiredFacts.length > 0 ? requiredFacts : ['image.width', 'image.height']
  const copy = copyOptions(options)
  const assets: AssetSpec[] = []
  let priority = 0

  const add = (role: string, kind: AssetSpec['kind'], width: number, height: number, salesTask: string): void => {
    const requestedRoute = options.processingRoute ?? undefined
    const wantsMaskRoute = options.sceneVariants || requestedRoute === 'mask-composite'
    const sceneVariant = wantsMaskRoute && role !== 'white-background'
      ? getSceneVariantForRole(role) ?? getSceneVariantForRole(kind === 'detail' ? 'detail-facts' : 'main-square')
      : undefined
    const processingRoute: ImageProcessingRoute | undefined = role === 'white-background'
      ? 'white-background-composite'
      : wantsMaskRoute ? 'mask-composite'
        : requestedRoute
    if (wantsMaskRoute && requestedRoute && requestedRoute !== 'mask-composite') {
      throw new Error('sceneVariants requires the explicit mask-composite processing route')
    }
    const workflowId = processingRoute === 'direct-reference-image'
      ? 'qwen-image-2.1-direct-v1'
      : processingRoute === 'source-preserving-img2img'
        ? 'product-fidelity-v1'
        : processingRoute === 'mask-composite' ? 'product-scene-variants-v2' : undefined
    const asset = assetSpecSchema.parse({
      id: createAssetId(facts.productId, role, sceneVariant),
      kind,
      role,
      salesTask,
      width,
      height,
      sourceImageId: sourceImage.id,
      requiredFacts: stableFacts,
      styleDirectionId: options.preferredStyleDirectionId ?? 'sharp-clean-editorial',
      priority,
      ...(processingRoute ? { processingRoute } : {}),
      ...(workflowId ? { workflowId } : {}),
      ...(role === 'white-background' ? {} : copy),
      ...(sceneVariant ? { sceneVariant } : {}),
    })
    assertAssetProcessingRoute(asset)
    assets.push(asset)
    priority += 1
  }

  add('main-square', 'main', 1440, 1440, '首屏识别商品主体与核心视觉')
  if (mainCount >= 2) add('main-portrait', 'main', 1440, 1920, '适配 3:4 主图并提供纵向信息层级')
  if (mainCount >= 3) add('selling-point', 'main', 1440, 1440, '展示一个已确认卖点，不编造功能')
  if (includeWhiteBackground) add('white-background', 'main', 800, 800, '输出纯白画布候选图，供平台白底图人工复核')
  if (detailCount >= 1) add('detail-story', 'detail', 1440, 1920, '用原图与已确认事实组织详情首屏')
  if (detailCount >= 2) add('detail-facts', 'detail', 1440, 1920, '展示事实清单与不确定项，避免虚假宣传')

  return assets
}
