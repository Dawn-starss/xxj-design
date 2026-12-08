import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { directionChoiceFor } from './helpers/pipeline.ts'

const execFileAsync = promisify(execFile)

async function createFixture(path: string): Promise<void> {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#e8ddcf"/><path d="M250 470 L650 470 L700 980 L200 980 Z" fill="#8b5e3c"/><path d="M330 470 C330 220 570 220 570 470" fill="none" stroke="#5d4037" stroke-width="28"/></svg>'
  await sharp(Buffer.from(svg)).png().toFile(path)
}

async function runCli(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), env })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

async function startMockSeedream(): Promise<{ baseUrl: string; calls: () => number; close: () => Promise<void> }> {
  let calls = 0
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/images/generations') {
      response.writeHead(404).end()
      return
    }
    calls += 1
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { prompt?: string; size?: string }
    const [width, height] = String(payload.size ?? '1016x1016').split('x').map(Number)
    const whiteBackground = /白底|纯白|白色背景|white background/i.test(payload.prompt ?? '')
    const background = whiteBackground ? '#ffffff' : '#e8ddcf'
    const product = whiteBackground ? '#d8c7b2' : '#8b5e3c'
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' +
      '<rect width="100%" height="100%" fill="' + background + '"/>' +
      '<ellipse cx="50%" cy="58%" rx="24%" ry="30%" fill="' + product + '"/>' +
      '<path d="M35% 52 C35% 20 65% 20 65% 52" fill="none" stroke="#5d4037" stroke-width="18"/>' +
      '</svg>'
    const png = await sharp(Buffer.from(svg)).png().toBuffer()
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }], usage: { total_tokens: 100 } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
    calls: () => calls,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}

async function productionArgs(directory: string, imagePath: string, databasePath: string): Promise<string[]> {
  const directionChoice = await directionChoiceFor(imagePath, 'bag', 'cli-seedream-product')
  return [
    '--image', imagePath,
    '--out', join(directory, 'out'),
    '--category', 'bag',
    '--product', 'cli-seedream-product',
    '--mode', 'production',
    '--direction-choice', JSON.stringify(directionChoice),
    '--main-count', '1',
    '--detail-count', '0',
    '--database', databasePath,
  ]
}

test('CLI help exposes the Seedream provider and authorization flags', async () => {
  const result = await runCli(['--help'])
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /sharp\|comfyui\|auto\|seedream/)
  assert.match(result.stdout, /--allow-cloud --allow-upload --max-cloud-calls/)
})

