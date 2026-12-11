import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { isConfirmedFact } from '../core/facts.ts'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import { DEFAULT_STYLE_ID, getStyle } from './styles.ts'

export const DIRECTION_CANDIDATES_SCHEMA_VERSION = 1
export const DIRECTION_EXPLORATION_POOL_SIZE = 6
export const DIRECTION_EXPLORATION_COMPLETE_SIZE = 3

const notGeneratedSampleStateSchema = z.object({
  status: z.literal('not-generated'),
  realSample: z.literal(false),
  imagePath: z.null(),
  reason: z.string().min(1),
})

/**
 * Written only by the state machine, from the verified review, once the
 * candidate's real local sample is committed. Never built at planning time.
 */
const generatedSampleStateSchema = z.object({
  status: z.literal('generated'),
  realSample: z.literal(true),
  sampleSetId: z.string().min(1),
  imageHash: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().min(1),
})

export const directionSampleStateSchema = z.union([notGeneratedSampleStateSchema, generatedSampleStateSchema])

const styleDirectionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  palette: z.array(z.string()).min(1),
  typography: z.string().min(1),
  composition: z.string().min(1),
  lighting: z.string().min(1),
  backgroundGuidance: z.string().min(1),
})

export const directionCandidateSchema = z.object({
  id: z.string(),
  directionId: z.string(),
  name: z.string(),
  status: z.literal('candidate'),
  rationale: z.string(),
  palette: z.array(z.string()),
  typography: z.string(),
  composition: z.string(),
  lighting: z.string(),
  backgroundGuidance: z.string(),
  categoryVocabularyReferences: z.array(z.string()),
  factKeys: z.array(z.string()),
  uncertaintyFlags: z.array(z.string()),
  requiresUserSelection: z.literal(true),
  localOnly: z.literal(true),
  imageGeneration: z.literal('not-performed'),
  // Optional additions keep the original three-direction API/schema compatible.
  explorationStage: z.enum(['pool', 'complete']).optional(),
  candidateCardId: z.string().optional(),
  selectionReason: z.string().optional(),
  learningSourceEventIds: z.array(z.string().min(1)).optional(),
  learningPreferred: z.boolean().optional(),
  styleDirection: styleDirectionSchema.optional(),
  // Style is the "feel" a direction draws from; direction is the concrete plan.
  // Both stay optional so saved tasks from before this split keep parsing.
  styleId: z.string().min(1).optional(),
  styleVersion: z.number().int().positive().optional(),
  positiveHint: z.string().optional(),
  negativeHint: z.string().optional(),
  structureDraft: z.string().optional(),
  sampleState: directionSampleStateSchema.optional(),
  // Who produced this candidate: the session model or the deterministic fallback pool.
  source: z.enum(['ai', 'fallback']).optional(),
})

const directionCandidatesBaseSchema = z.object({
  schemaVersion: z.literal(DIRECTION_CANDIDATES_SCHEMA_VERSION),
  id: z.string(),
  productId: z.string(),
  categoryId: z.string(),
  categoryProfileVersion: z.string(),
  candidates: z.array(directionCandidateSchema).length(DIRECTION_EXPLORATION_COMPLETE_SIZE),
  candidatePool: z.array(directionCandidateSchema).length(DIRECTION_EXPLORATION_POOL_SIZE).optional(),
  // The set is built by local exploration only; a per-candidate sample is tracked on the candidate.
  sampleState: notGeneratedSampleStateSchema.optional(),
  selectionRequired: z.literal(true),
  localOnly: z.literal(true),
})

export const directionCandidatesSchema = directionCandidatesBaseSchema.superRefine((result, context) => {
  if (!result.candidatePool) return
  const poolIds = result.candidatePool.map((candidate) => candidate.id)
  if (new Set(poolIds).size !== poolIds.length) {
    context.addIssue({ code: 'custom', path: ['candidatePool'], message: 'Direction candidate IDs must be unique' })
  }
  for (const [index, candidate] of result.candidates.entries()) {
    if (!poolIds.includes(candidate.id)) {
      context.addIssue({
        code: 'custom',
        path: ['candidates', index, 'id'],
        message: 'Complete direction must exist in the six-card candidate pool',
      })
    }
  }
})

export type NotGeneratedSampleState = z.infer<typeof notGeneratedSampleStateSchema>
export type GeneratedSampleState = z.infer<typeof generatedSampleStateSchema>
export type DirectionSampleState = GeneratedSampleState | NotGeneratedSampleState
export type StyleDirection = z.infer<typeof styleDirectionSchema>
export type DirectionCandidate = z.infer<typeof directionCandidateSchema>
export type DirectionCandidates = z.infer<typeof directionCandidatesSchema>
export type DirectionExploration = DirectionCandidates & {
  candidatePool: DirectionCandidate[]
  directions: DirectionCandidate[]
  sampleState: NotGeneratedSampleState
}

