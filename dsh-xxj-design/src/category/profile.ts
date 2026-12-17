import { categoryProfileSchema } from '../core/schemas.ts'
import type { CategoryProfile } from '../core/types.ts'

const sharedConstraints = [
  '主图与详情图必须使用平台允许的 png/jpg/jpeg 格式。',
  '文字、价格、规格、认证和卖点必须来自已确认事实，不得编造。',
  '定制商品需至少一个定制 SKU；不得把非定制 SKU 写成定制。',
  '图片不得包含平台禁止的二维码、联系方式、虚假促销或侵权元素。',
]

export const NECKLACE_CATEGORY_PROFILE = categoryProfileSchema.parse({
  categoryId: '饰品/流行首饰/时尚饰品新/项链',
  parentId: '饰品/流行首饰/时尚饰品新',
  attributeDictionary: ['风格', '链子材质', '品牌', '颜色', '是否多层', '镶嵌材质', '适用人群', '包装方式', '吊坠大小', '链子样式', '是否现货', '适用性别', '延长链', '周长', '坠子材质', '总重'],
  materialTerms: ['金属', '合金', '银', '钢', '布料', '树脂', '玻璃', '水晶'],
  craftTerms: ['镶嵌', '抛光', '电镀', '手工', '编织', '刻字'],
  sceneTerms: ['日常通勤', '约会', '礼物', '佩戴展示', '包装展示'],
  audienceTerms: ['女性', '男性', '青少年', '礼物人群'],
  priceBands: [{ min: 0, max: 50, currency: 'CNY' }, { min: 50, max: 200, currency: 'CNY' }, { min: 200, max: 10000, currency: 'CNY' }],
  mainImageRoles: ['main-square', 'main-portrait', 'white-background', 'selling-point'],
  detailNarratives: [
    ['整体佩戴效果', '尺寸与重量需人工确认'],
    ['材质与工艺细节需人工确认', '搭配场景'],
    ['包装与礼物属性需人工确认', '售后与定制说明'],
  ],
  platformConstraints: [
    '1:1 主图推荐 1440×1440 及以上，最多 5 张。',
    '3:4 主图推荐 1440×1920 及以上，最多 5 张。',
    '白底图 800×800，要求纯白背景、主体清晰完整。',
    '详情图高/宽≤2，建议宽≥1440。',
    '宝贝标题最多 30 个汉字或 60 个字符。',
    ...sharedConstraints,
  ],
  prohibitedClaims: ['纯金', '真钻', '认证珠宝', '保值', '功效', '治疗', '绝对不过敏'],
  publishSchema: {
    version: '2026-12-01-qianniu-readonly-v2',
    importantAttributes: [
      { key: 'brand', label: '品牌', scope: 'product', required: true, important: true },
      { key: 'material', label: '主体材质', scope: 'product', required: true, important: true, allowedValues: ['金属', '合金', '银', '钢', '布料', '树脂', '玻璃', '水晶', '其他'] },
      { key: 'style', label: '风格', scope: 'product', required: false, important: true },
      { key: 'color', label: '颜色', scope: 'product', required: true, important: true },
      { key: 'audience', label: '适用人群', scope: 'product', required: false, important: true },
    ],
    deprecatedAttributes: ['已折叠即将下线属性', '旧类目材质属性'],
    requiredProductFields: ['title'],
    requiredAssetRoles: ['main-square', 'detail-story'],
    requiredLogisticsFields: ['dispatchTime', 'dispatchLocation', 'deliveryMethod'],
    skuClassification: {
      required: true,
      categories: [
        { id: 'standard', label: '标准规格', requiredAttributes: ['color', 'size'] },
      ],
    },
  },
  version: '2026-12-01-qianniu-readonly-v2',
}) satisfies CategoryProfile

