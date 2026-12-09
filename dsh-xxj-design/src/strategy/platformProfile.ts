/**
 * Platform specifications for the delivery pipeline.
 *
 * A platform profile is the single source of truth for dimension, ratio, count,
 * safe-area, typography and export rules. Planners and reviewers must both read it
 * so a plan can never promise what the review stage rejects.
 */

export type PlatformId = 'taobao' | 'tmall' | '1688' | 'amazon' | 'tiktok' | 'shopify'
export type RegionId = 'CN' | 'US' | 'EU' | 'JP'
export type LanguageId = 'zh-CN' | 'en-US' | 'ja-JP'
export type RatioId = '1:1' | '4:5' | '3:4' | '16:9'
export type ResolutionTier = 'standard' | 'high' | 'ultra'

export interface PlatformProfile {
  readonly platform: PlatformId
  readonly region: RegionId
  readonly language: LanguageId
  /** Allowed main-image ratios in platform preference order. */
  readonly mainRatios: readonly RatioId[]
  /** Required white-background square size in px, or undefined when the platform has no such slot. */
  readonly whiteBackgroundSize?: number | undefined
  /** Minimum main-image short edge in px. */
  readonly mainMinEdge: number
  /** Minimum detail-page width in px. */
  readonly detailMinWidth: number
  /** Maximum composed long-page height in px. */
  readonly longPageMaxHeight: number
  /** Upper bound for main images; 0 means "not constrained by this profile". */
  readonly mainImageMax: number
  /** Upper bound for detail images; 0 means unconstrained. */
  readonly detailImageMax: number
  /** Text safe margin as a fraction of the short edge. */
  readonly textSafeMargin: number
  /** Minimum rendered title font size in px at the target width. */
  readonly minTitleFontSize: number
  /** Minimum rendered body font size in px at the target width. */
  readonly minBodyFontSize: number
  /** Export formats the platform accepts, most preferred first. */
  readonly exportFormats: readonly ('jpg' | 'png' | 'webp')[]
  /** Maximum exported file size in bytes; 0 means unconstrained. */
  readonly maxFileBytes: number
  /** Pixel dimensions per resolution tier, keyed by ratio. */
  readonly resolutions: Readonly<Record<ResolutionTier, Readonly<Record<RatioId, { width: number; height: number }>>>>
}

const square = (edge: number): Readonly<Record<RatioId, { width: number; height: number }>> => ({
  '1:1': { width: edge, height: edge },
  '4:5': { width: edge, height: Math.round(edge * 1.25) },
  '3:4': { width: edge, height: Math.round(edge * 4 / 3) },
  '16:9': { width: edge, height: Math.round(edge * 9 / 16) },
})

const BASE_RESOLUTIONS = {
  standard: square(800),
  high: square(1440),
  ultra: square(2000),
} as const

const TAOBAO_LIKE: Omit<PlatformProfile, 'platform' | 'region' | 'language'> = {
  mainRatios: ['1:1', '3:4'],
  whiteBackgroundSize: 800,
  mainMinEdge: 800,
  detailMinWidth: 750,
  longPageMaxHeight: 20_000,
  mainImageMax: 5,
  detailImageMax: 25,
  textSafeMargin: 0.05,
  minTitleFontSize: 24,
  minBodyFontSize: 14,
  exportFormats: ['jpg', 'png'],
  maxFileBytes: 3 * 1024 * 1024,
  resolutions: BASE_RESOLUTIONS,
}

const AMAZON_LIKE: Omit<PlatformProfile, 'platform' | 'region' | 'language'> = {
  mainRatios: ['1:1'],
  whiteBackgroundSize: 2000,
  mainMinEdge: 1600,
  detailMinWidth: 970,
  longPageMaxHeight: 30_000,
  mainImageMax: 7,
  detailImageMax: 20,
  textSafeMargin: 0.06,
  minTitleFontSize: 28,
  minBodyFontSize: 16,
  exportFormats: ['jpg'],
  maxFileBytes: 10 * 1024 * 1024,
  resolutions: { standard: square(1000), high: square(1600), ultra: square(2000) },
}

const SOCIAL_LIKE: Omit<PlatformProfile, 'platform' | 'region' | 'language'> = {
  mainRatios: ['1:1', '4:5', '16:9'],
  whiteBackgroundSize: undefined,
  mainMinEdge: 1080,
  detailMinWidth: 1080,
  longPageMaxHeight: 12_000,
  mainImageMax: 10,
  detailImageMax: 10,
  textSafeMargin: 0.07,
  minTitleFontSize: 32,
  minBodyFontSize: 18,
  exportFormats: ['jpg', 'png', 'webp'],
  maxFileBytes: 8 * 1024 * 1024,
  resolutions: { standard: square(1080), high: square(1440), ultra: square(2160) },
}