function stableId(prefix: string, identity: unknown): string {
  return prefix + '_' + sha256(JSON.stringify(identity)).slice(0, 20)
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

export function confirmedDirectionFactKeys(facts: ProductFacts, profile: CategoryProfile): string[] {
  const prohibited = unique([...facts.forbiddenClaims, ...profile.prohibitedClaims])
  return facts.facts
    .filter(isConfirmedFact)
    .filter((fact) => !prohibited.some((claim) => fact.value.toLowerCase().includes(claim.toLowerCase())))
    .filter((fact) => !['image.', 'source.', 'analysis.', 'file.'].some((prefix) => fact.key.toLowerCase().startsWith(prefix)))
    .map((fact) => fact.key.trim())
    .filter(Boolean)
    .sort()
}

const NOT_GENERATED_SAMPLE: NotGeneratedSampleState = {
  status: 'not-generated',
  realSample: false,
  imagePath: null,
  reason: '本地方向探索不调用图像 Provider，不伪造真实 AI 样张；仅提供可执行结构草案。',
}

/**
 * Sample record for a candidate whose real local sample has been committed.
 * `sampleSetId` and `imageHash` must come from the verified review, so the record
 * can be checked against `directionReviews` and never asserts an unverified image.
 */
export function generatedSampleState(input: { readonly sampleSetId: string; readonly imageHash: string }): GeneratedSampleState {
  return generatedSampleStateSchema.parse({
    status: 'generated',
    realSample: true,
    sampleSetId: input.sampleSetId,
    imageHash: input.imageHash,
    reason: '已由本机 ComfyUI 生成真实方向样张并通过确定性评分；样张路径与哈希见 directionReviews。',
  })
}

/**
 * Six cards reference the style registry instead of inventing parallel visuals.
 * The three promoted cards map 1:1; the remaining three reuse the closest style.
 */
const DIRECTION_STYLE_ID: Readonly<Record<string, string>> = {
  'sharp-clean-editorial': 'sharp-clean-editorial',
  'warm-editorial': 'warm-editorial',
  'soft-lifestyle': 'soft-lifestyle',
  'monochrome-gallery': 'sharp-clean-editorial',
  'color-block-pop': 'bright-commerce',
  'dark-premium-studio': 'luxury-minimal',
}

/**
 * Builds six stable exploration cards, then promotes three to complete directions.
 * The original `candidates` array remains the three selectable directions. New
 * fields are optional at the schema boundary for old callers and saved manifests.
 * Category terms remain references only and never become product facts or claims.
 */
export function buildDirectionCandidates(facts: ProductFacts, profile: CategoryProfile): DirectionCandidates {
  const factKeys = [...new Set(confirmedDirectionFactKeys(facts, profile))]
  const uncertainties = unique([
    ...facts.uncertainties,
    ...facts.facts
      .filter((fact) => fact.confidence === 'low' || fact.source === 'inferred' || fact.requiresUserConfirmation)
      .map((fact) => fact.key + '：' + fact.value + '未确认，不进入方向事实锁。'),
  ])
  const vocabulary = unique([...profile.sceneTerms, ...profile.audienceTerms, ...profile.materialTerms, ...profile.craftTerms]).sort()
  const specs = [
    {
      directionId: 'sharp-clean-editorial',
      name: '清晰事实编辑风',
      rationale: '优先提升商品识别与信息读取效率，适合作为保守首轮候选。',
      palette: ['#FFFFFF', '#F4F5F7', '#202124'],
      typography: '无衬线中文标题搭配清晰无衬线正文，字号层级明确，关键文字本地排版。',
      composition: '商品完整居中或略偏下，保留标题安全区，文字不遮挡商品。',
      lighting: '柔和均匀光，保留商品原始颜色、形态与细节。',
      backgroundGuidance: '纯白或中性浅色摄影台，仅使用已确认商品信息，不添加场景道具。',
      styleDescription: '高识别效率的极简编辑视觉，以中性色、清晰层级和稳定留白突出商品本体。',
      positiveHint: '以输入商品原图为唯一外观依据，保持商品轮廓、颜色、材质与比例；使用中性浅色背景、均匀柔光和完整居中构图，预留标题安全区，不添加道具或功能演示。',
      structureDraft: '结构草案：上方标题安全区 → 中部完整商品主体 → 下方简短已确认信息区；文字由本地排版层合成。',
      complete: true,
      selectionReason: '在六张卡中优先选择：商品识别效率高、平台适配稳定，作为生产基线。',
    },
    {
      directionId: 'warm-editorial',
      name: '暖调编辑陈列风',
      rationale: '用统一暖色与编辑式留白建立质感，不把类目词当作商品材质或使用效果。',
      palette: ['#F5EFE6', '#D8C3A5', '#5B4636'],
      typography: '标题使用克制的中文衬线，正文使用清晰无衬线，避免装饰性文字覆盖商品。',
      composition: '非对称留白与稳定基座，商品保持完整，预留移动端裁切安全边距。',
      lighting: '柔和暖色侧光与轻微接触阴影，不改变商品本身色温和材质表现。',
      backgroundGuidance: '暖色渐变摄影台或纯色背景；是否加入类目场景元素须人工确认。',
      styleDescription: '温暖克制的编辑陈列视觉，以非对称留白、柔和侧光和低饱和暖色建立质感。',
      positiveHint: '以输入商品原图为唯一外观依据，保持商品轮廓、颜色、材质与比例；使用低饱和暖色纯色背景、柔和侧光和非对称留白，商品完整置于稳定基座，文字不遮挡主体。',
      structureDraft: '结构草案：左上标题与简短信息 → 右下完整商品主体 → 底部留白与本地排版规格区；不加入未确认道具。',
      complete: true,
      selectionReason: '在六张卡中优先选择：与清晰基线形成温度差异，同时保持商品保真与信息效率。',
    },
    {
      directionId: 'soft-lifestyle',
      name: '轻场景生活叙事风',
      rationale: '以低干扰背景空间支持使用场景叙事，所有场景词仅为类目参考。',
      palette: ['#EEF2F0', '#C7D3CC', '#3F4A45'],
      typography: '自然无衬线标题配简短事实文案，标题与正文分层，关键文字本地排版。',
      composition: '商品位于视觉重心，背景留出负空间；不生成额外商品、配件或功能演示。',
      lighting: '柔和自然光感，阴影方向与原图一致，避免戏剧化改色。',
      backgroundGuidance: '低对比浅色场景背景；类目场景词需人工确认与商品相关后才能使用。',
      styleDescription: '低干扰轻生活视觉，以自然光感、浅色环境负空间和简短信息层级支持叙事。',
      positiveHint: '以输入商品原图为唯一外观依据，保持商品轮廓、颜色、材质与比例；使用低对比浅色背景、柔和自然光感和充足负空间，商品位于视觉重心，不生成额外商品、配件或功能演示。',
      structureDraft: '结构草案：场景化背景与负空间 → 完整商品视觉重心 → 侧边短文案安全区；场景元素未经确认不加入。',
      complete: true,
      selectionReason: '在六张卡中优先选择：补充轻叙事方向，与清晰基线和暖调陈列形成语义差异。',
    },
    {
      directionId: 'monochrome-gallery',
      name: '黑白画廊留白风',
      rationale: '以黑白灰和美术馆式留白强调造型细节，适合轮廓清晰的商品。',
      palette: ['#F7F7F5', '#D8D8D4', '#171717'],
      typography: '克制的无衬线小标题与细体正文，编号式信息层级，避免装饰字体。',
      composition: '商品偏置于三分点，大面积留白，边框与细线仅作版式秩序。',
      lighting: '可控棚拍光与轻微形体阴影，商品本身颜色必须保留。',
      backgroundGuidance: '中性灰白画廊背景，不加入艺术道具或场景叙事。',
      styleDescription: '黑白灰画廊视觉，以三分点构图、细线秩序和大面积留白强调形体。',
      complete: false,
    },
    {
      directionId: 'color-block-pop',
      name: '色块活力陈列风',
      rationale: '用明确色块和轻微透视提升货架识别，不改变商品真实颜色。',
      palette: ['#F4E65A', '#EF6A55', '#242424'],
      typography: '粗体短标题配高对比无衬线正文，文字控制在两个层级。',
      composition: '几何色块承托商品，主体保持完整，标题与商品分区。',
      lighting: '明亮均匀光，接触阴影轻量，不使用彩色光污染商品。',
      backgroundGuidance: '纯色几何摄影台，色块只作背景与承托，不衍生商品部件。',
      styleDescription: '明快色块陈列视觉，以几何承托、明亮均匀光和短促信息层级提升识别。',
      complete: false,
    },
    {
      directionId: 'dark-premium-studio',
      name: '深色质感棚拍风',
      rationale: '以深色背景和定向轮廓光建立精品感，需优先保证暗部商品细节。',
      palette: ['#15171A', '#343A40', '#C8A97E'],
      typography: '细体标题配清晰正文，金属色仅用于局部强调，不覆盖商品。',
      composition: '商品居中略偏上，深色负空间承接标题，底部保留信息条。',
      lighting: '深色背景配柔和轮廓光与正面补光，保持商品原始颜色和暗部细节。',
      backgroundGuidance: '深色纯色摄影台，不使用未确认的奢侈品场景或道具。',
      styleDescription: '深色精品棚拍视觉，以柔和轮廓光、正面补光和稳定深色负空间突出质感。',
      complete: false,
    },
  ] as const

  const cards = specs.map((spec) => {
    const complete = 'complete' in spec && spec.complete
    const candidateCardId = stableId('direction_candidate', {
      productId: facts.productId,
      categoryId: profile.categoryId,
      categoryProfileVersion: profile.version,
      directionId: spec.directionId,
    })
    const styleId = DIRECTION_STYLE_ID[spec.directionId] ?? DEFAULT_STYLE_ID
    const styleVersion = getStyle(styleId)?.version ?? 1
    return directionCandidateSchema.parse({
      id: candidateCardId,
      directionId: spec.directionId,
      name: spec.name,
      status: 'candidate',
      rationale: spec.rationale,
      palette: spec.palette,
      typography: spec.typography,
      composition: spec.composition,
      lighting: spec.lighting,
      backgroundGuidance: spec.backgroundGuidance,
      styleId,
      styleVersion,
      categoryVocabularyReferences: vocabulary,
      factKeys,
      uncertaintyFlags: uncertainties,
      requiresUserSelection: true,
      localOnly: true,
      imageGeneration: 'not-performed',
      source: 'fallback',
      explorationStage: complete ? 'complete' : 'pool',
      sampleState: NOT_GENERATED_SAMPLE,
      ...(complete ? {
        candidateCardId,
        selectionReason: spec.selectionReason,
        styleDirection: {
          id: spec.directionId,
          label: spec.name,
          description: spec.styleDescription,
          palette: spec.palette,
          typography: spec.typography,
          composition: spec.composition,
          lighting: spec.lighting,
          backgroundGuidance: spec.backgroundGuidance,
        },
        positiveHint: spec.positiveHint,
        negativeHint: '禁止改变商品轮廓、颜色、材质、比例与原有细节；禁止新增商品、配件、功能、Logo、文字或未确认场景道具；禁止把类目参考词写成商品事实；禁止用生成图替代本地事实校验。',
        structureDraft: spec.structureDraft,
      } : {}),
    })
  })

  const candidates = cards.filter((candidate) => candidate.explorationStage === 'complete')
  return directionCandidatesSchema.parse({
    schemaVersion: DIRECTION_CANDIDATES_SCHEMA_VERSION,
    id: stableId('direction_set', {
      productId: facts.productId,
      categoryId: profile.categoryId,
      categoryProfileVersion: profile.version,
      factKeys,
    }),
    productId: facts.productId,
    categoryId: profile.categoryId,
    categoryProfileVersion: profile.version,
    candidates,
    candidatePool: cards,
    sampleState: NOT_GENERATED_SAMPLE,
    selectionRequired: true,
    localOnly: true,
  })
}

/** Explicit exploration API; `directions` is an alias for the legacy three candidates. */
export function buildDirectionExploration(facts: ProductFacts, profile: CategoryProfile): DirectionExploration {
  const result = buildDirectionCandidates(facts, profile)
  if (!result.candidatePool || !result.sampleState) throw new Error('Direction exploration is incomplete')
  return { ...result, candidatePool: result.candidatePool, directions: result.candidates, sampleState: result.sampleState }
}

export function selectDirectionCandidate(result: DirectionCandidates, candidateId: string): DirectionCandidate {
  directionCandidatesSchema.parse(result)
  const candidate = result.candidates.find((item) => item.id === candidateId)
  if (candidate) return candidate
  if (result.candidatePool?.some((item) => item.id === candidateId)) {
    throw new Error('Direction candidate is not a complete direction: ' + candidateId)
  }
  throw new Error('Unknown direction candidate: ' + candidateId)
}

/** Selects from all six cards, including cards that were not promoted. */
export function selectDirectionCandidateCard(result: DirectionCandidates, candidateId: string): DirectionCandidate {
  directionCandidatesSchema.parse(result)
  const candidate = result.candidatePool?.find((item) => item.id === candidateId)
    ?? result.candidates.find((item) => item.id === candidateId)
  if (!candidate) throw new Error('Unknown direction candidate: ' + candidateId)
  return candidate
}