export const BAG_CATEGORY_PROFILE = categoryProfileSchema.parse({
  categoryId: '箱包/女士包袋/通勤包',
  parentId: '箱包/女士包袋',
  attributeDictionary: ['风格', '材质', '品牌', '颜色', '适用人群', '包装方式', '货号', '尺寸', '容量', '肩带样式', '闭合方式', '上市时间'],
  materialTerms: ['皮革', 'PU', '帆布', '织物', '尼龙'],
  craftTerms: ['缝制', '压纹', '五金', '手工', '刺绣'],
  sceneTerms: ['日常通勤', '出差', '约会', '旅行', '礼物'],
  audienceTerms: ['女性', '男性', '青少年', '商务人群'],
  priceBands: [{ min: 0, max: 100, currency: 'CNY' }, { min: 100, max: 500, currency: 'CNY' }, { min: 500, max: 10000, currency: 'CNY' }],
  mainImageRoles: ['main-square', 'main-portrait', 'white-background', 'selling-point'],
  detailNarratives: [
    ['整体外观', '尺寸与容量需人工确认'],
    ['材质与做工细节需人工确认', '通勤与收纳场景'],
    ['包装与礼物属性需人工确认', '售后说明'],
  ],
  platformConstraints: [
    '1:1 主图推荐 1440×1440 及以上，最多 5 张。',
    '3:4 主图推荐 1440×1920 及以上，最多 5 张。',
    '白底图 800×800，要求纯白背景、主体清晰完整。',
    '详情图高/宽≤2，建议宽≥1440。',
    ...sharedConstraints,
  ],
  prohibitedClaims: ['真皮', '品牌授权', '防水', '绝对耐磨', '认证', '功效'],
  publishSchema: {
    version: '2026-12-01-qianniu-readonly-v2',
    importantAttributes: [
      { key: 'brand', label: '品牌', scope: 'product', required: true, important: true },
      { key: 'material', label: '材质', scope: 'product', required: true, important: true, allowedValues: ['皮革', 'PU', '帆布', '织物', '尼龙', '其他'] },
      { key: 'color', label: '颜色', scope: 'product', required: true, important: true },
      { key: 'size', label: '尺寸', scope: 'product', required: true, important: true },
      { key: 'capacity', label: '容量', scope: 'product', required: false, important: true },
      { key: 'closure', label: '闭合方式', scope: 'product', required: false, important: true },
    ],
    deprecatedAttributes: ['已折叠即将下线属性', '旧类目适用人群属性'],
    requiredProductFields: ['title'],
    requiredAssetRoles: ['main-square', 'detail-story'],
    requiredLogisticsFields: ['dispatchTime', 'dispatchLocation', 'deliveryMethod'],
    skuClassification: {
      required: true,
      categories: [
        { id: 'standard', label: '标准规格', requiredAttributes: ['color', 'size'] },
      ],
    },
  },
  version: '2026-12-01-qianniu-readonly-v2',
}) satisfies CategoryProfile

export const GENERAL_ACCESSORY_PROFILE = categoryProfileSchema.parse({
  categoryId: 'general/accessory',
  attributeDictionary: ['风格', '材质', '颜色', '适用人群', '包装方式', '货号', '尺寸'],
  materialTerms: [
    '金属', '合金', '银', '纯银', '钢', '不锈钢', '铜', '铁', '铝', '钛', '水晶', '玻璃', '树脂', '陶瓷',
    '皮革', '真皮', '牛皮', '帆布', '尼龙', '丝绸', '羊毛', '棉', '实木', '塑料', '硅胶',
    'silver', 'sterling silver', 'pure silver', 'gold', 'brass', 'bronze', 'stainless steel', 'leather',
    'crystal', 'wood', 'cotton', 'silk', 'nylon',
  ],
  craftTerms: [
    '手工', '雕刻', '镂空', '编织', '刺绣', '镶嵌', '镀金', '电镀', '喷砂', '拉丝', '抛光', '做旧', '锤纹', '掐丝',
    'handmade', 'hand made', 'hand-made', 'handcrafted', 'hand crafted', 'hand-crafted',
    'engraved', 'woven', 'embroidered', 'plated', 'polished', 'hammered',
  ],
  sceneTerms: ['日常使用', '礼物', '场景展示'],
  audienceTerms: [],
  priceBands: [{ min: 0, max: 10000, currency: 'CNY' }],
  mainImageRoles: ['main-square', 'main-portrait', 'white-background', 'detail-story'],
  detailNarratives: [['整体展示', '细节展示'], ['使用场景', '已确认事实'], ['包装与售后', '不确定项']],
  platformConstraints: [
    '1:1 主图推荐 1440×1440。',
    '3:4 主图推荐 1440×1920。',
    '白底图 800×800。',
    '详情图高/宽≤2，建议宽≥1440。',
    ...sharedConstraints,
  ],
  prohibitedClaims: ['未经验证的材质', '未经验证的工艺', '认证', '功效', '销量'],
  publishSchema: {
    version: '2026-12-01-qianniu-readonly-v2',
    importantAttributes: [
      { key: 'material', label: '材质', scope: 'product', required: true, important: true },
      { key: 'color', label: '颜色', scope: 'product', required: true, important: true },
      { key: 'audience', label: '适用人群', scope: 'product', required: false, important: true },
    ],
    deprecatedAttributes: ['已折叠即将下线属性'],
    requiredProductFields: ['title'],
    requiredAssetRoles: ['main-square', 'detail-story'],
    requiredLogisticsFields: ['dispatchTime', 'dispatchLocation', 'deliveryMethod'],
    skuClassification: {
      required: true,
      categories: [
        { id: 'standard', label: '标准规格', requiredAttributes: ['color', 'size'] },
      ],
    },
  },
  version: '2026-12-01-qianniu-readonly-v2',
}) satisfies CategoryProfile

