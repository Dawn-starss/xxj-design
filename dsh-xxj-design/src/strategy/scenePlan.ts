import type { SceneVariant } from '../core/types.ts'

export const SCENE_VARIANTS_BY_ROLE: Record<string, SceneVariant> = {
  'main-square': {
    key: 'studio-hero',
    sceneId: 'neutral-studio',
    sceneDirection: 'Bright high-key studio tabletop, light-gray-to-white cyclorama, visible platform horizon, clean and airy',
    lightingDirection: 'High-key soft key light, gentle fill from right, faint shadow, no dark corners',
    compositionId: 'center',
    compositionDirection: 'Product centered, balanced composition, generous title-safe space above',
    productScale: 0.62,
    denoise: 0.55,
  },
  'main-portrait': {
    key: 'warm-linen',
    sceneId: 'warm-linen',
    sceneDirection: 'Bright warm beige linen tabletop, light fabric folds, sunny, warm and airy',
    lightingDirection: 'Bright warm soft light from upper side, natural tonal transition, gentle shadows, no murky areas',
    compositionId: 'lower-third',
    compositionDirection: 'Product in the lower third, generous title-safe space above',
    productScale: 0.52,
    denoise: 0.70,
  },
  'selling-point': {
    key: 'cool-stone',
    sceneId: 'cool-stone',
    sceneDirection: 'Bright cool gray stone tabletop, light fine veining, cool and airy',
    lightingDirection: 'Bright directional soft light from upper left, clear background layers, consistent shadow direction, no dark corners',
    compositionId: 'rule-of-thirds',
    compositionDirection: 'Product at the left rule-of-thirds intersection, clean informational negative space on the right',
    productScale: 0.55,
    denoise: 0.65,
  },
  'detail-story': {
    key: 'material-story',
    sceneId: 'soft-lifestyle',
    sceneDirection: 'Bright airy minimal room corner, white sheer curtain and bare light wood tabletop, warm beige and cream tones, warm natural window light, empty background, no decorations',
    lightingDirection: 'Bright warm natural window light, soft diffused illumination, high-key low-contrast warm background, no dark shadows',
    compositionId: 'lower-right',
    compositionDirection: 'Product in the lower-right area, clean title-safe negative space at upper left, no props',
    productScale: 0.68,
    denoise: 0.65,
  },
  'detail-facts': {
    key: 'neutral-studio',
    sceneId: 'neutral-studio',
    sceneDirection: 'Bright high-key studio tabletop, light gray-white gradient, visible platform horizon, no extra props',
    lightingDirection: 'Even high-key soft illumination, faint shadows, bright neutral background color',
    compositionId: 'center',
    compositionDirection: 'Product centered with safe margins for the fact list',
    productScale: 0.58,
    denoise: 0.45,
  },
}

export function getSceneVariantForRole(role: string): SceneVariant | undefined {
  return SCENE_VARIANTS_BY_ROLE[role]
}
