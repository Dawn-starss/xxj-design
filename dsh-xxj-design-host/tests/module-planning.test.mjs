import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildModulePlanRequest,
  createSessionModulePlanningAdapter,
  parseModulePlan,
} from '../module-planning.js'

const PLAN = { slots: [{ category: 'other', moduleId: 'product-detail', rationale: '放大细节' }] }

const INPUT = {
  config: { whiteBackground: 1, sellingPoint: 1, scene: 1, other: 2, generateListingCopy: true },
  facts: {
    productId: 'p1',
    facts: [
      { key: 'product_type', value: '发夹', source: 'user', confidence: 'high', requiresUserConfirmation: false },
      { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high', requiresUserConfirmation: false },
      { key: 'size', value: '约 6 cm', source: 'inferred', confidence: 'low', requiresUserConfirmation: true },
    ],
    forbiddenClaims: [],
    uncertainties: ['尺寸未确认'],
    observedVisuals: [],
  },
  direction: { name: 'AI 清晰编辑', narrative: '中性浅色与稳定留白突出商品本体' },
  requirements: { platform: 'taobao', brandTone: '干净可信', audience: '成人通用', intendedUse: '商品页素材' },
}

test('parseModulePlan accepts bare JSON, fenced JSON and JSON embedded in prose', () => {
  assert.deepEqual(parseModulePlan(JSON.stringify(PLAN)), PLAN)
  assert.deepEqual(parseModulePlan('```json\n' + JSON.stringify(PLAN) + '\n```'), PLAN)
  assert.deepEqual(parseModulePlan('好的，结果如下：\n' + JSON.stringify(PLAN) + '\n以上。'), PLAN)
})

test('parseModulePlan fails closed on empty, non-JSON and non-object output', () => {
  assert.throws(() => parseModulePlan(''), /empty response/)
  assert.throws(() => parseModulePlan('no json here'), /did not contain a JSON object/)
  assert.throws(() => parseModulePlan('{"broken": }'), /not valid JSON/)
  assert.throws(() => parseModulePlan('[1,2,3]'), /did not contain a JSON object/)
})

test('buildModulePlanRequest carries exact counts, confirmed facts, module readiness and direction', () => {
  const request = buildModulePlanRequest(INPUT)
  assert.match(request, /总槽位：5/)
  assert.match(request, /white-background：1/)
  assert.match(request, /other：2/)
  assert.match(request, /发夹/)
  assert.match(request, /干净可信/)
  assert.match(request, /AI 清晰编辑/)
  assert.match(request, /spec-table/)
  assert.match(request, /当前缺少：size（不可选）/)
  assert.match(request, /只输出 JSON/)
  assert.doesNotMatch(request, /约 6 cm/)
  assert.doesNotMatch(request, /已校验的源图|逐图观察|视觉观察/)
})

test('buildModulePlanRequest lists requiredFactGroups, actual SKU marker and layout options', () => {
  const withoutSku = buildModulePlanRequest(INPUT)
  assert.match(withoutSku, /必需事实组/)
  assert.match(withoutSku, /其中一项：sku/)
  assert.match(withoutSku, /sku-showcase.*当前缺少：其中一项：sku（不可选）/)
  assert.match(withoutSku, /实际 SKU 标记：未确认/)
  assert.match(withoutSku, /layoutId/)
  assert.match(withoutSku, /可选版式：hero-centered（默认）/)
  assert.match(withoutSku, /可选版式：point-left-copy（默认）/)
  assert.match(withoutSku, /可选版式：scene-full-bleed（默认）/)
  assert.match(withoutSku, /product-detail.*detail-callout（默认）/)
  assert.match(withoutSku, /固定槽位模块与可选版式/)
  assert.match(withoutSku, /执行路线与工作流：由签名交付计划与本地执行设置固定/)

  const withSku = buildModulePlanRequest({
    ...INPUT,
    facts: {
      ...INPUT.facts,
      skuMetadata: [
        { skuId: 'sku-1', name: '黑色', specs: { color: '黑色', size: '中' }, imagePath: '/private/sku.png' },
      ],
    },
  })
  assert.match(withSku, /实际 SKU 标记：已确认 sku/)
  assert.match(withSku, /规格键：color、size/)
  assert.doesNotMatch(withSku, /sku-showcase.*不可选/)
  assert.match(withSku, /sku-showcase.*可选/)
  assert.doesNotMatch(withSku, /private\/sku/)
})

test('buildModulePlanRequest treats requiredFactGroups as satisfied by any confirmed key', () => {
  const request = buildModulePlanRequest({
    ...INPUT,
    facts: {
      ...INPUT.facts,
      facts: [
        { key: 'product_type', value: '发夹', source: 'user', confidence: 'high', requiresUserConfirmation: false },
        { key: 'model', value: 'A-1', source: 'user', confidence: 'high', requiresUserConfirmation: false },
      ],
    },
  })
  assert.match(request, /size-spec.*必需事实组：其中一项：size \/ dimensions.*可选/)
  assert.match(request, /accessories.*当前缺少：其中一项：included \/ included_items.*（不可选）/)
})

test('buildModulePlanRequest uses Core confirmed-fact semantics', () => {
  const request = buildModulePlanRequest({
    ...INPUT,
    facts: {
      ...INPUT.facts,
      facts: [
        { key: 'material', value: '中置信度材质', source: 'user', confidence: 'medium', requiresUserConfirmation: false },
        { key: 'model', value: '参考图型号', source: 'reference', confidence: 'high', requiresUserConfirmation: false },
        { key: 'brand', value: '已确认品牌', source: 'user', confidence: 'high', requiresUserConfirmation: false },
      ],
    },
  })
  assert.doesNotMatch(request, /中置信度材质/)
  assert.doesNotMatch(request, /参考图型号/)
  assert.match(request, /已确认品牌/)
})

test('buildModulePlanRequest preserves all committed observations and fails explicitly above its size limit', () => {
  const observations = Array.from({ length: 45 }, (_, index) => ({ sourceImageId: 'source-1', text: 'observation-' + index }))
  const request = buildModulePlanRequest({ ...INPUT, observations })
  assert.match(request, /observation-44/)
  const fallback = buildModulePlanRequest({
    ...INPUT,
    facts: { ...INPUT.facts, observedVisuals: Array.from({ length: 25 }, (_, index) => 'visual-' + index) },
  })
  assert.match(fallback, /visual-24/)
  assert.throws(() => buildModulePlanRequest({
    ...INPUT,
    observations: [{ sourceImageId: 'source-1', text: '完整观察'.repeat(24000) }],
  }), (error) => error.code === 'INVALID_INPUT' && /256 KiB limit without truncation/.test(error.message))
})

test('buildModulePlanRequest includes verified source descriptors and committed per-image observations', () => {
  const request = buildModulePlanRequest({
    ...INPUT,
    facts: {
      ...INPUT.facts,
      sourceImages: [
        { id: 'source-a', path: '/private/source-a.png', hash: 'a'.repeat(64), width: 800, height: 800 },
        { id: 'source-b', path: '/private/source-b.png', hash: 'b'.repeat(64), width: 1200, height: 1600 },
      ],
      observedVisuals: ['不应在此重复的汇总观察'],
    },
    observations: [{
      productId: 'p1',
      observations: [
        { text: '正面展示发夹主体', evidenceRefs: ['source:source-a'] },
        { text: '背面展示金属夹扣', evidenceRefs: ['source:source-b'] },
      ],
    }],
  })
  assert.match(request, /已校验的源图/)
  assert.match(request, /source-a｜800×800/)
  assert.match(request, /source-b｜1200×1600/)
  assert.match(request, /已提交的逐图观察/)
  assert.match(request, /source-a：正面展示发夹主体/)
  assert.match(request, /source-b：背面展示金属夹扣/)
  assert.doesNotMatch(request, /private\/source|\.png/)
  assert.doesNotMatch(request, /汇总观察/)
  assert.doesNotMatch(request, /约 6 cm/)
})

test('buildModulePlanRequest falls back to committed observedVisuals when per-image refs are unavailable', () => {
  const request = buildModulePlanRequest({
    ...INPUT,
    facts: { ...INPUT.facts, sourceImages: [{ id: 'source-a', width: 800, height: 800 }], observedVisuals: ['一对发夹正面与背面'] },
  })
  assert.match(request, /source-a｜800×800/)
  assert.match(request, /已提交的视觉观察/)
  assert.match(request, /一对发夹正面与背面/)
})

test('buildModulePlanRequest marks the recommended primary and keeps all per-image evidence', () => {
  const request = buildModulePlanRequest({
    ...INPUT,
    primaryImageId: 'source-b',
    facts: {
      ...INPUT.facts,
      sourceImages: [
        { id: 'source-a', path: '/private/source-a.png', hash: 'a'.repeat(64), width: 800, height: 800 },
        { id: 'source-b', path: '/private/source-b.png', hash: 'b'.repeat(64), width: 1200, height: 1600 },
      ],
    },
    observations: [{
      productId: 'p1',
      observations: [
        { text: '正面展示发夹主体', evidenceRefs: ['source:source-b'] },
        { text: '背面展示金属夹扣', evidenceRefs: ['source:source-a'] },
      ],
    }],
  })
  assert.match(request, /source-b｜1200×1600｜推荐主图/)
  assert.doesNotMatch(request, /source-a｜800×800｜推荐主图/)
  assert.match(request, /推荐主图：source-b/)
  assert.match(request, /其他源图只作为补充视角/)
  assert.match(request, /source-b：正面展示发夹主体/)
  assert.match(request, /source-a：背面展示金属夹扣/)
  assert.match(request, /不得仅凭位置臆测视角/)
  assert.doesNotMatch(request, /private\/source/)

  const unmarked = buildModulePlanRequest({
    ...INPUT,
    primaryImageId: 'foreign-source',
    facts: { ...INPUT.facts, sourceImages: [{ id: 'source-a', width: 800, height: 800 }] },
    observations: [{ sourceImageId: 'source-a', text: '仅可见正面' }],
  })
  assert.doesNotMatch(unmarked, /｜推荐主图/)
  assert.match(unmarked, /未确认推荐主图/)
  assert.match(unmarked, /不得仅凭上传顺序或数组位置臆测正面\/背面\/结构/)
})

test('adapter is absent without a session model and streams a parsed plan with one', async () => {
  assert.equal(createSessionModulePlanningAdapter({ ctx: {} }), undefined)
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: JSON.stringify(PLAN).slice(0, 9) }
            yield { type: 'text-delta', text: JSON.stringify(PLAN).slice(9) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
  }
  const adapter = createSessionModulePlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  const plan = await adapter.build(INPUT, {})
  assert.deepEqual(plan, PLAN)
})