export const GENERIC_CATEGORY_PROFILE = categoryProfileSchema.parse({
  categoryId: 'general/unclassified',
  attributeDictionary: ['品类', '品牌', '型号', '材质', '成分', '颜色', '尺寸', '长', '宽', '高', '直径', '容量', '重量', '功率', '适用范围', '兼容性', '使用方法', '包装清单', '产地'],
  materialTerms: [
    '金属', '合金', '银', '黄金', '纯金', '钢', '不锈钢', '铜', '铁', '铝', '钛',
    '皮革', '真皮', '牛皮', 'PU', '帆布', '织物', '尼龙', '丝绸', '羊毛', '棉',
    '塑料', '硅胶', '树脂', '陶瓷', '玻璃', '水晶', '实木', '纸', '天然', '有机',
    'metal', 'alloy', 'silver', 'gold', 'stainless steel', 'leather', 'cotton', 'silk', 'nylon', 'plastic', 'silicone', 'ceramic', 'glass', 'wood', 'organic',
  ],
  craftTerms: [
    '手工', '缝制', '编织', '刺绣', '抛光', '电镀', '压纹', '注塑', '精制', '无添加', '低敏',
    'handmade', 'handcrafted', 'stitched', 'woven', 'polished', 'plated', 'organic', 'hypoallergenic',
  ],
  sceneTerms: ['日常使用', '产品展示', '使用场景', '收纳与维护', '尺寸对照'],
  audienceTerms: [],
  priceBands: [{ min: 0, max: 100000, currency: 'CNY' }],
  mainImageRoles: ['main-square', 'main-portrait', 'white-background', 'selling-point'],
  detailNarratives: [
    ['商品整体与已确认用途'],
    ['结构、材质或成分细节（仅使用已确认信息）'],
    ['规格、兼容、使用或包装信息（仅展示已确认内容）'],
  ],
  platformConstraints: [
    '使用明确的平台规格与发布限制，不从其他平台推断尺寸、张数或文件限制。',
    ...sharedConstraints,
  ],
  prohibitedClaims: ['认证', '治疗', '疗效', '杀菌', '销量第一', '绝对安全', '永久有效', '百分百有效', '未经证实的性能承诺'],
  publishSchema: {
    version: '2026-12-01-generic-product-v1',
    importantAttributes: [
      { key: 'brand', label: '品牌', scope: 'product', required: false, important: true },
      { key: 'material', label: '材质/成分', scope: 'product', required: false, important: true },
      { key: 'model', label: '型号', scope: 'product', required: false, important: true },
      { key: 'size', label: '尺寸', scope: 'product', required: false, important: true },
      { key: 'capacity', label: '容量', scope: 'product', required: false, important: true },
      { key: 'compatibility', label: '适用/兼容范围', scope: 'product', required: false, important: true },
    ],
    deprecatedAttributes: [],
    requiredProductFields: ['title'],
    requiredAssetRoles: ['main-square', 'detail-story'],
    requiredLogisticsFields: ['dispatchTime', 'dispatchLocation', 'deliveryMethod'],
    skuClassification: {
      required: false,
      categories: [{ id: 'standard', label: '标准规格', requiredAttributes: [] }],
    },
  },
  version: '2026-12-01-generic-product-v1',
}) satisfies CategoryProfile

const profiles = [NECKLACE_CATEGORY_PROFILE, BAG_CATEGORY_PROFILE, GENERAL_ACCESSORY_PROFILE]

export function getCategoryProfile(categoryId?: string): CategoryProfile {
  if (!categoryId || categoryId.trim().length === 0) return GENERIC_CATEGORY_PROFILE
  const exact = profiles.find((profile) => profile.categoryId === categoryId)
  if (exact) return exact
  const normalized = categoryId.trim().toLowerCase()
  const categorySegments = categoryId.split(/[\\/／>＞|｜]+/).map((segment) => segment.trim()).filter(Boolean)
  if (normalized === 'necklace' || categorySegments.includes('项链') || categorySegments.includes('首饰')) return NECKLACE_CATEGORY_PROFILE
  if (normalized === 'bag' || categorySegments.some((segment) => ['箱包', '女士包袋', '男士包袋', '通勤包', '双肩包', '背包'].includes(segment))) return BAG_CATEGORY_PROFILE
  if (normalized === 'accessory' || normalized === 'general/accessory') return GENERAL_ACCESSORY_PROFILE
  return categoryProfileSchema.parse({ ...GENERIC_CATEGORY_PROFILE, categoryId: categoryId.trim() })
}

export function listCategoryProfiles(): CategoryProfile[] {
  return [...profiles, GENERIC_CATEGORY_PROFILE]
}
