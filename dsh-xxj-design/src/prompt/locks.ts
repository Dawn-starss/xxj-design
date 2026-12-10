import type { ProductFacts, StructuredPrompt } from '../core/types.ts'
import { isConfirmedFact } from '../core/facts.ts'

/**
 * D2 fact-lock layering.
 *
 * L1 product lock : pixel source / shape / colour / material / proportions.
 * L2 fact lock    : confirmed product facts only; unconfirmed facts are not assertable.
 * L3 scene lock   : soft guidance for atmosphere, light and background narrative.
 * L4 style lock   : soft guidance for palette, texture and composition tendency.
 *
 * L1/L2 are enforced locally. L3/L4 are inputs for the model, never post-filters.
 */

export type PromptLockLayer = 'L1-product' | 'L2-fact' | 'L3-scene' | 'L4-style'

export const PRODUCT_PIXEL_LOCK = '商品像素必须来自上传原图，不抠图、不重绘、不改变商品形态与颜色'

export interface PromptLockLayers {
  readonly product: readonly string[]
  readonly facts: readonly string[]
  readonly scene: readonly string[]
  readonly style: readonly string[]
}

/** Splits the prompt into the four auditable lock layers. */
export function classifyPromptLocks(prompt: StructuredPrompt, facts: ProductFacts): PromptLockLayers {
  const factLocks = new Set(facts.facts.filter(isConfirmedFact).map((fact) => fact.key + ': ' + fact.value))
  return {
    product: prompt.subjectLocks.filter((lock) => !factLocks.has(lock)),
    facts: prompt.subjectLocks.filter((lock) => factLocks.has(lock)),
    scene: [prompt.sceneBrief, prompt.lightingBrief, prompt.compositionBrief].filter((value) => value.trim().length > 0),
    style: [prompt.colorBrief].filter((value) => value.trim().length > 0),
  }
}

/**
 * Converts hard locks into negative phrasing for providers.
 * Hard locks must never be appended to the positive prompt.
 */
export function buildHardNegativeLocks(prompt: StructuredPrompt, options: { englishOnly?: boolean } = {}): string[] {
  if (options.englishOnly) {
    return [
      'Do not redraw, replace, crop out, recolour or alter the uploaded product.',
      'Do not change the product shape, colour, material, proportions or details.',
    ]
  }
  const negatives: string[] = []
  for (const lock of prompt.subjectLocks) {
    if (lock === PRODUCT_PIXEL_LOCK) {
      negatives.push('Do not redraw, replace, crop out, recolour or alter the uploaded product.')
      continue
    }
    const separator = lock.indexOf(': ')
    if (separator > 0) {
      const key = lock.slice(0, separator).trim()
      const value = lock.slice(separator + 2).trim()
      if (key && value) negatives.push('Do not change ' + key + ' away from ' + value + '.')
      continue
    }
    negatives.push('Do not violate: ' + lock + '.')
  }
  if (negatives.length === 0) negatives.push('Do not alter the uploaded product.')
  return [...new Set(negatives)]
}

/** Atmosphere / light / composition vocabulary. These are soft layers and never fact locks. */
export const SOFT_VISUAL_TERMS: readonly string[] = [
  '光线', '光照', '光感', '光泽', '光泽感', '光线感', '色调', '配色', '色板', '渐变', '氛围', '背景', '构图',
  '留白', '阴影', '高光', '质感', '摄影台', '自然光', '侧光', '轮廓光', '柔光', '暖光', '冷光', '光斑',
  '雾气', '烟雾', '窗光', '景深', '明暗', '对比', '纹理', '材料感', '主色', '辅色', '底色', '色彩', '明度', '饱和度',
  'light', 'lighting', 'tone', 'palette', 'gradient', 'atmosphere', 'background', 'composition', 'shadow',
  'highlight', 'texture', 'mood', 'depth of field', 'contrast', 'ambient',
]

/** Assertive wording; a colour used in these contexts is a claim, not a description. */
export const ASSERTIVE_TERM_PATTERNS: readonly string[] = [
  '是', '为', '采用', '使用', '由', '制成', '材质', '材料', '成分', '含有', '具备', '具有', '保证', '认证',
  '纯', '真', '天然', '100%', '百分百',
  'is ', 'are ', 'made of', 'made from', 'pure', 'genuine', 'real', 'natural', 'certified', 'contains',
]

const NEGATION_MARKERS: readonly string[] = [
  '不', '无', '非', '未', '避免', '不要', '不得', '不含', '禁用', '禁止', '去除', '没有', '免',
  'not ', 'no ', 'without ', 'avoid ', 'free of ', 'non-',
]

