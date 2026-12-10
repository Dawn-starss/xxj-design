import type { StructuredPrompt } from '../core/types.ts'
import { buildHardNegativeLocks } from '../prompt/locks.ts'

/**
 * D2 prompt assembly for ComfyUI.
 *
 * Hard locks (L1/L2) are never appended to the positive prompt. They are converted
 * into negative phrasing here, while the positive prompt keeps only descriptive and
 * soft-layer guidance. Text rendering stays in the local layout layer.
 */

export const SCENE_BACKGROUND_SAFETY_POSITIVE = [
  'Bright high-key airy background only; keep the protected product placeholder bright.',
  'Do not render any text, letters, numbers, logo, watermark, price, plant, branch, leaf, feather, stone, pedestal, vase, bouquet, dried flowers, decorative object or extra object.',
].join(' ')

function stripUserCopy(value: string): string {
  return value.replace(/；用户文案：[^。]*/g, '').replace(/；副文案：[^。]*/g, '').trim()
}

export function assembleComfyPrompts(prompt: StructuredPrompt, sceneVariant: boolean): { positive: string; negative: string } {
  const positiveText = stripUserCopy(prompt.positivePrompt)
  const hardLocks = buildHardNegativeLocks(prompt, { englishOnly: sceneVariant })
  if (sceneVariant) {
    // The scene workflow contract is English-only for CLIP; a Chinese AI negative
    // is replaced by the deterministic English quality guard, while the AI negative
    // is preserved verbatim for the non-scene workflow.
    const sceneNegative = /[\u3400-\u9fff]/.test(prompt.negativePrompt)
      ? 'low quality, blurry, underexposed'
      : prompt.negativePrompt
    return {
      positive: [positiveText, SCENE_BACKGROUND_SAFETY_POSITIVE].filter(Boolean).join(' '),
      negative: [
        sceneNegative,
        ...hardLocks,
        'text', 'letters', 'logo', 'watermark',
        'extra product', 'duplicate product', 'altered product', 'changed pattern', 'distorted pattern',
        'plant', 'branch', 'leaf', 'feather', 'stone', 'pedestal', 'vase', 'bouquet', 'dried flowers', 'decorative object', 'extra object',
        'dark', 'gloomy', 'murky', 'depressing', 'underexposed',
      ].filter(Boolean).join(', '),
    }
  }
  return {
    positive: positiveText,
    negative: [prompt.negativePrompt, ...prompt.textExclusion, ...hardLocks, 'text', 'letters', 'logo', 'watermark'].join('，'),
  }
}
