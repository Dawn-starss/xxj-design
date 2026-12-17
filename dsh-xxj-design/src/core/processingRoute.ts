import type { AssetSpec, ImageProcessingRoute } from './types.ts'

const QWEN_DIRECT_WORKFLOW = 'qwen-image-2.1-direct-v1'
const FIDELITY_WORKFLOW = 'product-fidelity-v1'
const SHARP_LAYOUT_WORKFLOW = 'sharp-layout-v1'
const SHARP_COMPOSITE_WORKFLOW = 'sharp-composite-v1'
const SCENE_WORKFLOWS = new Set(['product-scene-variants-v1', 'product-scene-variants-v2'])

type AssetProcessingRouteInput = Pick<AssetSpec, 'role' | 'workflowId' | 'processingRoute' | 'sceneVariant'>

type WorkflowIdentity = {
  id: string
  family?: string | undefined
  nodeClasses?: readonly string[] | undefined
  prompt?: Readonly<Record<string, { class_type?: string | undefined }>> | undefined
}

const DIRECT_CUTOUT_NODE_PATTERN = /(rmbg|rembg|remove[-_ ]?background|joinimagewithalpha|birefnet|cutout|alpha)/i

export interface ProcessingRouteExecutionEvidence {
  providerId: string
  attempts: readonly string[]
  fallbackUsed: boolean
  cloudCalls: number
  processingRoute?: ImageProcessingRoute | undefined
  workflowId?: string | undefined
}

export interface ProcessingRoutePlannedAsset {
  id: string
  role: string
  processingRoute?: ImageProcessingRoute | undefined
  workflowId?: string | undefined
}

/** True when a node class performs background removal / alpha cutout and must never run on direct-reference images. */
export function isDirectReferenceCutoutNodeClass(classType: string): boolean {
  return DIRECT_CUTOUT_NODE_PATTERN.test(classType)
}

export function assertDirectReferenceWorkflowNodeClasses(nodeClasses: readonly string[]): void {
  for (const classType of nodeClasses) {
    if (isDirectReferenceCutoutNodeClass(classType)) {
      throw new Error('direct-reference-image workflow must not contain RMBG, background-removal, or alpha cutout nodes: ' + classType)
    }
  }
}

/** True when a workflow id belongs to a Core local-only route and therefore cannot run on a cloud provider. */
export function isLocalProcessingWorkflowId(workflowId: string | undefined): boolean {
  return workflowId === QWEN_DIRECT_WORKFLOW
    || workflowId === FIDELITY_WORKFLOW
    || workflowId === SHARP_LAYOUT_WORKFLOW
    || workflowId === SHARP_COMPOSITE_WORKFLOW
    || workflowId === 'product-scene-variants-v1'
    || workflowId === 'product-scene-variants-v2'
}

function assertRequestedWorkflowMatchesRoute(route: ImageProcessingRoute, requestedWorkflowId: string | undefined): void {
  if (requestedWorkflowId === undefined) return
  const allowed = route === 'direct-reference-image'
    ? requestedWorkflowId === QWEN_DIRECT_WORKFLOW
    : route === 'source-preserving-img2img'
      ? requestedWorkflowId === FIDELITY_WORKFLOW
      : route === 'mask-composite'
        ? SCENE_WORKFLOWS.has(requestedWorkflowId)
        : requestedWorkflowId === SHARP_LAYOUT_WORKFLOW || requestedWorkflowId === SHARP_COMPOSITE_WORKFLOW
  if (!allowed) {
    throw new Error('Processing route request workflow does not match ' + route + ': ' + requestedWorkflowId)
  }
}

/**
 * Checks the route that a newly planned asset declared against its pinned workflow.
 * Assets without a route are legacy contracts and retain their existing behavior.
 */
