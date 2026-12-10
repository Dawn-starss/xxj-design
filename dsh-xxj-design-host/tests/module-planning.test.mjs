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
