import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'

/**
 * D5 appearance ledger.
 *
 * Every delivered asset contributes a coarse visual fingerprint. Before the next
 * generation the planner compares against recent entries; a collision means the new
 * asset reuses the same skeleton (composition + lighting + palette family), and the
 * only honest fix is changing structure or source — not recolouring.
 *
 * Storage is an append-only JSONL file inside the task output directory.
 */

export const APPEARANCE_LEDGER_SCHEMA_VERSION = 1 as const

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/)

export const appearanceFingerprintSchema = z.object({
  palette: z.array(hexColor).min(1).max(6),
  background: z.enum(['flat', 'gradient', 'textured', 'dark', 'mixed']),
  composition: z.enum(['centered', 'off-center', 'full-bleed']),
  lighting: z.enum(['even', 'left', 'right', 'top', 'bottom', 'mixed']),
  texture: z.enum(['smooth', 'medium', 'rich']),
}).strict()

export type AppearanceFingerprint = z.infer<typeof appearanceFingerprintSchema>

export const appearanceRecordSchema = z.object({
  schemaVersion: z.literal(APPEARANCE_LEDGER_SCHEMA_VERSION),
  taskId: z.string().trim().min(1),
  productId: z.string().trim().min(1),
  assetId: z.string().trim().min(1),
  role: z.string().trim().min(1),
  styleId: z.string().trim().min(1).optional(),
  directionId: z.string().trim().min(1).optional(),
  recordedAt: z.string().trim().min(1),
  fingerprint: appearanceFingerprintSchema,
}).strict()

export type AppearanceRecord = z.infer<typeof appearanceRecordSchema>

export function appearanceFingerprintId(fingerprint: AppearanceFingerprint): string {
  return 'appearance_' + sha256(stableJson(appearanceFingerprintSchema.parse(fingerprint))).slice(0, 20)
}

function parseHex(value: string): [number, number, number] {
  const normalized = value.replace(/^#/, '')
  return [Number.parseInt(normalized.slice(0, 2), 16), Number.parseInt(normalized.slice(2, 4), 16), Number.parseInt(normalized.slice(4, 6), 16)]
}

function colorDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)
}

/** Mean nearest-palette distance normalised to 0..1 (0 = identical palettes). */
export function paletteSimilarity(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 || right.length === 0) return 0
  const rightColors = right.map(parseHex)
  let total = 0
  for (const color of left.map(parseHex)) {
    total += Math.min(...rightColors.map((entry) => colorDistance(color, entry)))
  }
  return Math.max(0, 1 - total / left.length / Math.sqrt(3 * 255 * 255))
}

export interface AppearanceComparison {
  /** 0..1 overall similarity. */
  readonly score: number
  /** Which structural dimensions repeat; recolouring alone cannot clear these. */
  readonly collisions: readonly string[]
}

/**
 * Compares two fingerprints. Composition and lighting dominate: identical skeleton
 * is a collision even when the palette moved, which is the "change the skeleton, not
 * the colour" rule.
 */
export function compareAppearance(left: AppearanceFingerprint, right: AppearanceFingerprint): AppearanceComparison {
  const palette = paletteSimilarity(left.palette, right.palette)
  const collisions: string[] = []
  if (left.composition === right.composition) collisions.push('composition')
  if (left.lighting === right.lighting) collisions.push('lighting')
  if (left.background === right.background) collisions.push('background')
  if (left.texture === right.texture) collisions.push('texture')
  if (palette >= 0.72) collisions.push('palette')
  const score = 0.34 * palette
    + 0.22 * (left.composition === right.composition ? 1 : 0)
    + 0.18 * (left.lighting === right.lighting ? 1 : 0)
    + 0.14 * (left.background === right.background ? 1 : 0)
    + 0.12 * (left.texture === right.texture ? 1 : 0)
  return { score: Math.round(score * 1000) / 1000, collisions }
}

export interface AppearanceCollision {
  readonly entry: AppearanceRecord
  readonly score: number
  readonly collisions: readonly string[]
}