test('adapter prompt documents optional sourceImageId/layoutId and passes them through in the response', async () => {
  const withSource = {
    slots: [
      { category: 'white-background', moduleId: 'hero', rationale: '白底合规', layoutId: 'hero-centered' },
      { category: 'other', moduleId: 'product-detail', sourceImageId: 'source-a', layoutId: 'detail-callout', rationale: '放大细节' },
    ],
  }
  let captured
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream(request) {
          captured = request
          return (async function * () {
            const text = JSON.stringify(withSource)
            yield { type: 'text-delta', text: text.slice(0, 17) }
            yield { type: 'text-delta', text: text.slice(17) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
  }
  const adapter = createSessionModulePlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  const input = {
    ...INPUT,
    facts: {
      ...INPUT.facts,
      sourceImages: [{ id: 'source-a', path: '/private/source-a.png', hash: 'a'.repeat(64), width: 800, height: 800 }],
      observedVisuals: ['一对发夹'],
    },
  }
  const plan = await adapter.build(input, {})
  assert.deepEqual(plan, withSource)
  assert.equal(plan.slots[1].sourceImageId, 'source-a')
  assert.equal(plan.slots[1].layoutId, 'detail-callout')
  const system = captured.messages[0].content[0].text
  const user = captured.messages[1].content[0].text
  assert.match(system, /sourceImageId/)
  assert.match(system, /已校验源图 ID/)
  assert.match(system, /layoutId/)
  assert.match(system, /requiredFactGroups/)
  assert.match(system, /workflowId/)
  assert.match(system, /processingRoute/)
  assert.match(user, /source-a｜800×800/)
  assert.match(user, /一对发夹/)
  assert.match(user, /可选版式/)
  assert.doesNotMatch(user, /private\/source/)
})

test('adapter rejects a model plan that tries to override the execution route or workflow', async () => {
  const makeCtx = (plan) => ({
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: JSON.stringify(plan) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
  })
  for (const plan of [
    { slots: [{ ...PLAN.slots[0], workflowId: 'qwen-image-2.1-direct-v1' }] },
    { slots: [{ ...PLAN.slots[0], processingRoute: 'source-preserving-layout' }] },
    { workflowRoute: 'sharp-layout', slots: PLAN.slots },
  ]) {
    const adapter = createSessionModulePlanningAdapter({ ctx: makeCtx(plan), agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
    await assert.rejects(adapter.build(INPUT, {}), { code: 'INVALID_OUTPUT' })
  }
})

test('adapter rejects a stream that never finishes', async () => {
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: '{"slots":[' }
          })()
        },
      }),
    },
  }
  const adapter = createSessionModulePlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  await assert.rejects(adapter.build(INPUT, {}), /did not finish successfully/)
})
