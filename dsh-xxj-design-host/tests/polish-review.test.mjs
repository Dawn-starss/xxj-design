import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildPolishReviewRequest,
  createSessionPolishReviewAdapter,
  parsePolishReview,
} from '../polish-review.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const FINDINGS = {
  findings: [{ assetId: 'asset-1', issue: '商品边缘被背景吃掉', instruction: 'keep the product edge sharp and fully visible' }],
}
const INPUT = {
  asset: { assetId: 'asset-1', path: '', hash: createHash('sha256').update(PNG).digest('hex') },
  assetSpec: { role: 'main-square', salesTask: '首图识别', width: 800, height: 800 },
  facts: {
    productId: 'product-1',
    facts: [
      { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high', requiresUserConfirmation: false },
      { key: 'size', value: '约 6 cm', source: 'inferred', confidence: 'low', requiresUserConfirmation: true },
    ],
  },
  direction: { name: 'AI 清晰编辑', narrative: '中性浅色与稳定留白突出商品本体' },
}

function harness(output = FINDINGS, options = {}) {
  const calls = { prepared: [], streams: [], saved: [] }
  const prepared = {
    ...(options.preparedModalities ? { inputModalities: options.preparedModalities } : {}),
    async stream(request) {
      calls.streams.push(request)
      return (async function * () {
        yield { type: 'text-delta', text: JSON.stringify(output) }
        yield { type: 'finish', reason: { kind: options.finish ?? 'stop' } }
      })()
    },
  }
  const ctx = {
    llm: {
      async resolveModelInfo() {
        return { inputModalities: options.modalities ?? ['text', 'image'] }
      },
      async prepareCall(config) {
        calls.prepared.push(config)
        return prepared
      },
    },
    attachments: {
      async saveImage(image) {
        calls.saved.push(image)
        return { attachmentId: 'polish-attachment' }
      },
    },
  }
  const agent = { model: { current: async () => ({ provider: 'test-provider', model: 'test-model' }) }, sessionId: 'session-1' }
  return { adapter: createSessionPolishReviewAdapter({ ctx, agent }), calls }
}

test('parsePolishReview accepts bare, fenced and embedded JSON and allows an empty result', () => {
  assert.deepEqual(parsePolishReview(JSON.stringify(FINDINGS), ['asset-1']), FINDINGS.findings)
  assert.deepEqual(parsePolishReview('```json\n' + JSON.stringify(FINDINGS) + '\n```', ['asset-1']), FINDINGS.findings)
  assert.deepEqual(parsePolishReview('结果：' + JSON.stringify(FINDINGS), ['asset-1']), FINDINGS.findings)
  assert.deepEqual(parsePolishReview('{"findings":[]}', ['asset-1']), [])
})

test('parsePolishReview fails closed on unknown assets, duplicates and too many findings', () => {
  assert.throws(() => parsePolishReview(JSON.stringify({ findings: [{ ...FINDINGS.findings[0], assetId: 'other' }] }), ['asset-1']), /unknown asset/)
  assert.throws(() => parsePolishReview(JSON.stringify({ findings: [FINDINGS.findings[0], FINDINGS.findings[0]] }), ['asset-1']), /distinct/)
  assert.throws(() => parsePolishReview(JSON.stringify({ findings: [1, 2, 3, 4].map(() => FINDINGS.findings[0]) }), ['asset-1']), /at most three/)
  assert.throws(() => parsePolishReview('{"findings":[{"assetId":"asset-1","issue":"","instruction":"x"}]}', ['asset-1']), /non-empty/)
  assert.throws(() => parsePolishReview('no json', ['asset-1']), /did not contain/)
})

test('buildPolishReviewRequest uses confirmed facts and the selected direction only', () => {
  const request = buildPolishReviewRequest(INPUT)
  assert.match(request, /asset-1/)
  assert.match(request, /布面与金属配件/)
  assert.match(request, /AI 清晰编辑/)
  assert.doesNotMatch(request, /约 6 cm/)
  assert.match(request, /请只输出 JSON/)
})

test('adapter is absent without a vision model and returns parsed findings with one', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-polish-review-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'asset-1.png')
  writeFileSync(path, PNG)
  const input = { ...INPUT, asset: { ...INPUT.asset, path } }
  assert.equal(createSessionPolishReviewAdapter({ ctx: {} }), undefined)
  const { adapter, calls } = harness()
  const result = await adapter.build(input, {})
  assert.deepEqual(result, { findings: FINDINGS.findings })
  assert.equal(calls.saved.length, 1)
  assert.equal(calls.saved[0].mediaType, 'image/png')
  assert.equal(calls.streams.length, 1)
})

test('adapter rejects text-only models and unfinished streams', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-polish-review-negative-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'asset-1.png')
  writeFileSync(path, PNG)
  const input = { ...INPUT, asset: { ...INPUT.asset, path } }
  const textOnly = harness(FINDINGS, { modalities: ['text'] })
  await assert.rejects(textOnly.adapter.build(input, {}), /does not support image input/)
  const unfinished = harness(FINDINGS, { finish: 'length' })
  await assert.rejects(unfinished.adapter.build(input, {}), /did not finish successfully/)
})
