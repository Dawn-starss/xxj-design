import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createSessionDetailPageReviewAdapter,
  parseDetailPageReview,
} from '../detail-page-review.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const PAGE_HASH = createHash('sha256').update(PNG).digest('hex')
const CONTENT_HASH = createHash('sha256').update('page-content').digest('hex')
const SECTION_CONTENT_HASH = createHash('sha256').update('section-content').digest('hex')
const SECTION_FACT_HASH = createHash('sha256').update('section-facts').digest('hex')
const PAGE = {
  productId: 'product-1',
  outputPath: '',
  outputHash: PAGE_HASH,
  contentHash: CONTENT_HASH,
  width: 800,
  height: 1200,
  platform: 'taobao',
  region: 'CN',
  language: 'zh-CN',
  layout: {
    margin: 48,
    gap: 24,
    titleFontSize: 64,
    bodyFontSize: 36,
    safeArea: { left: 48, top: 48, right: 752, bottom: 1152 },
  },
  sections: [{
    order: 1,
    assetId: 'detail-1',
    moduleId: 'product-detail',
    layoutId: 'detail-callout',
    top: 48,
    height: 500,
    contentHash: SECTION_CONTENT_HASH,
    factHash: SECTION_FACT_HASH,
    facts: [{ key: 'material', value: '银色金属', source: 'user', evidenceRefs: ['answer:q-material'] }],
    image: {
      fit: 'contain',
      sourceWidth: 800,
      sourceHeight: 800,
      renderedWidth: 400,
      renderedHeight: 400,
      left: 100,
      top: 80,
      slot: { x: 100, y: 80, width: 400, height: 400 },
      crop: null,
    },
  }],
}
const STATE = {
  taskId: 'task-1',
  requirements: { authorization: { privacyAcknowledged: true } },
  productionRun: { productAnalyses: [{
    productId: 'product-1',
    facts: [
      { key: 'material', value: '银色金属', source: 'user', confidence: 'high', requiresUserConfirmation: false },
      { key: 'size', value: '约 6 cm', source: 'inferred', confidence: 'low', requiresUserConfirmation: true },
    ],
  }] },
}

function harness(output = { verdict: 'clear', findings: [] }, options = {}) {
  const calls = { prepared: [], streams: [], saved: [] }
  const prepared = {
    ...(options.preparedModalities ? { inputModalities: options.preparedModalities } : {}),
    async stream(request) {
      calls.streams.push(request)
      return (async function * () {
        yield { type: 'text-delta', text: typeof output === 'string' ? output : JSON.stringify(output) }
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
        return { attachmentId: 'page-attachment' }
      },
    },
  }
  const agent = { model: { current: async () => ({ provider: 'test-provider', model: 'test-model' }) }, sessionId: 'session-1' }
  return { adapter: createSessionDetailPageReviewAdapter({ ctx, agent }), calls }
}

async function pageFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-detail-page-review-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'page.png')
  writeFileSync(path, PNG)
  return { ...PAGE, outputPath: path }
}

test('parseDetailPageReview accepts only a clear empty report or bounded findings', () => {
  assert.deepEqual(parseDetailPageReview('{"verdict":"clear","findings":[]}'), { verdict: 'clear', findings: [] })
  assert.deepEqual(parseDetailPageReview(JSON.stringify({
    verdict: 'issues', findings: [{ severity: 'warning', finding: '有一段文字字号偏小' }],
  })), { verdict: 'issues', findings: [{ severity: 'warning', message: '有一段文字字号偏小' }] })
})

test('parseDetailPageReview accepts optional sectionId/region locators while staying compatible with old findings', () => {
  assert.deepEqual(parseDetailPageReview(JSON.stringify({
    verdict: 'issues',
    findings: [{ severity: 'warning', finding: '文字压到商品', sectionId: 'detail-1', region: 'top' }],
  })), {
    verdict: 'issues',
    findings: [{ severity: 'warning', message: '文字压到商品', sectionId: 'detail-1', region: 'top' }],
  })
  assert.deepEqual(parseDetailPageReview(JSON.stringify({
    verdict: 'issues',
    findings: [{ severity: 'error', finding: '商品被裁切', region: 'bottom' }],
  })), {
    verdict: 'issues',
    findings: [{ severity: 'error', message: '商品被裁切', region: 'bottom' }],
  })
  for (const finding of [
    { severity: 'warning', finding: '问题', sectionId: '' },
    { severity: 'warning', finding: '问题', region: 12 },
    { severity: 'warning', finding: '问题', sectionId: 'x'.repeat(161) },
    { severity: 'warning', finding: '问题', sectionId: 'detail-1', extra: 'forged' },
  ]) {
    assert.throws(() => parseDetailPageReview(JSON.stringify({ verdict: 'issues', findings: [finding] })), /finding is invalid/)
  }
})

test('parseDetailPageReview rejects identity injection, extra fields and contradictory verdicts', () => {
  assert.throws(() => parseDetailPageReview('{"verdict":"clear","findings":[],"pageHash":"forged"}'), /unexpected object shape/)
  assert.throws(() => parseDetailPageReview('{"verdict":"clear","findings":[{"severity":"warning","finding":"问题"}]}'), /conflicts/)
  assert.throws(() => parseDetailPageReview('{"verdict":"issues","findings":[{"severity":"error","finding":"问题","productId":"other"}]}'), /finding is invalid/)
  assert.throws(() => parseDetailPageReview('```json\n{"verdict":"clear","findings":[]}\n```'), /one JSON object/)
})