test('CLI Seedream production requires both cloud and upload authorization', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-seedream-auth-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    const args = await productionArgs(directory, imagePath, join(directory, 'learning.sqlite'))
    const result = await runCli([...args, '--provider', 'seedream'])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /requires both --allow-cloud and --allow-upload/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('CLI Seedream production requires an explicit cloud call budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-seedream-budget-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    const args = await productionArgs(directory, imagePath, join(directory, 'learning.sqlite'))
    const result = await runCli([...args, '--provider', 'seedream', '--allow-cloud', '--allow-upload'])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /requires an explicit --max-cloud-calls budget/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('CLI Seedream production keeps white background local with traceable attempts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-seedream-success-'))
  const mock = await startMockSeedream()
  try {
    const imagePath = join(directory, 'bag.png')
    const databasePath = join(directory, 'learning.sqlite')
    await createFixture(imagePath)
    const args = await productionArgs(directory, imagePath, databasePath)
    const result = await runCli([
      ...args,
      '--provider', 'seedream',
      '--allow-cloud',
      '--allow-upload',
      '--max-cloud-calls', '2',
      '--seedream-base-url', mock.baseUrl,
      '--seedream-api-key-env', 'DSH_TEST_SEEDREAM_KEY',
    ], { ...process.env, DSH_TEST_SEEDREAM_KEY: 'test-secret-not-for-report' })
    assert.equal(result.code, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.providerMode, 'seedream')
    assert.deepEqual(output.cloudAuthorization, { allowCloud: true, allowUpload: true, maxCloudCalls: 2 })
    assert.equal(output.assetCount, 2)
    assert.equal(output.attempts, 2)
    assert.equal(output.successes, 2)
    assert.equal(output.cloudCalls, 1)
    assert.equal(output.reviewPassed, 2)
    assert.equal(output.reviewFailed, 0)
    assert.equal(mock.calls(), 1)
    assert.doesNotMatch(result.stdout + result.stderr, /test-secret-not-for-report/)
    const manifest = JSON.parse(await readFile(join(directory, 'out', 'manifest.json'), 'utf8'))
    assert.equal(manifest.providerMode, 'seedream')
    assert.equal(manifest.usage.cloudCalls, 1)
    assert.deepEqual(manifest.generations.map((generation: { providerId: string }) => generation.providerId).sort(), ['seedream', 'sharp'])
    const database = new DatabaseSync(databasePath)
    try {
      const attempts = database.prepare("SELECT status, provider_id, usage_json FROM generation_attempts ORDER BY created_at").all() as Array<{ status: string; provider_id: string; usage_json: string }>
      assert.equal(attempts.length, 2)
      assert.ok(attempts.every((attempt) => attempt.status === 'completed'))
      assert.deepEqual(attempts.map((attempt) => attempt.provider_id).sort(), ['seedream', 'sharp'])
      assert.equal(attempts.reduce((total, attempt) => total + JSON.parse(attempt.usage_json).cloudCalls, 0), 1)
      const promptCount = database.prepare('SELECT COUNT(*) AS count FROM prompt_runs').get() as { count: number }
      assert.equal(promptCount.count, 2)
    } finally {
      database.close()
    }
  } finally {
    await mock.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('CLI Seedream serial pipeline stops at the shared cloud budget and records the unstarted attempt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-seedream-stop-'))
  const mock = await startMockSeedream()
  try {
    const imagePath = join(directory, 'bag.png')
    const databasePath = join(directory, 'learning.sqlite')
    await createFixture(imagePath)
    const args = await productionArgs(directory, imagePath, databasePath)
    const result = await runCli([
      ...args,
      '--provider', 'seedream',
      '--allow-cloud',
      '--allow-upload',
      '--max-cloud-calls', '1',
      '--main-count', '2',
      '--seedream-base-url', mock.baseUrl,
      '--seedream-api-key-env', 'DSH_TEST_SEEDREAM_KEY',
    ], { ...process.env, DSH_TEST_SEEDREAM_KEY: 'test-secret-not-for-report' })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /Cloud call budget exhausted/)
    assert.equal(mock.calls(), 1)
    const database = new DatabaseSync(databasePath)
    try {
      const attempts = database.prepare("SELECT status, usage_json, error_json FROM generation_attempts ORDER BY created_at").all() as Array<{ status: string; usage_json: string; error_json: string | null }>
      assert.equal(attempts.length, 2)
      assert.equal(attempts[0]!.status, 'completed')
      assert.equal(attempts[1]!.status, 'failed')
      assert.deepEqual(JSON.parse(attempts[1]!.usage_json), { attempts: 0, successes: 0, cloudCalls: 0 })
      assert.match(attempts[1]!.error_json ?? '', /Cloud call budget exhausted/)
    } finally {
      database.close()
    }
  } finally {
    await mock.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('CLI Seedream batch keeps white background local and within the shared cloud budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-seedream-batch-'))
  const mock = await startMockSeedream()
  try {
    const imagePath = join(directory, 'bag.png')
    const databasePath = join(directory, 'learning.sqlite')
    await createFixture(imagePath)
    const args = await productionArgs(directory, imagePath, databasePath)
    const result = await runCli([
      ...args,
      '--provider', 'seedream',
      '--allow-cloud',
      '--allow-upload',
      '--max-cloud-calls', '1',
      '--batch-concurrency', '2',
      '--seedream-base-url', mock.baseUrl,
      '--seedream-api-key-env', 'DSH_TEST_SEEDREAM_KEY',
    ], { ...process.env, DSH_TEST_SEEDREAM_KEY: 'test-secret-not-for-report' })
    assert.equal(result.code, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.assetCount, 2)
    assert.equal(output.attempts, 2)
    assert.equal(output.cloudCalls, 1)
    assert.equal(output.reviewPassed, 2)
    assert.equal(output.reviewFailed, 0)
    assert.equal(mock.calls(), 1)
    const database = new DatabaseSync(databasePath)
    try {
      const attempts = database.prepare("SELECT status, provider_id, usage_json FROM generation_attempts ORDER BY created_at").all() as Array<{ status: string; provider_id: string; usage_json: string }>
      assert.equal(attempts.length, 2)
      assert.ok(attempts.every((attempt) => attempt.status === 'completed'))
      assert.deepEqual(attempts.map((attempt) => attempt.provider_id).sort(), ['seedream', 'sharp'])
      assert.equal(attempts.reduce((total, attempt) => total + JSON.parse(attempt.usage_json).cloudCalls, 0), 1)
    } finally {
      database.close()
    }
  } finally {
    await mock.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('CLI rejects cloud options for non-Seedream providers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-cloud-option-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    const args = await productionArgs(directory, imagePath, join(directory, 'learning.sqlite'))
    const result = await runCli([...args, '--allow-cloud'])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /Seedream cloud options require --provider seedream/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
