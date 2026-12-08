import {
  compositeProductLayer as runCompositeProductLayer,
  createSceneCanvas as runCreateSceneCanvas,
  gradeSceneBackground as runGradeSceneBackground,
} from '../image-runtime/index.ts'
import type { AssetSpec } from '../core/types.ts'

export interface SceneRealismOptions {
  enabled: boolean
  contactShadow: { opacity: number; blur: number; offsetX: number; offsetY: number }
  ambientOcclusion: { strength: number; radius: number }
  colorBleed: { strength: number; radius: number }
  productRelight: { strength: number; sceneTint: number; directional: number; gamma: number; lightWrap: number }
  /** Blend the deterministic clean scene back in to restore depth and material texture. */
  backgroundTextureBlend: number
  /** Radius for anti-aliased product-edge feathering; opaque interior pixels stay protected. */
  edgeFeather: number
  /** Grounding-only perspective: widens/flattens the shadow without warping the product. */
  scalePerspective: { strength: number; skew: number }
}

export const DEFAULT_SCENE_REALISM: SceneRealismOptions = {
  enabled: true,
  contactShadow: { opacity: 0.34, blur: 0.022, offsetX: 0.016, offsetY: 0.010 },
  ambientOcclusion: { strength: 0.55, radius: 5 },
  colorBleed: { strength: 0.18, radius: 5 },
  productRelight: { strength: 0.75, sceneTint: 0.9, directional: 0.2, gamma: 0.96, lightWrap: 0.16 },
  backgroundTextureBlend: 0.15,
  edgeFeather: 1,
  scalePerspective: { strength: 0.55, skew: 0.12 },
}

export interface SceneCanvasResult {
  imagePath: string
  maskPath: string
  productLayerPath: string
  width: number
  height: number
  productCoverage: number
  maskCoverage: number
  segmentationMethod: 'border-flood-fill' | 'provided-mask'
  realism?: SceneRealismOptions | undefined
}

type SceneId = 'neutral-studio' | 'warm-linen' | 'cool-stone' | 'soft-lifestyle'

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }

function finiteOption(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error('Scene realism ' + name + ' must be between ' + min + ' and ' + max)
  }
  return value
}

export function resolveSceneRealism(options: DeepPartial<SceneRealismOptions> = {}): SceneRealismOptions {
  if (options.enabled !== undefined && typeof options.enabled !== 'boolean') throw new Error('Scene realism enabled must be boolean')
  return {
    enabled: options.enabled ?? DEFAULT_SCENE_REALISM.enabled,
    contactShadow: {
      opacity: finiteOption(options.contactShadow?.opacity, DEFAULT_SCENE_REALISM.contactShadow.opacity, 0, 1, 'contactShadow.opacity'),
      blur: finiteOption(options.contactShadow?.blur, DEFAULT_SCENE_REALISM.contactShadow.blur, 0, 0.12, 'contactShadow.blur'),
      offsetX: finiteOption(options.contactShadow?.offsetX, DEFAULT_SCENE_REALISM.contactShadow.offsetX, -0.25, 0.25, 'contactShadow.offsetX'),
      offsetY: finiteOption(options.contactShadow?.offsetY, DEFAULT_SCENE_REALISM.contactShadow.offsetY, -0.1, 0.25, 'contactShadow.offsetY'),
    },
    ambientOcclusion: {
      strength: finiteOption(options.ambientOcclusion?.strength, DEFAULT_SCENE_REALISM.ambientOcclusion.strength, 0, 1, 'ambientOcclusion.strength'),
      radius: Math.round(finiteOption(options.ambientOcclusion?.radius, DEFAULT_SCENE_REALISM.ambientOcclusion.radius, 0, 32, 'ambientOcclusion.radius')),
    },
    colorBleed: {
      strength: finiteOption(options.colorBleed?.strength, DEFAULT_SCENE_REALISM.colorBleed.strength, 0, 1, 'colorBleed.strength'),
      radius: Math.round(finiteOption(options.colorBleed?.radius, DEFAULT_SCENE_REALISM.colorBleed.radius, 0, 32, 'colorBleed.radius')),
    },
    productRelight: {
      strength: finiteOption(options.productRelight?.strength, DEFAULT_SCENE_REALISM.productRelight.strength, 0, 1, 'productRelight.strength'),
      sceneTint: finiteOption(options.productRelight?.sceneTint, DEFAULT_SCENE_REALISM.productRelight.sceneTint, 0, 2, 'productRelight.sceneTint'),
      directional: finiteOption(options.productRelight?.directional, DEFAULT_SCENE_REALISM.productRelight.directional, 0, 0.5, 'productRelight.directional'),
      gamma: finiteOption(options.productRelight?.gamma, DEFAULT_SCENE_REALISM.productRelight.gamma, 0.5, 1.5, 'productRelight.gamma'),
      lightWrap: finiteOption(options.productRelight?.lightWrap, DEFAULT_SCENE_REALISM.productRelight.lightWrap, 0, 0.5, 'productRelight.lightWrap'),
    },
    backgroundTextureBlend: finiteOption(options.backgroundTextureBlend, DEFAULT_SCENE_REALISM.backgroundTextureBlend, 0, 1, 'backgroundTextureBlend'),
    edgeFeather: Math.round(finiteOption(options.edgeFeather, DEFAULT_SCENE_REALISM.edgeFeather, 0, 4, 'edgeFeather')),
    scalePerspective: {
      strength: finiteOption(options.scalePerspective?.strength, DEFAULT_SCENE_REALISM.scalePerspective.strength, 0, 1, 'scalePerspective.strength'),
      skew: finiteOption(options.scalePerspective?.skew, DEFAULT_SCENE_REALISM.scalePerspective.skew, -0.5, 0.5, 'scalePerspective.skew'),
    },
  }
}

export async function gradeSceneBackground(input: { scenePath: string; sceneId: SceneId }): Promise<string> {
  return runGradeSceneBackground(input)
}

export async function createSceneCanvas(input: {
  sourcePath: string
  maskPath?: string | undefined
  outputDir: string
  assetSpec: AssetSpec
  width: number
  height: number
  realism?: DeepPartial<SceneRealismOptions> | undefined
}): Promise<SceneCanvasResult> {
  return runCreateSceneCanvas(input)
}

export async function compositeProductLayer(input: {
  scenePath: string
  cleanScenePath?: string | undefined
  productLayerPath: string
  outputPath: string
  realism?: DeepPartial<SceneRealismOptions> | undefined
}): Promise<void> {
  await runCompositeProductLayer(input)
}