test('adapter attaches the exact frozen page and host-binds the returned product/hash', async (t) => {
  const page = await pageFixture(t)
  const { adapter, calls } = harness()
  const report = await adapter.review({ state: STATE, page })
  assert.deepEqual({ productId: report.productId, pageHash: report.pageHash, status: report.status, reviewer: report.reviewer }, {
    productId: page.productId, pageHash: PAGE_HASH, status: 'passed', reviewer: 'vision-ai',
  })
  assert.deepEqual(calls.saved[0].data, PNG)
  assert.equal(calls.saved[0].mediaType, 'image/png')
  assert.equal(calls.streams.length, 1)
  assert.match(calls.streams[0].messages[0].content[0].text, /task-1/)
  assert.match(calls.streams[0].messages[0].content[0].text, /银色金属/)
  assert.doesNotMatch(calls.streams[0].messages[0].content[0].text, /约 6 cm/)
  const requestText = calls.streams[0].messages[0].content[0].text
  assert.match(requestText, new RegExp('页面内容哈希：' + CONTENT_HASH))
  assert.match(requestText, /页面版式参数：margin=48；gap=24；titleFontSize=64；bodyFontSize=36；safeArea=\(left=48,top=48,right=752,bottom=1152\)/)
  assert.match(requestText, /sectionId=detail-1；模块=product-detail；版式=detail-callout；几何 top=48 height=500；内容哈希=/)
  assert.match(requestText, new RegExp(SECTION_CONTENT_HASH))
  assert.match(requestText, /来源：user；证据：answer:q-material/)
  assert.match(requestText, /图片几何：fit=contain；slot=\(x=100,y=80,width=400,height=400\)/)
  assert.match(requestText, /rendered=400×400@100,80/)
})

test('adapter carries every confirmed fact without silently truncating at 30', async (t) => {
  const page = await pageFixture(t)
  const manyFacts = Array.from({ length: 45 }, (_, index) => ({
    key: 'fact-' + index,
    value: 'value-' + index,
    source: 'user',
    confidence: 'high',
    requiresUserConfirmation: false,
    evidenceRefs: ['answer:q-' + index],
  }))
  const state = {
    ...STATE,
    productionRun: { productAnalyses: [{ productId: 'product-1', facts: manyFacts }] },
  }
  const { adapter, calls } = harness()
  await adapter.review({ state, page })
  const requestText = calls.streams[0].messages[0].content[0].text
  assert.match(requestText, /fact-0：value-0/)
  assert.match(requestText, /fact-30：value-30/)
  assert.match(requestText, /fact-44：value-44/)
  assert.match(requestText, /来源：user；证据：answer:q-44/)
})

test('adapter maps optional finding locators into host-safe issues and keeps vision reviewer', async (t) => {
  const page = await pageFixture(t)
  const located = harness({
    verdict: 'issues',
    findings: [{ severity: 'warning', finding: '文字压到商品', sectionId: 'detail-1', region: 'top' }],
  })
  const report = await located.adapter.review({ state: STATE, page })
  assert.equal(report.status, 'needs-human')
  assert.equal(report.reviewer, 'vision-ai')
  assert.equal(report.issues[0].assetId, 'detail-1')
  assert.match(report.issues[0].message, /\[sectionId=detail-1; region=top\] 文字压到商品/)
})

test('adapter rejects page evidence without content hash or sections', async (t) => {
  const page = await pageFixture(t)
  const { adapter } = harness()
  await assert.rejects(adapter.review({ state: STATE, page: { ...page, contentHash: undefined } }), /frozen page evidence/)
  await assert.rejects(adapter.review({ state: STATE, page: { ...page, sections: [] } }), /frozen page evidence/)
})

test('adapter never passes findings and fails closed without authorization or image modality', async (t) => {
  const page = await pageFixture(t)
  const issues = harness({ verdict: 'issues', findings: [{ severity: 'error', finding: '商品边缘被裁切' }] })
  const report = await issues.adapter.review({ state: STATE, page })
  assert.equal(report.status, 'needs-human')
  assert.equal(report.issues[0].severity, 'error')

  const unauthorized = harness()
  await assert.rejects(unauthorized.adapter.review({ state: { ...STATE, requirements: { authorization: { privacyAcknowledged: false } } }, page }), /acknowledged image-processing choice/)
  assert.equal(unauthorized.calls.streams.length, 0)

  const textOnly = harness(undefined, { modalities: ['text'] })
  await assert.rejects(textOnly.adapter.review({ state: STATE, page }), /does not support image input/)
  assert.equal(textOnly.calls.saved.length, 0)
})

test('adapter rejects findings that name a section absent from the frozen page', async (t) => {
  const page = await pageFixture(t)
  const { adapter } = harness({
    verdict: 'issues',
    findings: [{ severity: 'error', finding: '文字重叠', sectionId: 'other-task-section' }],
  })
  await assert.rejects(adapter.review({ state: STATE, page }), /unknown sectionId/)
})

test('adapter rejects oversized evidence before preparing or attaching the page', async (t) => {
  const page = await pageFixture(t)
  const { adapter, calls } = harness()
  const oversizedPage = {
    ...page,
    sections: [{ ...page.sections[0], facts: [{ key: 'material', value: '完整事实'.repeat(24000), source: 'user' }] }],
  }
  await assert.rejects(adapter.review({ state: STATE, page: oversizedPage }), /256 KiB limit without truncation/)
  assert.equal(calls.prepared.length, 0)
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.streams.length, 0)
})

test('adapter refuses page bytes whose hash differs from frozen evidence', async (t) => {
  const page = await pageFixture(t)
  const modifiedPng = Buffer.from(PNG)
  modifiedPng[20] ^= 1
  writeFileSync(page.outputPath, modifiedPng)
  const { adapter } = harness()
  await assert.rejects(adapter.review({ state: STATE, page }), /hash does not match/)
})