const COLOR_TERMS = new Set([
  '金色', '银色', '水晶紫', '紫色', '蓝色', '绿色', '红色', '粉色', '黑色', '白色', '灰色', '棕色', '黄色', '橙色',
])
const CRAFT_TERMS = new Set([
  '手工', '纯手工', '雕刻', '镂空', '编织', '刺绣', '镶嵌', '爪镶', '包镶', '镀金', '电镀', '喷砂', '拉丝',
  '抛光', '做旧', '锤纹', '掐丝', '注塑', '压铸', '切割', '打磨',
  'handmade', 'hand made', 'hand-made', 'handcrafted', 'hand crafted', 'hand-crafted', 'engraved', 'engraving',
  'carved', 'carving', 'hollow', 'hollowed', 'woven', 'knitted', 'embroidery', 'embroidered', 'inlay', 'inlaid',
  'plated', 'gold plated', 'gold-plated', 'electroplated', 'brushed', 'polished', 'hammered', 'die-cast',
])
const EFFECT_TERMS = new Set(['防水', '抗菌', '修复', '功效', '保值', '绝对不过敏', '永不褪色', '防过敏'])
const CERTIFICATION_TERMS = new Set(['认证', '认证珠宝', '品牌授权', '3c', 'fda', '检测报告'])
const ABSOLUTE_TERMS = new Set(['最好', '第一', '100%', '百分百', '绝对', '顶级', '唯一'])
const MEDICAL_TERMS = new Set(['治疗', '消炎', '医疗', '药用', '疗效'])

export type SensitiveTermCategory = 'material' | 'craft' | 'color' | 'effect' | 'certification' | 'medical' | 'absolute'

export function sensitiveTermCategory(term: string): SensitiveTermCategory {
  const normalized = normalizePromptTerm(term)
  if (MEDICAL_TERMS.has(normalized)) return 'medical'
  if (ABSOLUTE_TERMS.has(normalized)) return 'absolute'
  if (CERTIFICATION_TERMS.has(normalized)) return 'certification'
  if (EFFECT_TERMS.has(normalized)) return 'effect'
  if (CRAFT_TERMS.has(normalized)) return 'craft'
  if (COLOR_TERMS.has(normalized)) return 'color'
  return 'material'
}

const TRADITIONAL_HAN: Readonly<Record<string, string>> = {
  銀: '银', 純: '纯', 認: '认', 證: '证', 醫: '医', 療: '疗', 鑽: '钻', 寶: '宝', 絲: '丝', 綢: '绸',
  銅: '铜', 鐵: '铁', 鋼: '钢', 鋁: '铝', 膠: '胶', 樹: '树', 紙: '纸', 織: '织', 龍: '龙', 鳳: '凤',
}

export function normalizePromptTerm(text: string): string {
  const mapped = [...text.normalize('NFKC').toLocaleLowerCase()].map((char) => TRADITIONAL_HAN[char] ?? char).join('')
  return mapped.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
}

export function includesTerm(text: string, term: string): boolean {
  const normalizedText = normalizePromptTerm(text)
  const needle = normalizePromptTerm(term)
  if (!needle) return false
  if (/^[a-z0-9]+$/.test(needle)) {
    return new RegExp('(^|[^a-z0-9])' + escapeRegExp(needle) + '(?=$|[^a-z0-9])').test(normalizedText)
  }
  if (/^[a-z0-9 ]+$/.test(needle)) {
    const escaped = needle.split(' ').map(escapeRegExp).join('\\s+')
    return new RegExp('(^|[^a-z0-9])' + escaped + '(?=$|[^a-z0-9])').test(normalizedText)
  }
  return normalizedText.replace(/\s+/g, '').includes(needle.replace(/\s+/g, ''))
}

export function isNegatedUse(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 12), index).toLocaleLowerCase()
  return NEGATION_MARKERS.some((marker) => before.includes(marker))
}

export function isAssertiveUse(text: string, term: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 20), index)
  const after = text.slice(index + term.length, index + term.length + 20)
  if (isNegatedUse(text, index)) return false
  const window = (before + term + after).toLocaleLowerCase()
  return ASSERTIVE_TERM_PATTERNS.some((pattern) => window.includes(pattern.toLocaleLowerCase()))
}

export function isSoftVisualContext(text: string, term: string, index: number): boolean {
  const window = text.slice(Math.max(0, index - 24), index + term.length + 24).toLocaleLowerCase()
  return SOFT_VISUAL_TERMS.some((soft) => window.includes(soft.toLocaleLowerCase()))
}

/**
 * Whether an unconfirmed use of `term` must be rejected.
 * - material/craft/effect/certification/medical/absolute: reject unless negated or approved.
 * - colour: reject only when used assertively outside a soft visual context.
 */
export function isUnconfirmedSensitiveUse(text: string, term: string): boolean {
  if (!includesTerm(text, term)) return false
  const normalizedText = normalizePromptTerm(text)
  const needle = normalizePromptTerm(term)
  if (!needle) return false
  let index = normalizedText.indexOf(needle)
  while (index >= 0) {
    const category = sensitiveTermCategory(needle)
    const negated = isNegatedUse(normalizedText, index)
    if (!negated) {
      if (category === 'color') {
        if (!isSoftVisualContext(normalizedText, needle, index) && isAssertiveUse(normalizedText, needle, index)) return true
      } else {
        return true
      }
    }
    index = normalizedText.indexOf(needle, index + needle.length)
  }
  return false
}
