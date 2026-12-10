import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildCopyPlanRequest,
  createSessionCopyPlanningAdapter,
  parseCopyPlan,
} from '../copy-planning.js'

const PLAN = { titles: [{ kind: 'search', text: '发夹 日常发饰' }], sellingPoints: [] }

const INPUT = {
  facts: {
    productId: 'p1',
    facts: [
      { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high', requiresUserConfirmation: false },
      { key: 'size', value: '约 6 cm', source: 'inferred', confidence: 'low', requiresUserConfirmation: true },
    ],
    forbiddenClaims: ['防水'],
    uncertainties: ['尺寸未确认'],
    observedVisuals: [],
  },
  profile: {
    categoryId: 'general/accessory',
    prohibitedClaims: ['防水'],
    platformConstraints: ['宝贝标题最多 30 个汉字或 60 个字符。'],
    sceneTerms: [],
    audienceTerms: [],
    materialTerms: [],
    craftTerms: [],
  },
  requirements: {
    platform: 'taobao',
    brandTone: '干净可信',
    audience: '成人通用',
    scenes: ['商品主图'],
    intendedUse: '商品页素材',
    preferredStyleId: 'bright-commerce',
  },
  direction: { name: 'AI 清晰编辑', narrative: '中性浅色与稳定留白突出商品本体' },
}

test('parseCopyPlan accepts bare JSON, fenced JSON and JSON embedded in prose', () => {
  assert.deepEqual(parseCopyPlan(JSON.stringify(PLAN)), PLAN)
  assert.deepEqual(parseCopyPlan('```json\n' + JSON.stringify(PLAN) + '\n```'), PLAN)
  assert.deepEqual(parseCopyPlan('好的，结果如下：\n' + JSON.stringify(PLAN) + '\n以上。'), PLAN)
})

test('parseCopyPlan fails closed on empty, non-JSON and non-object output', () => {
  assert.throws(() => parseCopyPlan(''), /empty response/)
  assert.throws(() => parseCopyPlan('no json here'), /did not contain a JSON object/)
  assert.throws(() => parseCopyPlan('{"broken": }'), /not valid JSON/)
  assert.throws(() => parseCopyPlan('[1,2,3]'), /did not contain a JSON object/)
})

test('buildCopyPlanRequest carries confirmed facts, constraints and the selected direction only', () => {
  const request = buildCopyPlanRequest(INPUT)
  assert.match(request, /布面与金属配件/)
  assert.match(request, /宝贝标题最多 30 个汉字/)
  assert.match(request, /干净可信/)
  assert.match(request, /AI 清晰编辑/)
  assert.match(request, /禁用宣称：防水/)
  const confirmedBlock = request.split('已确认的商品事实（只能使用这些，factKeys 也只能用这里的键）：')[1]?.split('平台字数与格式约束')[0] ?? ''
  assert.doesNotMatch(confirmedBlock, /约 6 cm/)
  assert.match(request, /未确认项（不得写成事实）：/)
  assert.match(request, /请只输出 JSON/)
})

test('adapter is absent without a session model and streams a parsed plan with one', async () => {
  assert.equal(createSessionCopyPlanningAdapter({ ctx: {} }), undefined)
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: JSON.stringify(PLAN).slice(0, 10) }
            yield { type: 'text-delta', text: JSON.stringify(PLAN).slice(10) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
  }
  const adapter = createSessionCopyPlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  const plan = await adapter.build(INPUT, {})
  assert.deepEqual(plan, PLAN)
})

test('adapter rejects a stream that never finishes', async () => {
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: '{"titles":[' }
          })()
        },
      }),
    },
  }
  const adapter = createSessionCopyPlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  await assert.rejects(adapter.build(INPUT, {}), /did not finish successfully/)
})
