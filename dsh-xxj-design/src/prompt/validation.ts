import { structuredPromptSchema } from '../core/schemas.ts'
import { isConfirmedFact } from '../core/facts.ts'
import type { PromptBuildInput, PromptValidationIssue, PromptValidationResult } from './types.ts'
import type { StructuredPrompt } from '../core/types.ts'
import { unique } from './local.ts'
import { includesTerm, isUnconfirmedSensitiveUse } from './locks.ts'
import { isQwenImageDirectWorkflow, qwenNaturalPromptIssue } from '../providers/modelProfiles.ts'

// Category profiles are intentionally extensible and may leave these lists empty.
// Keep an independent conservative floor for factual material, craft and colour claims.
const SENSITIVE_PROMPT_TERMS = [
  '纯银', '足银', '925银', 's925银', 's925', '925', '990银', '999银', '藏银', '泰银', '苗银',
  '铂金', 'pt950', 'pt900', '18k金', '18k', '14k金', '14k', '24k金', '24k', 'k金', '纯金',
  '黄金', '白银', '银饰', '银色', '金色', '金边', '金箔',
  '钛钢', '不锈钢', '铝合金', '铜合金', '锌合金', '合金', '铜', '铁', '钢', '钛',
  '水晶', '钻石', '宝石', '珍珠', '玛瑙', '玉石', '翡翠', '琥珀', '蜜蜡', '琉璃', '珐琅', '贝壳',
  '皮革', '真皮', '牛皮', '羊皮', '猪皮', 'pu', 'pvc', '帆布', '织物', '尼龙', '丝绸', '羊毛', '棉麻',
  '实木', '木质', '树脂', '陶瓷', '玻璃', '塑料', '硅胶', '藤编', '竹编', '布艺', '针织', '钩针', '串珠', '流苏', '蕾丝',
  'silver', 'sterling', 'sterling silver', 'pure silver', 'fine silver',
  'gold', 'pure gold', 'solid gold', 'brass', 'bronze', 'copper', 'stainless steel', 'steel', 'iron',
  'aluminum', 'aluminium', 'alloy', 'titanium', 'crystal', 'quartz', 'diamond', 'gemstone', 'pearl',
  'agate', 'jade', 'amber', 'resin', 'ceramic', 'glass', 'leather', 'genuine leather', 'real leather',
  'cowhide', 'suede', 'canvas', 'nylon', 'polyester', 'silk', 'wool', 'cotton', 'linen',
  'wood', 'wooden', 'plastic', 'silicone', 'rubber', 'paper', 'velvet',
  '手工', '纯手工', '雕刻', '镂空', '编织', '刺绣', '镶嵌', '爪镶', '包镶',
  'handmade', 'hand made', 'hand-made', 'handcrafted', 'hand crafted', 'hand-crafted', 'engraved', 'engraving', 'carved', 'carving',
  'hollow', 'hollowed', 'woven', 'knitted', 'embroidery', 'embroidered', 'inlay', 'inlaid',
  '镀金', '电镀', '喷砂', '拉丝', '抛光', '做旧', '锤纹', '掐丝', '注塑', '压铸', '切割', '打磨',
  'plated', 'gold plated', 'gold-plated', 'electroplated', 'brushed', 'polished', 'hammered', 'die-cast',
  '水晶紫', '紫色', '蓝色', '绿色', '红色', '粉色', '黑色', '白色', '灰色', '棕色', '黄色', '橙色',
]

