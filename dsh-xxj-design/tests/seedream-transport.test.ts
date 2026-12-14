import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import type { GenerationRequest, StructuredPrompt } from '../src/core/types.ts'
import { ProviderGenerationError } from '../src/providers/generationError.ts'
import {
  isSeedream4Model,
  renderSeedreamPrompt,
  requestSeedreamImageSize,
  SEEDREAM_MAX_PIXELS,
  SEEDREAM_MIN_PIXELS,
  SeedreamImagesTransport,
} from '../src/providers/seedreamTransport.ts'

function prompt(): StructuredPrompt {
  return {
    positivePrompt: '',
    negativePrompt: '',
    subjectLocks: ['珍珠手链', '金色链节', '数量不变'],
    sceneBrief: '明亮温暖的米色亚麻桌面，柔和自然窗光，真实接触阴影',
    lightingBrief: '保持参考图光照方向',
    compositionBrief: '商品完整居中，背景简洁',
    colorBrief: '温暖米色与奶油色，不改变商品颜色',
    controlHints: [],
    textExclusion: ['文字', '水印', '标志'],
    uncertaintyFlags: [],
    workflowRoute: 'cloud-explore',
    confidence: 1,
    reasoningSummary: 'Seedream 4.0 controlled enhancement',
  }
}

function request(sourcePath: string): GenerationRequest {
  return {
    idempotencyKey: 'seedream-contract-1',
    assetSpec: {
      id: 'asset-seedream', kind: 'main', role: 'main-square', salesTask: 'enhancement',
      width: 100, height: 100, sourceImageId: 'source', requiredFacts: [], priority: 1,
    },
    sourceImages: [sourcePath],
    prompt: prompt(),
    providerId: 'seedream',
    budget: { allowCloud: true, maxCloudCalls: 1, maxTotalCalls: 1 },
    privacy: { allowUpload: true },
  }
}

async function makeSource(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'seedream-source-'))
  const path = join(directory, 'source.png')
  await sharp({ create: { width: 800, height: 800, channels: 3, background: '#c8a97e' } }).png().toFile(path)
  return path
}

test('Seedream 4.0 model detection and requested size obey documented pixel bounds', () => {
  assert.equal(isSeedream4Model('volcengine/doubao-seedream-4-0-20260415'), true)
  assert.equal(isSeedream4Model('seedream-4'), true)
  assert.equal(isSeedream4Model('seedream-3.0'), false)
  for (const [width, height] of [[100, 100], [800, 800], [750, 1000], [1440, 1920], [1000, 16], [16, 1000], [8192, 8192]] as Array<[number, number]>)  {
    const size = requestSeedreamImageSize(width, height)
    const [requestedWidth, requestedHeight] = size.split('x').map(Number) as [number, number]
    assert.equal(requestedWidth % 8, 0)
    assert.equal(requestedHeight % 8, 0)
    const pixels = requestedWidth * requestedHeight
    assert.ok(pixels >= SEEDREAM_MIN_PIXELS && pixels <= SEEDREAM_MAX_PIXELS, size + ' pixels=' + pixels)
    assert.ok(requestedWidth / requestedHeight >= 1 / 16 && requestedWidth / requestedHeight <= 16)
  }
  assert.equal(requestSeedreamImageSize(800, 800), '1016x1016')
})

test('Seedream prompt is concise and explicitly preserves the referenced product', () => {
  const rendered = renderSeedreamPrompt(prompt(), '珍珠手链')
  assert.ok(rendered.length <= 300)
  assert.match(rendered, /严格保留参考图中商品的真实外形、配色、材质、结构与数量/)
  assert.match(rendered, /只调整背景、构图与光影，商品本身保持不变/)
  assert.match(rendered, /珍珠手链/)
  assert.match(rendered, /米色亚麻桌面/)
  assert.doesNotMatch(rendered, /output_format/)
})

test('Seedream prompt compacts long orchestration fields without losing the fidelity boundary', () => {
  const longPrompt = { ...prompt(), sceneBrief: '场景'.repeat(200), lightingBrief: '光照'.repeat(200), compositionBrief: '构图'.repeat(200), colorBrief: '色彩'.repeat(200), subjectLocks: ['锁'.repeat(80), '珍珠手链'] }
  const rendered = renderSeedreamPrompt(longPrompt, '很长的商品主体名称'.repeat(20))
  assert.ok(rendered.length <= 300)
  assert.match(rendered, /严格保留参考图中商品的真实外形、配色、材质、结构与数量/)
  assert.match(rendered, /只调整背景、构图与光影，商品本身保持不变/)
  assert.match(rendered, /不要添加或改写商品，不要添加文字、水印或标志/)
})

