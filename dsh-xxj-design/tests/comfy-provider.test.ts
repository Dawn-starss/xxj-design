import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import sharp from 'sharp'
import { sha256 } from '../src/core/hash.ts'
import type { GenerationRequest } from '../src/core/types.ts'
import { ComfyProvider } from '../src/providers/comfyProvider.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { resolveModelProfileForCheckpoint } from '../src/providers/modelProfiles.ts'

async function fixture(directory: string): Promise<{ sourcePath: string; scene: Buffer }> {
  const sourcePath = join(directory, 'product.png')
  const scene = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#336699' } }).png().toBuffer()
  await sharp({ create: { width: 24, height: 24, channels: 3, background: '#eeeeee' } }).png().toFile(sourcePath)
  return { sourcePath, scene }
}

function request(sourcePath: string): GenerationRequest {
  return {
    idempotencyKey: 'comfy-request-1',
    assetSpec: {
      id: 'asset_1', kind: 'main', role: 'main-square', salesTask: '识别商品',
      width: 96, height: 64, sourceImageId: 'img_1', headline: '本地标题', subline: '本地副标题',
      requiredFacts: ['color'], priority: 1,
    },
    sourceImages: [sourcePath],
    prompt: {
      positivePrompt: '保留商品；用户文案：本地标题；副文案：本地副标题。干净摄影台',
      negativePrompt: '不要重绘商品',
      subjectLocks: ['商品本体不变'], sceneBrief: '摄影台', lightingBrief: '柔光',
      compositionBrief: '居中', colorBrief: '浅色', controlHints: ['local-only'],
      textExclusion: ['价格'], uncertaintyFlags: [], workflowRoute: 'comfyui-img2img',
      confidence: 0.9, reasoningSummary: 'ComfyUI 场景生成，文字本地叠加',
    },
    providerId: 'comfyui', seed: 17,
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
    privacy: { allowUpload: false },
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

test('ComfyProvider exposes local single-image capabilities and checks system_stats', async () => {
  const calls: string[] = []
  const fetchImpl = (async (input) => {
    calls.push(String(input))
    return json({ system: { os_version: 'test' } })
  }) as typeof fetch
  const provider = new ComfyProvider({ outputDir: 'unused', fetchImpl })
  assert.equal(provider.id, 'comfyui')
  assert.equal(provider.capabilities.localOnly, true)
  assert.equal(provider.capabilities.textRendering, false)
  assert.equal(provider.capabilities.maxBatch, 1)
  assert.equal(provider.capabilities.imageToImage, true)
  assert.equal(provider.getCallCount(), 0)
  assert.deepEqual(await provider.healthcheck(), { ok: true, detail: 'ComfyUI local system_stats reachable' })
  assert.deepEqual(calls, ['http://127.0.0.1:8188/system_stats'])
  const failed = new ComfyProvider({ outputDir: 'unused', fetchImpl: (async () => json({ error: 'offline' }, 503)) as typeof fetch })
  const health = await failed.healthcheck()
  assert.equal(health.ok, false)
  assert.match(health.detail ?? '', /HTTP 503/)
})

test('ComfyProvider uploads, queues, polls, downloads, and composites text locally', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-provider-'))
  try {
    const { sourcePath, scene } = await fixture(directory)
    const calls: Array<{ url: URL; method: string; body: BodyInit | null | undefined }> = []
    let historyCalls = 0
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      calls.push({ url, method, body: init?.body })
      if (url.pathname === '/upload/image') return json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/prompt') return json({ prompt_id: 'prompt-1' })
      if (url.pathname === '/history/prompt-1') {
        historyCalls += 1
        if (historyCalls === 1) return json({})
        return json({ 'prompt-1': { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'scene.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.pathname === '/view') return new Response(new Blob([new Uint8Array(scene)]), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }) as typeof fetch
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl, pollIntervalMs: 1 })
    const result = await provider.generate(request(sourcePath), { now: () => new Date('2026-12-01T00:00:00.000Z') })
    assert.equal(historyCalls, 2)
    assert.deepEqual(calls.map((call) => call.method + ' ' + call.url.pathname), [
      'POST /upload/image', 'POST /prompt', 'GET /history/prompt-1', 'GET /history/prompt-1', 'GET /view',
    ])
    const form = calls[0]!.body as FormData
    assert.equal(form.get('type'), 'input')
    assert.equal(form.get('overwrite'), 'true')
    const uploaded = form.get('image') as File
    assert.equal(uploaded.name, 'product.png')
    assert.deepEqual(Buffer.from(await uploaded.arrayBuffer()), await readFile(sourcePath))
    const queued = JSON.parse(String(calls[1]!.body)) as { prompt: Record<string, { inputs: Record<string, unknown> }> }
    assert.equal(queued.prompt['1']!.inputs.image, 'products/uploaded.png')
    assert.equal(queued.prompt['4']!.inputs.width, 96)
    assert.equal(queued.prompt['4']!.inputs.height, 64)
    assert.equal(queued.prompt['5']!.inputs.seed, 17)
    assert.doesNotMatch(String(queued.prompt['2']!.inputs.text), /本地标题|本地副标题/)
    assert.match(String(queued.prompt['3']!.inputs.text), /text/)
    assert.equal(calls[4]!.url.searchParams.get('filename'), 'scene.png')
    assert.equal(result.providerId, 'comfyui')
    assert.equal(result.workflowId, 'product-fidelity-v1')
    assert.deepEqual(result.usage, { attempts: 1, successes: 1, cloudCalls: 0 })
    assert.equal(result.seed, 17)
    assert.match(result.warnings.join(' '), /本地 Sharp 后处理/)
    assert.deepEqual(result.provenance.inputHashes, [sha256(await readFile(sourcePath))])
    assert.equal(result.provenance.createdAt, '2026-12-01T00:00:00.000Z')
    assert.equal(provider.getCallCount(), 1)
    assert.deepEqual(await readdir(join(directory, 'assets')), ['asset_1.png'], 'successful postprocessing must leave only the published asset')
    assert.equal(result.outputPaths[0], join(directory, 'assets', 'asset_1.png'))
    assert.ok((await stat(result.outputPaths[0]!)).size > 0)
    const metadata = await sharp(result.outputPaths[0]!).metadata()
    assert.equal(metadata.width, 96)
    assert.equal(metadata.height, 64)
    const { data } = await sharp(result.outputPaths[0]!).extract({ left: 10, top: 10, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true })
    assert.ok(data[0]! > 200 && data[1]! > 200 && data[2]! > 200, 'local text overlay panel should be visible')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider removes attempt files when postprocessing fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-postprocess-failure-'))
  try {
    const { sourcePath } = await fixture(directory)
    const previousOutput = Buffer.from('previous-asset')
    await mkdir(join(directory, 'assets'), { recursive: true })
    await writeFile(join(directory, 'assets', 'asset_1.png'), previousOutput)
    let historyCalls = 0
    const fetchImpl = (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/prompt') return json({ prompt_id: 'prompt-failure' })
      if (url.pathname === '/history/prompt-failure') {
        historyCalls += 1
        if (historyCalls === 1) return json({})
        return json({ 'prompt-failure': { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'broken.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.pathname === '/view') return new Response(new Uint8Array(Buffer.from('not-a-png')), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }) as typeof fetch
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl, pollIntervalMs: 1 })
    await assert.rejects(provider.generate(request(sourcePath), {}), /unsupported|image|Input buffer/i)
    assert.deepEqual(await readdir(join(directory, 'assets')), ['asset_1.png'], 'failed postprocessing must restore the previous asset without attempt files')
    assert.deepEqual(await readFile(join(directory, 'assets', 'asset_1.png')), previousOutput)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider retains the previous asset backup when restoration fails', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-restore-failure-'))
  try {
    const { sourcePath } = await fixture(directory)
    const previousOutput = Buffer.from('previous-asset')
    const assetsDirectory = join(directory, 'assets')
    await mkdir(assetsDirectory, { recursive: true })
    await writeFile(join(assetsDirectory, 'asset_1.png'), previousOutput)
    let historyCalls = 0
    const fetchImpl = (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/prompt') return json({ prompt_id: 'prompt-restore-failure' })
      if (url.pathname === '/history/prompt-restore-failure') {
        historyCalls += 1
        if (historyCalls === 1) return json({})
        return json({ 'prompt-restore-failure': { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'broken.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.pathname === '/view') return new Response(new Uint8Array(Buffer.from('not-a-png')), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }) as typeof fetch
    const provider = new class extends ComfyProvider {
      protected onBeforeRestorePreviousAsset(): void { throw new Error('restore-failed') }
    }({ outputDir: directory, fetchImpl, pollIntervalMs: 1 })
    await assert.rejects(provider.generate(request(sourcePath), {}), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.match(error.message, /previous asset retained at/)
      return true
    })
    const entries = await readdir(assetsDirectory)
    assert.equal(entries.length, 1)
    assert.match(entries[0]!, /^\.asset_1-backup-/)
    assert.deepEqual(await readFile(join(assetsDirectory, entries[0]!, 'previous.png')), previousOutput)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider rejects invalid provider, cloud budget, multiple sources, and white backgrounds before fetch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-validation-'))
  try {
    const { sourcePath } = await fixture(directory)
    let fetchCalls = 0
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl: (async () => { fetchCalls += 1; return json({}) }) as typeof fetch })
    const cases: Array<(value: GenerationRequest) => void> = [
      (value) => { value.providerId = 'cloud' },
      (value) => { value.budget.allowCloud = true },
      (value) => { value.budget.maxCloudCalls = 1 },
      (value) => { value.sourceImages.push(sourcePath) },
      (value) => { value.assetSpec.role = 'white-background' },
    ]
    const messages = [/providerId=comfyui/, /local-only budget/, /local-only budget/, /exactly one source/, /white-background/]
    for (let index = 0; index < cases.length; index += 1) {
      const value = request(sourcePath)
      cases[index]!(value)
      await assert.rejects(provider.generate(value, {}), messages[index]!)
    }
    assert.equal(fetchCalls, 0)
    assert.equal(provider.getCallCount(), 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider rejects non-loopback base URLs and unsafe asset ids', async () => {
  assert.throws(() => new ComfyProvider({ outputDir: 'unused', baseUrl: 'https://api.example.com' }), /local-only/)
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-path-'))
  try {
    const { sourcePath } = await fixture(directory)
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl: (async () => json({})) as typeof fetch })
    const value = request(sourcePath)
    value.assetSpec.id = '../escape'
    await assert.rejects(provider.generate(value, {}), /safe filename/)
    assert.equal(provider.getCallCount(), 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider enforces request timeout and counts failed generation attempts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-request-timeout-'))
  try {
    const { sourcePath } = await fixture(directory)
    const provider = new ComfyProvider({
      outputDir: directory, requestTimeoutMs: 5,
      fetchImpl: (async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })) as typeof fetch,
    })
    await assert.rejects(provider.generate(request(sourcePath), {}), /request timed out/)
    assert.equal(provider.getCallCount(), 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider enforces poll timeout when history never completes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-poll-timeout-'))
  try {
    const { sourcePath } = await fixture(directory)
    let historyCalls = 0
    const fetchImpl = (async (input) => {
      const path = new URL(String(input)).pathname
      if (path === '/upload/image') return json({ name: 'uploaded.png' })
      if (path === '/prompt') return json({ prompt_id: 'pending' })
      if (path === '/history/pending') { historyCalls += 1; return json({}) }
      throw new Error('Unexpected route ' + path)
    }) as typeof fetch
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl, pollTimeoutMs: 10, pollIntervalMs: 1 })
    await assert.rejects(provider.generate(request(sourcePath), {}), /polling timed out/)
    assert.ok(historyCalls >= 1)
    assert.equal(provider.getCallCount(), 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider propagates context abort before and during network requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-abort-'))
  try {
    const { sourcePath } = await fixture(directory)
    const before = new AbortController()
    before.abort(new Error('stop-before'))
    let fetchCalls = 0
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl: (async () => { fetchCalls += 1; return json({}) }) as typeof fetch })
    await assert.rejects(provider.generate(request(sourcePath), { signal: before.signal }), /stop-before/)
    assert.equal(fetchCalls, 0)
    assert.equal(provider.getCallCount(), 0)

    const during = new AbortController()
    const abortingProvider = new ComfyProvider({
      outputDir: directory,
      fetchImpl: (async (_input, init) => new Promise<Response>((_resolve, reject) => {
        fetchCalls += 1
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        queueMicrotask(() => during.abort(new Error('stop-during')))
      })) as typeof fetch,
    })
    await assert.rejects(abortingProvider.generate(request(sourcePath), { signal: during.signal }), /stop-during/)
    assert.equal(fetchCalls, 1)
    assert.equal(abortingProvider.getCallCount(), 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

const sceneWorkflowPath = fileURLToPath(new URL('../workflows/comfyui/product-scene-variants-v2.json', import.meta.url))

function sceneRequest(sourcePath: string, assetId = 'asset_1'): GenerationRequest {
  const value = request(sourcePath)
  value.assetSpec.id = assetId
  value.assetSpec.role = 'scene'
  value.assetSpec.width = 160
  value.assetSpec.height = 120
  value.assetSpec.sceneVariant = {
    key: 'warm-linen-center',
    sceneId: 'warm-linen',
    sceneDirection: '暖色亚麻桌面的生活方式场景',
    lightingDirection: '左侧自然柔光',
    compositionId: 'center',
    compositionDirection: '商品居中，背景留白',
    productScale: 0.5,
    denoise: 0.8,
  }
  value.prompt.workflowRoute = 'comfyui-inpaint'
  return value
}

async function sceneFixture(directory: string): Promise<{ sourcePath: string; sourceMask: Buffer; generated: Buffer }> {
  const sourcePath = join(directory, 'scene-product.png')
  const product = await sharp({ create: { width: 80, height: 80, channels: 4, background: '#c43030' } })
    .composite([{ input: await sharp({ create: { width: 30, height: 30, channels: 4, background: '#ffffff' } }).png().toBuffer(), left: 25, top: 25 }])
    .png().toBuffer()
  await sharp({ create: { width: 200, height: 200, channels: 4, background: '#ffffff' } })
    .composite([{ input: product, left: 60, top: 60 }])
    .png().toFile(sourcePath)
  const sourceMask = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#000000' } })
    .composite([{ input: await sharp({ create: { width: 80, height: 80, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 60, top: 60 }])
    .png().toBuffer()
  const generated = await sharp({ create: { width: 160, height: 120, channels: 3, background: '#446688' } }).png().toBuffer()
  return { sourcePath, sourceMask, generated }
}

function sceneFetch(sourceMask: Buffer, generated: Buffer, options: { maskGate?: Promise<void>; onUpload?: (count: number) => void } = {}): {
  fetchImpl: typeof fetch
  counts: { uploads: number; maskPrompts: number; scenePrompts: number }
} {
  const counts = { uploads: 0, maskPrompts: 0, scenePrompts: 0 }
  const fetchImpl = (async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/upload/image') {
      counts.uploads += 1
      options.onUpload?.(counts.uploads)
      return json({ name: 'uploaded-' + counts.uploads + '.png', subfolder: 'scene', type: 'input' })
    }
    if (url.pathname === '/prompt') {
      const nodes = (JSON.parse(String(init?.body)) as { prompt: Record<string, { class_type?: string }> }).prompt
      if (nodes['2']?.class_type === 'RMBG') {
        counts.maskPrompts += 1
        if (options.maskGate) await options.maskGate
        return json({ prompt_id: 'mask-prompt' })
      }
      counts.scenePrompts += 1
      return json({ prompt_id: 'scene-prompt-' + counts.scenePrompts })
    }
    if (url.pathname === '/history/mask-prompt') {
      return json({ 'mask-prompt': { status: { status_str: 'success' }, outputs: { '3': { images: [{ filename: 'source-mask.png', subfolder: '', type: 'output' }] } } } })
    }
    if (url.pathname.startsWith('/history/scene-prompt-')) {
      const promptId = url.pathname.slice('/history/'.length)
      return json({ [promptId]: { status: { status_str: 'success' }, outputs: { '9': { images: [{ filename: 'generated.png', subfolder: '', type: 'output' }] } } } })
    }
    if (url.pathname === '/view') {
      const bytes = url.searchParams.get('filename') === 'source-mask.png' ? sourceMask : generated
      return new Response(new Blob([new Uint8Array(bytes)]), { headers: { 'content-type': 'image/png' } })
    }
    throw new Error('Unexpected route: ' + url.pathname)
  }) as typeof fetch
  return { fetchImpl, counts }
}

test('ComfyProvider shares an in-flight source mask across different assets', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-mask-inflight-'))
  try {
    const { sourcePath, sourceMask, generated } = await sceneFixture(directory)
    let releaseMask!: () => void
    const maskGate = new Promise<void>((resolve) => { releaseMask = resolve })
    const { fetchImpl, counts } = sceneFetch(sourceMask, generated, { maskGate })
    const provider = new ComfyProvider({ outputDir: directory, sceneWorkflowPath, fetchImpl, pollIntervalMs: 1 })
    const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 2_000
      while (!(await predicate())) {
        if (Date.now() >= deadline) throw new Error('timed out waiting for concurrent mask state')
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    }
    const firstPromise = provider.generate(sceneRequest(sourcePath, 'asset_1'), {})
    await waitFor(() => counts.maskPrompts === 1)
    const secondPromise = provider.generate(sceneRequest(sourcePath, 'asset_2'), {})
    await waitFor(() => provider.getCallCount() === 2)
    await waitFor(async () => (await readdir(join(directory, 'assets'))).length >= 4)
    await new Promise((resolve) => setTimeout(resolve, 10))
    releaseMask()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.equal(counts.maskPrompts, 1, 'concurrent identical inputs must share one RMBG prompt')
    assert.equal(counts.scenePrompts, 2)
    assert.equal(first.outputPaths[0], join(directory, 'assets', 'asset_1.png'))
    assert.equal(second.outputPaths[0], join(directory, 'assets', 'asset_2.png'))
    // Review quantifies shadow/edge/scale against the product layer and the pre-text
    // composite, so both references are retained beside each published scene asset.
    assert.deepEqual((await readdir(join(directory, 'assets'))).sort(), [
      'asset_1-composed.png',
      'asset_1-product-layer.png',
      'asset_1-source-mask.png',
      'asset_1.png',
      'asset_2-composed.png',
      'asset_2-product-layer.png',
      'asset_2.png',
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider cleans failed source-mask publication and retries without cache pollution', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-mask-publish-failure-'))
  try {
    const { sourcePath, sourceMask, generated } = await sceneFixture(directory)
    const assetsDirectory = join(directory, 'assets')
    const blockedMaskPath = join(assetsDirectory, 'asset_1-source-mask.png')
    await mkdir(blockedMaskPath, { recursive: true })
    const { fetchImpl, counts } = sceneFetch(sourceMask, generated)
    const provider = new ComfyProvider({ outputDir: directory, sceneWorkflowPath, fetchImpl, pollIntervalMs: 1 })
    await assert.rejects(provider.generate(sceneRequest(sourcePath), {}), /EISDIR|EPERM|ENOTEMPTY|directory/i)
    assert.deepEqual(await readdir(assetsDirectory), ['asset_1-source-mask.png'], 'failed publication must remove the temporary mask')
    assert.equal((await stat(blockedMaskPath)).isDirectory(), true)

    await rm(blockedMaskPath, { recursive: true, force: true })
    const result = await provider.generate(sceneRequest(sourcePath), {})
    assert.equal(counts.maskPrompts, 2, 'a failed mask computation must not populate the inputHash cache')
    assert.equal(provider.getCallCount(), 4)
    assert.equal(result.outputPaths[0], join(assetsDirectory, 'asset_1.png'))
    assert.deepEqual((await readdir(assetsDirectory)).sort(), [
      'asset_1-composed.png',
      'asset_1-product-layer.png',
      'asset_1-source-mask.png',
      'asset_1.png',
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider serializes concurrent generation for the same resolved asset path', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-asset-serialization-'))
  try {
    const { sourcePath, scene } = await fixture(directory)
    const assetsDirectory = join(directory, 'assets')
    const previousOutput = Buffer.from('previous-asset')
    await mkdir(assetsDirectory, { recursive: true })
    await writeFile(join(assetsDirectory, 'asset_1.png'), previousOutput)
    let activePrompts = 0
    let maxActivePrompts = 0
    let promptCount = 0
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return json({ name: 'uploaded.png', subfolder: '', type: 'input' })
      if (url.pathname === '/prompt') {
        promptCount += 1
        activePrompts += 1
        maxActivePrompts = Math.max(maxActivePrompts, activePrompts)
        const promptId = 'prompt-' + promptCount
        try {
          await new Promise((resolve) => setTimeout(resolve, 25))
          return json({ prompt_id: promptId })
        } finally {
          activePrompts -= 1
        }
      }
      if (url.pathname.startsWith('/history/prompt-')) {
        const promptId = url.pathname.slice('/history/'.length)
        return json({ [promptId]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'scene.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.pathname === '/view') return new Response(new Blob([new Uint8Array(scene)]), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }) as typeof fetch
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl, pollIntervalMs: 1 })
    const [first, second] = await Promise.all([
      provider.generate(request(sourcePath), {}),
      provider.generate(request(sourcePath), {}),
    ])
    assert.equal(maxActivePrompts, 1, 'same-asset generation prompts must not overlap')
    assert.equal(promptCount, 2)
    assert.equal(provider.getCallCount(), 2)
    assert.equal(first.outputPaths[0], join(assetsDirectory, 'asset_1.png'))
    assert.equal(second.outputPaths[0], first.outputPaths[0])
    assert.notDeepEqual(await readFile(first.outputPaths[0]!), previousOutput)
    assert.deepEqual(await readdir(assetsDirectory), ['asset_1.png'], 'serialized success must not leave attempt or backup directories')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider keeps the AI-authored positive prompt in scene mode and appends safety constraints', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-scene-ai-positive-'))
  try {
    const { sourcePath, sourceMask, generated } = await sceneFixture(directory)
    const marker = 'AI_AUTHORED_SOFT_AMBER_BACKDROP'
    let positiveText = ''
    const base = sceneFetch(sourceMask, generated)
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/prompt') {
        const nodes = (JSON.parse(String(init?.body)) as {
          prompt: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>
        }).prompt
        // The mask prompt uses node 2 for RMBG; the scene prompt uses node 2 for
        // the positive text encoder, per the workflow bindings.
        if (nodes['2']?.class_type !== 'RMBG') {
          positiveText = String((nodes['2']?.inputs as { text?: unknown } | undefined)?.text ?? '')
        }
      }
      return base.fetchImpl(input, init)
    }) as typeof fetch
    const provider = new ComfyProvider({ outputDir: directory, sceneWorkflowPath, fetchImpl, pollIntervalMs: 1 })
    const value = sceneRequest(sourcePath)
    value.prompt.positivePrompt = marker + ' warm amber paper backdrop, soft window light'
    await provider.generate(value, {})
    assert.match(positiveText, new RegExp(marker), 'the AI-authored positive prompt must reach the scene workflow')
    assert.match(positiveText, /Bright high-key airy background only/, 'background-only safety constraint must still apply')
    assert.match(positiveText, /Do not render any text/, 'no-text safety constraint must still apply')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('ComfyProvider keeps later same-asset work queued when a waiter aborts', { timeout: 10_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-asset-abort-queue-'))
  let firstPromise: ReturnType<ComfyProvider['generate']> | undefined
  let abortedPromise: ReturnType<ComfyProvider['generate']> | undefined
  let thirdPromise: ReturnType<ComfyProvider['generate']> | undefined
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
  try {
    const { sourcePath, scene } = await fixture(directory)
    const assetsDirectory = join(directory, 'assets')
    let activePrompts = 0
    let maxActivePrompts = 0
    let promptCount = 0
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return json({ name: 'uploaded.png', subfolder: '', type: 'input' })
      if (url.pathname === '/prompt') {
        promptCount += 1
        activePrompts += 1
        maxActivePrompts = Math.max(maxActivePrompts, activePrompts)
        const promptId = 'prompt-' + promptCount
        try {
          if (promptCount === 1) await firstGate
          return json({ prompt_id: promptId })
        } finally {
          activePrompts -= 1
        }
      }
      if (url.pathname.startsWith('/history/prompt-')) {
        const promptId = url.pathname.slice('/history/'.length)
        return json({ [promptId]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'scene.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.pathname === '/view') return new Response(new Blob([new Uint8Array(scene)]), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }) as typeof fetch
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl, pollIntervalMs: 1 })
    const outputPath = join(assetsDirectory, 'asset_1.png')
    const queue = (provider as unknown as { assetQueues: Map<string, Promise<void>> }).assetQueues
    const waitFor = async (predicate: () => boolean) => {
      const deadline = Date.now() + 2_000
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('timed out waiting for queued abort state')
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    }

    firstPromise = provider.generate(request(sourcePath), {})
    await waitFor(() => activePrompts === 1)
    const firstTail = queue.get(outputPath)
    const controller = new AbortController()
    abortedPromise = provider.generate(request(sourcePath), { signal: controller.signal })
    await waitFor(() => queue.get(outputPath) !== firstTail)
    controller.abort()
    await assert.rejects(abortedPromise, /abort/i)

    thirdPromise = provider.generate(request(sourcePath), {})
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(activePrompts, 1, 'aborting a queued waiter must not release work ahead of the active asset operation')
    releaseFirst()
    const [first, third] = await Promise.all([firstPromise, thirdPromise])
    assert.equal(maxActivePrompts, 1)
    assert.equal(promptCount, 2)
    assert.equal(provider.getCallCount(), 2)
    assert.equal(first.outputPaths[0], outputPath)
    assert.equal(third.outputPaths[0], outputPath)
    assert.deepEqual(await readdir(assetsDirectory), ['asset_1.png'])
  } finally {
    releaseFirst()
    const pending = [firstPromise, abortedPromise, thirdPromise].filter((value): value is ReturnType<ComfyProvider['generate']> => value !== undefined)
    await Promise.allSettled(pending)
    await rm(directory, { recursive: true, force: true })
  }
})

test('D3 object_info preflight rejects a missing checkpoint before queueing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-comfy-object-info-'))
  try {
    const { sourcePath } = await fixture(directory)
    const workflow = await loadComfyWorkflow('workflows/comfyui/product-fidelity-v1.json')
    const classes = Object.fromEntries(Object.values(workflow.prompt).map((node) => [node.class_type, { input: { required: {} } }]))
    classes.CheckpointLoaderSimple = { input: { required: { ckpt_name: [['other-model.safetensors']] } } }
    let promptCalls = 0
    let objectInfoCalls = 0
    const fetchImpl = (async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/object_info') {
        objectInfoCalls += 1
        return json(classes)
      }
      if (url.pathname === '/prompt') {
        promptCalls += 1
        return json({ prompt_id: 'should-not-queue' })
      }
      throw new Error('Unexpected route: ' + url.pathname)
    }) as typeof fetch
    const provider = new ComfyProvider({ outputDir: directory, fetchImpl, verifyWorkflowObjects: true })
    await assert.rejects(provider.generate(request(sourcePath), {}), /checkpoint is not installed/)
    assert.equal(promptCalls, 0, 'a failed preflight must not queue a prompt')
    assert.equal(objectInfoCalls, 1)
    // The same provider caches object_info across calls.
    await assert.rejects(provider.generate(request(sourcePath), {}), /checkpoint is not installed/)
    assert.equal(objectInfoCalls, 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('D3 family compilation appends required negative tags for the bound checkpoint', async () => {
  const workflow = await loadComfyWorkflow('workflows/comfyui/product-scene-variants-v2.json')
  const checkpoint = Object.values(workflow.prompt).find((node) => node.class_type === 'CheckpointLoaderSimple')
  const name = typeof checkpoint?.inputs.ckpt_name === 'string' ? checkpoint.inputs.ckpt_name : undefined
  const profile = resolveModelProfileForCheckpoint(name)
  assert.equal(profile.family, 'sdxl')
  assert.equal(profile.supportsNegative, true)
  assert.ok(profile.requiredNegativeTags.includes('watermark'))
})