export function assertAssetProcessingRoute(asset: AssetProcessingRouteInput, requestedWorkflowId?: string): void {
  if (asset.workflowId && requestedWorkflowId && asset.workflowId !== requestedWorkflowId) {
    throw new Error('Processing route workflow does not match the asset workflowId')
  }
  const route = asset.processingRoute
  if (!route) return
  if (route !== 'white-background-composite' && route !== 'source-preserving-layout' && !asset.workflowId) {
    throw new Error('Explicit image-processing routes must pin a workflowId in the asset plan')
  }
  assertRequestedWorkflowMatchesRoute(route, requestedWorkflowId)
  const workflowId = asset.workflowId

  switch (route) {
    case 'direct-reference-image':
      if (asset.role === 'white-background' || asset.sceneVariant || workflowId !== QWEN_DIRECT_WORKFLOW) {
        throw new Error('direct-reference-image requires the Qwen direct workflow and cannot use a scene variant')
      }
      return
    case 'source-preserving-img2img':
      if (asset.role === 'white-background' || asset.sceneVariant || workflowId !== FIDELITY_WORKFLOW) {
        throw new Error('source-preserving-img2img requires product-fidelity-v1 and cannot use a scene variant')
      }
      return
    case 'source-preserving-layout':
      if (asset.role === 'white-background' || asset.sceneVariant || workflowId) {
        throw new Error('source-preserving-layout is limited to non-white assets without a ComfyUI workflow or scene variant')
      }
      return
    case 'mask-composite':
      if (asset.role === 'white-background' || !asset.sceneVariant || !workflowId || !SCENE_WORKFLOWS.has(workflowId)) {
        throw new Error('mask-composite requires an explicit scene variant and a supported scene workflow')
      }
      return
    case 'white-background-composite':
      if (asset.role !== 'white-background' || asset.sceneVariant || workflowId) {
        throw new Error('white-background-composite is limited to white-background assets without a ComfyUI workflow')
      }
      return
    default: {
      const exhaustive: never = route
      throw new Error('Unsupported image-processing route: ' + exhaustive)
    }
  }
}

/** Checks the loaded workflow identity/family/nodes after the file itself was validated. */
export function assertProcessingRouteWorkflow(asset: AssetProcessingRouteInput, workflow: WorkflowIdentity): void {
  assertAssetProcessingRoute(asset, workflow.id)
  const nodeClasses = workflow.nodeClasses
    ?? (workflow.prompt
      ? Object.values(workflow.prompt).map((node) => node.class_type).filter((value): value is string => typeof value === 'string')
      : undefined)
  if (asset.processingRoute === 'direct-reference-image') {
    if (workflow.family !== 'qwen-image-2.1') {
      throw new Error('direct-reference-image requires a validated Qwen image workflow')
    }
    if (nodeClasses) assertDirectReferenceWorkflowNodeClasses(nodeClasses)
  }
  if (asset.processingRoute === 'source-preserving-layout' && workflow.id !== SHARP_LAYOUT_WORKFLOW) {
    throw new Error('source-preserving-layout requires the deterministic local layout renderer')
  }
  if (asset.processingRoute === 'source-preserving-img2img' && workflow.id !== FIDELITY_WORKFLOW) {
    throw new Error('source-preserving-img2img requires the validated product-fidelity-v1 workflow')
  }
  if (asset.processingRoute === 'mask-composite' && !SCENE_WORKFLOWS.has(workflow.id)) {
    throw new Error('mask-composite requires a validated scene/inpaint workflow')
  }
}

/**
 * Validates the route semantics of production execution evidence. Route fields absent from
 * legacy evidence are not checked here; planned-delivery binding is enforced separately.
 */