/**
 * Finds recent deliveries whose skeleton repeats the candidate's. A collision needs
 * a repeated structure (composition/lighting) plus high overall similarity; palette
 * alone is never reported, because changing colour is exactly what must not count.
 */
export function findAppearanceCollisions(
  candidate: AppearanceFingerprint,
  entries: readonly AppearanceRecord[],
  options: { recent?: number; threshold?: number } = {},
): AppearanceCollision[] {
  const recent = options.recent ?? 20
  const threshold = options.threshold ?? 0.82
  const results: AppearanceCollision[] = []
  for (const entry of entries.slice(-recent)) {
    const comparison = compareAppearance(candidate, entry.fingerprint)
    const structural = comparison.collisions.some((item) => item === 'composition' || item === 'lighting')
    if (!structural || comparison.score < threshold) continue
    results.push({ entry, score: comparison.score, collisions: comparison.collisions })
  }
  return results.sort((a, b) => b.score - a.score)
}

/** Reads the append-only ledger. Malformed lines fail closed instead of being skipped. */
export async function readAppearanceLedger(path: string): Promise<AppearanceRecord[]> {
  let content: string
  try {
    content = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const entries: AppearanceRecord[] = []
  const lines = content.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      throw new Error('Appearance ledger line ' + (index + 1) + ' is not valid JSON')
    }
    entries.push(appearanceRecordSchema.parse(parsed))
  }
  return entries
}

/** Appends one entry atomically; the ledger is local and append-only. */
export async function appendAppearanceEntry(path: string, entry: AppearanceRecord): Promise<void> {
  const parsed = appearanceRecordSchema.parse(entry)
  await mkdir(dirname(path), { recursive: true })
  await appendFile(path, JSON.stringify(parsed) + '\n', 'utf8')
}

/**
 * Builds the pre-generation heuristic signature from the selected direction.
 * It is intentionally coarse: the real fingerprint is written after delivery.
 */
export function plannedAppearanceFingerprint(input: {
  readonly palette: readonly string[]
  readonly backgroundGuidance: string
  readonly composition: string
  readonly lighting: string
}): AppearanceFingerprint {
  const text = (value: string): string => value.toLocaleLowerCase()
  const backgroundText = text(input.backgroundGuidance)
  const compositionText = text(input.composition)
  const lightingText = text(input.lighting)
  const palette = input.palette.filter((color) => /^#[0-9a-fA-F]{6}$/.test(color)).slice(0, 6)
  return appearanceFingerprintSchema.parse({
    palette: palette.length > 0 ? palette : ['#FFFFFF'],
    background: /暗|深色|黑|dark/.test(backgroundText) ? 'dark'
      : /纹理|材质|布|木|linen|texture/.test(backgroundText) ? 'textured'
        : /渐变|gradient/.test(backgroundText) ? 'gradient'
          : /纯色|平涂|flat|solid/.test(backgroundText) ? 'flat' : 'mixed',
    composition: /居中|中心|对称|centered|symmetry/.test(compositionText) ? 'centered'
      : /满幅|全幅|full/.test(compositionText) ? 'full-bleed' : 'off-center',
    lighting: /左|left/.test(lightingText) ? 'left'
      : /右|right/.test(lightingText) ? 'right'
        : /顶|top|上方/.test(lightingText) ? 'top'
          : /底|bottom|下方/.test(lightingText) ? 'bottom'
            : /均匀|even|柔和|soft/.test(lightingText) ? 'even' : 'mixed',
    texture: 'medium',
  })
}

/** The user-facing collision note. Structure must change; recolouring is not a fix. */
export function describeAppearanceCollision(collision: AppearanceCollision): string {
  const parts = collision.collisions.filter((item) => item !== 'palette')
  const dimensions = parts.length > 0 ? parts.join('、') : '结构'
  return '与最近交付的 ' + collision.entry.assetId + ' 外观撞车（重复：' + dimensions + '，相似度 '
    + collision.score.toFixed(2) + '）；请换构图骨架或换来源，不要只换颜色。'
}
