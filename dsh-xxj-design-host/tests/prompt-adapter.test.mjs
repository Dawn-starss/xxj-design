import assert from 'node:assert/strict'
import test from 'node:test'
import { parsePromptPatch, buildPromptRequest, createSessionPromptAdapter } from '../prompt-adapter.js'

const PATCH = {
  positivePrompt: 'soft warm studio backdrop, gentle side light, product centered',
  negativePrompt: 'text, letters, logo, watermark, extra objects',
  sceneBrief: 'warm beige studio tabletop',
  lightingBrief: 'soft key light from upper left',
  compositionBrief: 'product centered with title space above',
  colorBrief: 'warm neutral palette',
  controlHints: ['keep product colors', 'no props'],
  reasoningSummary: 'matches the warm editorial direction',
}

test('parsePromptPatch accepts bare JSON, fenced JSON and JSON embedded in prose', () => {
  assert.deepEqual(parsePromptPatch(JSON.stringify(PATCH)), PATCH)
  assert.deepEqual(parsePromptPatch('```json\n' + JSON.stringify(PATCH) + '\n```'), PATCH)
  assert.deepEqual(parsePromptPatch('好的，结果如下：\n' + JSON.stringify(PATCH) + '\n以上。'), PATCH)
})

test('parsePromptPatch fails closed on empty, non-JSON and non-object output', () => {
  assert.throws(() => parsePromptPatch(''), /empty response/)
  assert.throws(() => parsePromptPatch('no json here'), /did not contain a JSON object/)
  assert.throws(() => parsePromptPatch('{"broken": }'), /not valid JSON/)
  assert.throws(() => parsePromptPatch('{"unterminated": 1'), /did not contain a JSON object/)
  assert.throws(() => parsePromptPatch('[1,2,3]'), /did not contain a JSON object/)
})

test('buildPromptRequest carries role, confirmed facts and style guidance', () => {
  const request = buildPromptRequest({
    assetSpec: { role: 'main-square', salesTask: '首屏识别商品主体', width: 1440, height: 1440 },
    productFacts: {
      productId: 'p1',
      facts: [
        { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high' },
        { key: 'size', value: '约 6 cm', source: 'user', confidence: 'high' },
      ],
      observedVisuals: [],
      uncertainties: [],
      forbiddenClaims: [],
    },
    categoryProfile: { categoryId: 'accessory' },
    styleDirection: { id: 'warm-editorial', direction: '暖调编辑陈列风' },
    direction: {
      directionId: 'warm-editorial',
      name: '暖调编辑陈列风',
      composition: '非对称留白，商品完整置于稳定基座',
      lighting: '柔和暖色侧光',
      backgroundGuidance: '暖色渐变摄影台',
      positiveHint: '保持商品轮廓与材质',
    },
  })
  assert.match(request, /资产角色：main-square/)
  assert.match(request, /约 6 cm/)
  assert.match(request, /布面与金属配件/)
  assert.match(request, /warm-editorial/)
  assert.match(request, /创作方向：warm-editorial/)
  assert.match(request, /非对称留白/)
  assert.match(request, /只输出 JSON/)
})

test('adapter is absent when the session model service is unavailable', () => {
  assert.equal(createSessionPromptAdapter({ ctx: {} }), undefined)
  assert.equal(createSessionPromptAdapter({ ctx: { llm: { prepareCall: () => {} } } }), undefined)
  const adapter = createSessionPromptAdapter({
    ctx: { llm: { prepareCall: async () => ({}), resolveModelInfo: async () => ({}) } },
  })
  assert.equal(typeof adapter?.build, 'function')
})

test('adapter streams text and returns a parsed patch', async () => {
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: JSON.stringify(PATCH).slice(0, 20) }
            yield { type: 'text-delta', text: JSON.stringify(PATCH).slice(20) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
  }
  const adapter = createSessionPromptAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  const patch = await adapter.build({
    assetSpec: { role: 'main-square', width: 100, height: 100 },
    productFacts: { productId: 'p1', facts: [], observedVisuals: [], uncertainties: [], forbiddenClaims: [] },
    categoryProfile: { categoryId: 'accessory' },
    provider: { id: 'comfyui', capabilities: {} },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
  }, {})
  assert.deepEqual(patch, PATCH)
})

test('adapter rejects a stream that never finishes', async () => {
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: '{"positivePrompt":"x"' }
          })()
        },
      }),
    },
  }
  const adapter = createSessionPromptAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  await assert.rejects(adapter.build({
    assetSpec: { role: 'main-square', width: 100, height: 100 },
    productFacts: { productId: 'p1', facts: [], observedVisuals: [], uncertainties: [], forbiddenClaims: [] },
    categoryProfile: { categoryId: 'accessory' },
    provider: { id: 'comfyui', capabilities: {} },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
  }, {}), /did not finish successfully/)
})