export function validatePromptFacts(
  input: PromptBuildInput, prompt: StructuredPrompt, now: Date = new Date(),
): PromptValidationResult {
  const issues: PromptValidationIssue[] = []
  if (isQwenImageDirectWorkflow(input.assetSpec.workflowId) || isQwenImageDirectWorkflow(input.workflowVersion)) {
    for (const [field, value, label] of [
      ['positivePrompt', prompt.positivePrompt, 'Qwen positive prompt'],
      ['negativePrompt', prompt.negativePrompt, 'Qwen negative prompt'],
    ] as const) {
      const issue = qwenNaturalPromptIssue(value, label)
      if (issue) issues.push({ severity: 'error', code: 'QWEN_PROMPT_INVALID', message: issue, field })
    }
  }
  const schema = structuredPromptSchema.safeParse(prompt)
  if (!schema.success) {
    for (const issue of schema.error.issues) {
      issues.push({ severity: 'error', code: 'PROMPT_SCHEMA_INVALID', message: issue.message,
        field: issue.path.join('.') })
    }
    return { valid: false, issues, checkedFactKeys: [], checkedAt: now.toISOString() }
  }
  if (!input.assetSpec.sceneVariant) {
    for (const [field, copy] of [['headline', input.userCopy?.headline ?? input.assetSpec.headline], ['subline', input.userCopy?.subline ?? input.assetSpec.subline]] as const) {
      if (copy && !prompt.positivePrompt.includes(copy)) {
        issues.push({ severity: 'error', code: 'USER_COPY_MISSING', message: '用户文案未保留：' + field, field: 'positivePrompt' })
      }
    }
  }
  const facts = input.productFacts.facts
  const usable = facts.filter(isConfirmedFact)
  const lockByKey = new Map(usable.map((fact) => [fact.key, fact.key + ': ' + fact.value]))
  for (const key of input.assetSpec.requiredFacts) {
    const fact = facts.find((item) => item.key === key)
    if (!fact) {
      issues.push({ severity: 'error', code: 'REQUIRED_FACT_MISSING', message: '缺少角色必需事实：' + key, field: key })
    } else if (!isConfirmedFact(fact)) {
      issues.push({ severity: 'error', code: 'REQUIRED_FACT_UNCONFIRMED', message: '角色必需事实未确认：' + key, field: key })
    } else if (!prompt.subjectLocks.includes(lockByKey.get(key)!)) {
      issues.push({ severity: 'error', code: 'FACT_LOCK_MISSING', message: '商品事实锁缺失：' + key, field: 'subjectLocks' })
    }
  }
  for (const fact of usable) {
    if (!prompt.subjectLocks.includes(fact.key + ': ' + fact.value)) {
      issues.push({ severity: 'error', code: 'FACT_LOCK_MISSING', message: '商品事实锁缺失：' + fact.key, field: 'subjectLocks' })
    }
  }
  for (const lock of prompt.subjectLocks) {
    if (lock !== '商品像素必须来自上传原图，不抠图、不重绘、不改变商品形态与颜色' &&
        !usable.some((fact) => lock === fact.key + ': ' + fact.value)) {
      issues.push({ severity: 'error', code: 'UNSUPPORTED_SUBJECT_LOCK', message: '商品锁含无依据内容：' + lock, field: 'subjectLocks' })
    }
  }
  const proseFields: Array<[string, string]> = [
    ['positivePrompt', prompt.positivePrompt], ['negativePrompt', prompt.negativePrompt],
    ['sceneBrief', prompt.sceneBrief], ['lightingBrief', prompt.lightingBrief],
    ['compositionBrief', prompt.compositionBrief], ['colorBrief', prompt.colorBrief],
  ]
  const approvedText = unique([
    ...usable.map((fact) => fact.value), '5%',
  ]).join('\n')
  const categoryTerms = unique([...input.categoryProfile.materialTerms, ...input.categoryProfile.craftTerms])
  const unconfirmedFactValues = unique(facts.filter((fact) => !isConfirmedFact(fact)).map((fact) => fact.value))
  const unconfirmedObservedVisuals = unique(input.productFacts.observedVisuals)
  for (const [field, text] of proseFields) {
    if (field === 'negativePrompt') continue
    for (const value of unconfirmedObservedVisuals) {
      if (includesTerm(text, value) && !includesTerm(approvedText, value)) {
        issues.push({ severity: 'error', code: 'UNCONFIRMED_OBSERVED_VISUAL', message: '提示词含未确认视觉观察：' + value, field })
      }
    }
    for (const value of unconfirmedFactValues) {
      if (includesTerm(text, value) && !includesTerm(approvedText, value)) {
        issues.push({ severity: 'error', code: 'UNCONFIRMED_FACT_IN_PROMPT', message: '提示词含未确认事实：' + value, field })
      }
    }
    for (const term of SENSITIVE_PROMPT_TERMS) {
      if (includesTerm(text, term) && !includesTerm(approvedText, term) && isUnconfirmedSensitiveUse(text, term)) {
        issues.push({ severity: 'error', code: 'UNCONFIRMED_SENSITIVE_TERM', message: '提示词含未确认敏感宣称：' + term, field })
      }
    }
    for (const term of categoryTerms) {
      if (includesTerm(text, term) && !includesTerm(approvedText, term)) {
        issues.push({ severity: 'error', code: 'UNCONFIRMED_CATEGORY_TERM', message: '提示词含未确认类目术语：' + term, field })
      }
    }
    for (const match of text.matchAll(/\d+(?:\.\d+)?\s*(?:cm|mm|kg|g|ml|l|ct|克拉|英寸|%|％|瓦|小时)/gi)) {
      if (!approvedText.includes(match[0].replace(/\s+/g, '').toLocaleLowerCase()) &&
          !approvedText.includes(match[0].toLocaleLowerCase())) {
        issues.push({ severity: 'error', code: 'UNSUPPORTED_NUMERIC_CLAIM', message: '提示词含无依据数值：' + match[0], field })
      }
    }
  }
  const forbidden = unique([...input.categoryProfile.prohibitedClaims, ...input.productFacts.forbiddenClaims])
  for (const [field, text] of proseFields) {
    const normalized = text.toLocaleLowerCase()
    for (const claim of forbidden) {
      if (claim.trim() && normalized.includes(claim.trim().toLocaleLowerCase())) {
        // Negative prompts must be able to name the excluded claim.
        if (field === 'negativePrompt') continue
        issues.push({ severity: 'error', code: 'FORBIDDEN_CLAIM_IN_PROMPT', message: '提示词含禁用宣称：' + claim, field })
      }
    }
  }
  return { valid: issues.length === 0, issues, checkedFactKeys: usable.map((fact) => fact.key), checkedAt: now.toISOString() }
}

/** Field-level view used by D2 partial rollback; only issues owned by `field` are returned. */
export function validatePromptField(
  input: PromptBuildInput, prompt: StructuredPrompt, field: string, now: Date = new Date(),
): PromptValidationIssue[] {
  return validatePromptFacts(input, prompt, now).issues.filter((issue) => issue.field === field)
}