test('Seedream transport sends only 4.0-supported fields and saves the returned image', async () => {
  const sourcePath = await makeSource()
  const outputDirectory = await mkdtemp(join(tmpdir(), 'seedream-output-'))
  const returnedPng = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#f2e8d5' } }).png().toBuffer()
  let captured: Record<string, unknown> | undefined
  let capturedUrl = ''
  let capturedHeaders: Headers | undefined
  const transport = new SeedreamImagesTransport({
    baseUrl: 'http://127.0.0.1:3425/v1/',
    apiKey: 'test-secret-not-for-report',
    model: 'volcengine/doubao-seedream-4-0-20260415',
    outputDirectory,
    fetchImpl: async (input, init) => {
      capturedUrl = String(input)
      capturedHeaders = new Headers(init?.headers)
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({ data: [{ b64_json: returnedPng.toString('base64') }], usage: { total_tokens: 123 } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    },
  })
  try {
    const result = await transport.generate(request(sourcePath), {})
    assert.equal(capturedUrl, 'http://127.0.0.1:3425/v1/images/generations')
    assert.equal(capturedHeaders?.get('authorization'), 'Bearer test-secret-not-for-report')
    assert.deepEqual(Object.keys(captured ?? {}).sort(), ['image', 'model', 'prompt', 'response_format', 'sequential_image_generation', 'size', 'watermark'])
    assert.equal(captured?.model, 'volcengine/doubao-seedream-4-0-20260415')
    assert.equal(captured?.response_format, 'b64_json')
    assert.equal(captured?.watermark, false)
    assert.equal(captured?.sequential_image_generation, 'disabled')
    assert.equal(captured?.size, '1016x1016')
    assert.equal('output_format' in (captured ?? {}), false)
    assert.ok(String(captured?.image).startsWith('data:image/png;base64,'))
    assert.equal(result.outputPaths.length, 1)
    assert.equal(result.usage.cloudCalls, 0)
    assert.equal(result.usage.tokens, 123)
    assert.equal(result.provenance.promptVersion, 'seedream-4.0-natural-language-v1')
    const outputMetadata = await sharp(result.outputPaths[0]!).metadata()
    assert.equal(outputMetadata.format, 'png')
    assert.equal(outputMetadata.width, 100)
    assert.equal(outputMetadata.height, 100)
    assert.ok(result.warnings.includes('Seedream output resized to the requested asset dimensions'))
    assert.doesNotMatch(JSON.stringify(result), /test-secret-not-for-report/)
  } finally {
    await rm(outputDirectory, { recursive: true, force: true })
    await rm(sourcePath, { force: true })
    await rm(dirname(sourcePath), { recursive: true, force: true })
  }
})

test('Seedream transport reports pre-request validation failures without a cloud call', async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'seedream-validation-'))
  let calls = 0
  const transport = new SeedreamImagesTransport({
    baseUrl: 'https://api.example/v1', apiKey: 'mock-only', model: 'seedream-4.0', outputDirectory,
    fetchImpl: async () => { calls += 1; return new Response('{}', { status: 200 }) },
  })
  try {
    await assert.rejects(transport.generate(request('missing-source.png'), {}), (error: unknown) => {
      assert.ok(error instanceof ProviderGenerationError)
      assert.deepEqual(error.usage, { attempts: 0, cloudCalls: 0, retry: false })
      return true
    })
    assert.equal(calls, 0)
  } finally {
    await rm(outputDirectory, { recursive: true, force: true })
  }
})

test('Seedream transport rejects unsupported models and wraps HTTP failures without retrying', async () => {
  assert.throws(() => new SeedreamImagesTransport({
    baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'secret', model: 'seedream-3.0', outputDirectory: tmpdir(),
  }), /Seedream 4.0/)
  const sourcePath = await makeSource()
  const outputDirectory = await mkdtemp(join(tmpdir(), 'seedream-error-'))
  let calls = 0
  const transport = new SeedreamImagesTransport({
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: 'secret',
    model: 'volcengine/doubao-seedream-4-0-20260415',
    outputDirectory,
    fetchImpl: async () => {
      calls += 1
      return new Response(JSON.stringify({ error: { message: 'unsupported output_format' } }), { status: 400 })
    },
  })
  try {
    await assert.rejects(transport.generate(request(sourcePath), {}), (error: unknown) => {
      assert.ok(error instanceof ProviderGenerationError)
      assert.deepEqual(error.usage, { attempts: 1, cloudCalls: 1, retry: false })
      assert.match(error.message, /Seedream image generation failed \(HTTP 400\)/)
      assert.match(error.message, /unsupported output_format/)
      assert.doesNotMatch(error.message, /secret/)
      return true
    })
    assert.equal(calls, 1)
  } finally {
    await rm(outputDirectory, { recursive: true, force: true })
    await rm(sourcePath, { force: true })
    await rm(dirname(sourcePath), { recursive: true, force: true })
  }
})