export function assertProcessingRouteExecutionSemantics(evidence: ProcessingRouteExecutionEvidence): void {
  const route = evidence.processingRoute
  if (!route) return
  switch (route) {
    case 'direct-reference-image':
      if (evidence.providerId !== 'comfyui'
        || evidence.workflowId !== QWEN_DIRECT_WORKFLOW
        || evidence.fallbackUsed
        || evidence.attempts.length !== 1
        || evidence.attempts[0] !== 'comfyui'
        || evidence.cloudCalls !== 0) {
        throw new Error('Direct-reference production evidence must bind one local Qwen workflow attempt')
      }
      return
    case 'source-preserving-img2img':
      if (evidence.providerId !== 'comfyui'
        || evidence.workflowId !== FIDELITY_WORKFLOW
        || evidence.fallbackUsed
        || evidence.attempts.length !== 1
        || evidence.attempts[0] !== 'comfyui'
        || evidence.cloudCalls !== 0) {
        throw new Error('Source-preserving production evidence must bind one local fidelity workflow attempt')
      }
      return
    case 'mask-composite':
      if (evidence.providerId !== 'comfyui'
        || !SCENE_WORKFLOWS.has(evidence.workflowId ?? '')
        || evidence.fallbackUsed
        || evidence.attempts.length !== 1
        || evidence.attempts[0] !== 'comfyui'
        || evidence.cloudCalls !== 0) {
        throw new Error('Mask-composite production evidence must bind one local scene workflow attempt')
      }
      return
    case 'white-background-composite':
      if (evidence.providerId !== 'sharp' || evidence.attempts.length !== 1 || evidence.fallbackUsed || evidence.cloudCalls !== 0) {
        throw new Error('White-background production evidence must bind one deterministic local composite')
      }
      return
    case 'source-preserving-layout':
      if (evidence.providerId !== 'sharp'
        || evidence.attempts.length !== 1
        || evidence.attempts[0] !== 'sharp'
        || evidence.fallbackUsed
        || evidence.cloudCalls !== 0) {
        throw new Error('Source-preserving layout production evidence must bind one deterministic local layout attempt')
      }
      return
    default: {
      const exhaustive: never = route
      throw new Error('Unsupported image-processing route: ' + exhaustive)
    }
  }
}

export function isLegacyPlannedProcessingRoute(asset: Pick<ProcessingRoutePlannedAsset, 'processingRoute' | 'workflowId'>): boolean {
  return asset.processingRoute === undefined && asset.workflowId === undefined
}

/**
 * Binds one execution route to its planned delivery asset. Missing route fields are accepted
 * only for legacy delivery items that predate explicit route selection.
 */
export function assertProcessingRouteEvidenceBinding(
  planned: ProcessingRoutePlannedAsset,
  evidence: Pick<ProcessingRouteExecutionEvidence, 'processingRoute' | 'workflowId'>,
): void {
  if (isLegacyPlannedProcessingRoute(planned)) return
  if (!planned.processingRoute) {
    throw new Error('Planned asset workflow must declare a processingRoute: ' + planned.id)
  }
  if (!evidence.processingRoute) {
    throw new Error('Production execution evidence must declare processingRoute for planned asset: ' + planned.id)
  }
  if (evidence.processingRoute !== planned.processingRoute) {
    throw new Error('Production execution processingRoute does not match the planned route for ' + planned.id + ': ' + evidence.processingRoute + ' vs ' + planned.processingRoute)
  }
  if (planned.processingRoute !== 'white-background-composite' && planned.processingRoute !== 'source-preserving-layout' && !planned.workflowId) {
    throw new Error('Planned processing route must pin a workflowId: ' + planned.id)
  }
  if ((evidence.workflowId ?? undefined) !== planned.workflowId) {
    if (planned.workflowId === undefined) {
      throw new Error('Production execution evidence must not declare a workflowId for planned route ' + planned.processingRoute + ': ' + planned.id)
    }
    if (evidence.workflowId === undefined) {
      throw new Error('Production execution evidence must declare workflowId for planned asset: ' + planned.id)
    }
    throw new Error('Production execution workflowId does not match the planned workflow for ' + planned.id + ': ' + evidence.workflowId + ' vs ' + planned.workflowId)
  }
}
