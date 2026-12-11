import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildDirectionPlanRequest,
  createSessionDirectionPlanningAdapter,
  parseDirectionPlan,
} from '../direction-planning.js'

const PLAN = { candidates: [{ directionId: 'ai-warm', name: 'AI 暖调' }] }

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
}

test('parseDirectionPlan accepts bare JSON, fenced JSON and JSON embedded in prose', () => {
  assert.deepEqual(parseDirectionPlan(JSON.stringify(PLAN)), PLAN)
  assert.deepEqual(parseDirectionPlan('```json\n' + JSON.stringify(PLAN) + '\n```'), PLAN)
  assert.deepEqual(parseDirectionPlan('好的，结果如下：\n' + JSON.stringify(PLAN) + '\n以上。'), PLAN)
})

test('parseDirectionPlan fails closed on empty, non-JSON and non-object output', () => {
  assert.throws(() => parseDirectionPlan(''), /empty response/)
  assert.throws(() => parseDirectionPlan('no json here'), /did not contain a JSON object/)
  assert.throws(() => parseDirectionPlan('{"broken": }'), /not valid JSON/)
  assert.throws(() => parseDirectionPlan('[1,2,3]'), /did not contain a JSON object/)
})

test('buildDirectionPlanRequest carries styles, confirmed facts and requirements only', () => {
  const request = buildDirectionPlanRequest(INPUT)
  assert.match(request, /通用风格|sharp-clean-editorial|bright-commerce/)
  assert.match(request, /sharp-clean-editorial/)
  assert.match(request, /布面与金属配件/)
  assert.match(request, /干净可信/)
  assert.match(request, /禁用宣称：防水/)
  const confirmedBlock = request.split('已确认的商品事实（只能使用这些）：')[1]?.split('可用风格')[0] ?? ''
  assert.doesNotMatch(confirmedBlock, /约 6 cm/)
  assert.match(request, /未确认项（不得写成事实）：/)
  assert.match(request, /必须避开的常见 AI 默认外观/)
  assert.match(request, /完美渐变背景/)
  assert.match(request, /只输出 JSON/)
})

test('adapter is absent without a session model and streams a parsed plan with one', async () => {
  assert.equal(createSessionDirectionPlanningAdapter({ ctx: {} }), undefined)
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: JSON.stringify(PLAN).slice(0, 12) }
            yield { type: 'text-delta', text: JSON.stringify(PLAN).slice(12) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
  }
  const adapter = createSessionDirectionPlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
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
            yield { type: 'text-delta', text: '{"candidates":[' }
          })()
        },
      }),
    },
  }
  const adapter = createSessionDirectionPlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  await assert.rejects(adapter.build(INPUT, {}), /did not finish successfully/)
})