test('Seedream transport rejects empty and multi-image responses', async () => {
  const sourcePath = await makeSource()
  const outputDirectory = await mkdtemp(join(tmpdir(), 'seedream-response-'))
  try {
    for (const payload of [{}, { data: [] }, { data: [{}, {}] }]) {
      const transport = new SeedreamImagesTransport({
        baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'secret', model: 'seedream-4.0', outputDirectory,
        fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }),
      })
      await assert.rejects(transport.generate(request(sourcePath), {}), ProviderGenerationError)
    }
  } finally {
    await rm(outputDirectory, { recursive: true, force: true })
    await rm(sourcePath, { force: true })
    await rm(dirname(sourcePath), { recursive: true, force: true })
  }
})

test('Seedream URL downloads enforce HTTPS, trusted hosts, redirects, size, and image MIME', async () => {
  const sourcePath = await makeSource()
  const outputDirectory = await mkdtemp(join(tmpdir(), 'seedream-url-boundaries-'))
  const returnedPng = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#f2e8d5' } }).png().toBuffer()
  const baseUrl = 'https://api.example/v1'
  const model = 'seedream-4.0'
  const invoke = async (options: {
    imageUrl: string
    allowedDownloadHosts?: string[]
    maxDownloadBytes?: number
    downloadResponse?: Response
    redirectTo?: string
  }) => {
    const seen: Array<{ url: string; redirect: RequestRedirect | undefined }> = []
    const transport = new SeedreamImagesTransport({
      baseUrl, apiKey: 'mock-only', model, outputDirectory,
      ...(options.allowedDownloadHosts ? { allowedDownloadHosts: options.allowedDownloadHosts } : {}),
      ...(options.maxDownloadBytes !== undefined ? { maxDownloadBytes: options.maxDownloadBytes } : {}),
      fetchImpl: async (input, init) => {
        const url = String(input)
        seen.push({ url, redirect: init?.redirect })
        if (url === baseUrl + '/images/generations') {
          return new Response(JSON.stringify({ data: [{ url: options.imageUrl }] }), { status: 200 })
        }
        if (options.redirectTo && url === options.imageUrl) {
          return new Response(null, { status: 302, headers: { location: options.redirectTo } })
        }
        return options.downloadResponse ?? new Response(returnedPng, {
          status: 200, headers: { 'content-type': 'image/png', 'content-length': String(returnedPng.length) },
        })
      },
    })
    const result = await transport.generate(request(sourcePath), {})
    return { result, seen }
  }
  try {
    for (const imageUrl of [
      'http://api.example/image.png',
      'https://untrusted.example/image.png',
      'https://127.0.0.1/image.png',
      'https://[::1]/image.png',
      'https://[fd00::1]/image.png',
      'https://[::ffff:7f00:1]/image.png',
      'https://169.254.169.254/image.png',
    ]) {
      await assert.rejects(invoke({ imageUrl }), ProviderGenerationError, imageUrl)
    }
    await assert.rejects(invoke({
      imageUrl: 'https://cdn.example/start',
      allowedDownloadHosts: ['cdn.example'],
      redirectTo: 'https://untrusted.example/image.png',
    }), ProviderGenerationError)
    await assert.rejects(invoke({
      imageUrl: 'https://api.example/large.png',
      maxDownloadBytes: returnedPng.length - 1,
    }), ProviderGenerationError)
    const oversizedBase64 = new SeedreamImagesTransport({
      baseUrl, apiKey: 'mock-only', model, outputDirectory, maxDownloadBytes: returnedPng.length - 1,
      fetchImpl: async () => new Response(JSON.stringify({ data: [{ b64_json: returnedPng.toString('base64') }] }), { status: 200 }),
    })
    await assert.rejects(oversizedBase64.generate(request(sourcePath), {}), ProviderGenerationError)
    await assert.rejects(invoke({
      imageUrl: 'https://api.example/wrong-mime',
      downloadResponse: new Response(returnedPng, { status: 200, headers: { 'content-type': 'text/html' } }),
    }), ProviderGenerationError)
    await assert.rejects(invoke({
      imageUrl: 'https://api.example/mismatched-mime',
      downloadResponse: new Response(returnedPng, { status: 200, headers: { 'content-type': 'image/jpeg' } }),
    }), ProviderGenerationError)
    const valid = await invoke({
      imageUrl: 'https://cdn.example/start',
      allowedDownloadHosts: ['cdn.example', 'images.example'],
      redirectTo: 'https://images.example/final.png',
    })
    assert.equal(valid.result.outputPaths.length, 1)
    assert.deepEqual(valid.seen.map((item) => item.url), [
      baseUrl + '/images/generations',
      'https://cdn.example/start',
      'https://images.example/final.png',
    ])
    assert.deepEqual(valid.seen.slice(1).map((item) => item.redirect), ['manual', 'manual'])
  } finally {
    await rm(outputDirectory, { recursive: true, force: true })
    await rm(sourcePath, { force: true })
    await rm(dirname(sourcePath), { recursive: true, force: true })
  }
})