const PLATFORM_BASE: Readonly<Record<PlatformId, Omit<PlatformProfile, 'platform' | 'region' | 'language'>>> = {
  taobao: TAOBAO_LIKE,
  tmall: TAOBAO_LIKE,
  '1688': TAOBAO_LIKE,
  amazon: AMAZON_LIKE,
  tiktok: SOCIAL_LIKE,
  shopify: SOCIAL_LIKE,
}

/** Regions each platform accepts. Anything else is a configuration error, not a silent default. */
const PLATFORM_REGIONS: Readonly<Record<PlatformId, readonly RegionId[]>> = {
  taobao: ['CN'],
  tmall: ['CN'],
  '1688': ['CN'],
  amazon: ['US', 'EU', 'JP'],
  tiktok: ['US', 'EU', 'JP'],
  shopify: ['CN', 'US', 'EU', 'JP'],
}

/** Default language per platform+region pair. Callers may override only with a supported language. */
const DEFAULT_LANGUAGE: Readonly<Record<RegionId, LanguageId>> = {
  CN: 'zh-CN',
  US: 'en-US',
  EU: 'en-US',
  JP: 'ja-JP',
}

const SUPPORTED_LANGUAGES: readonly LanguageId[] = ['zh-CN', 'en-US', 'ja-JP']

export interface PlatformProfileQuery {
  readonly platform: PlatformId | string
  readonly region?: RegionId | string | undefined
  readonly language?: LanguageId | string | undefined
}

function assertEnum<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error('Unsupported ' + label + ': ' + String(value))
  }
  return value as T
}

const PLATFORM_IDS = Object.keys(PLATFORM_BASE) as PlatformId[]

/**
 * Resolves a platform profile. Unknown platform, unsupported region, or unsupported
 * language fail closed instead of falling back to a generic profile.
 */
export function resolvePlatformProfile(query: PlatformProfileQuery): PlatformProfile {
  const platform = assertEnum(query.platform, PLATFORM_IDS, 'platform')
  const regions = PLATFORM_REGIONS[platform]
  const region = query.region === undefined
    ? regions[0]!
    : assertEnum(query.region, regions, 'region for platform ' + platform)
  const language = query.language === undefined
    ? DEFAULT_LANGUAGE[region]
    : assertEnum(query.language, SUPPORTED_LANGUAGES, 'language')
  return Object.freeze({
    platform,
    region,
    language,
    ...PLATFORM_BASE[platform],
  })
}

/** Returns the target pixel size for a ratio at a resolution tier. */
export function platformSize(
  profile: PlatformProfile,
  ratio: RatioId,
  tier: ResolutionTier = 'high',
): { width: number; height: number } {
  if (!profile.mainRatios.includes(ratio)) {
    throw new Error('Ratio ' + ratio + ' is not supported by platform ' + profile.platform)
  }
  const size = profile.resolutions[tier][ratio]
  if (!size) throw new Error('Resolution tier ' + tier + ' has no size for ratio ' + ratio)
  return { width: size.width, height: size.height }
}

/** Text-safe rectangle inside the canvas, derived from the platform safe margin. */
export function textSafeArea(
  profile: PlatformProfile,
  width: number,
  height: number,
): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
  const margin = Math.round(Math.min(width, height) * profile.textSafeMargin)
  return {
    left: margin,
    top: margin,
    right: width - margin,
    bottom: height - margin,
    width: width - margin * 2,
    height: height - margin * 2,
  }
}

/** Validates that a planned image satisfies the platform constraints that are checkable pre-render. */
export function assertPlatformImageFits(
  profile: PlatformProfile,
  image: { width: number; height: number; role: string },
): void {
  if (image.width <= 0 || image.height <= 0) throw new Error('Planned image size must be positive')
  const shortEdge = Math.min(image.width, image.height)
  if (image.role === 'white-background') {
    if (profile.whiteBackgroundSize === undefined) {
      throw new Error('Platform ' + profile.platform + ' has no white-background slot')
    }
    if (image.width !== profile.whiteBackgroundSize || image.height !== profile.whiteBackgroundSize) {
      throw new Error('White background must be ' + profile.whiteBackgroundSize + '×' + profile.whiteBackgroundSize + ' for ' + profile.platform)
    }
    return
  }
  if (image.role.startsWith('detail')) {
    if (image.width < profile.detailMinWidth) {
      throw new Error('Detail image width ' + image.width + ' is below the platform minimum ' + profile.detailMinWidth)
    }
    return
  }
  if (shortEdge < profile.mainMinEdge) {
    throw new Error('Main image short edge ' + shortEdge + ' is below the platform minimum ' + profile.mainMinEdge)
  }
}
