import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { configureImageRuntime, disposeImageRuntime, getImageRuntimeDiagnostics, inspectImageBytes, retainImageRuntime, sharpVersion } from '../src/image-runtime/index.ts'

const execFileAsync = promisify(execFile)
const fixture = fileURLToPath(new URL('../fixtures/pearl-bracelet-source.jpg', import.meta.url))

async function withRuntime(run: () => Promise<void>): Promise<void> {
  await disposeImageRuntime()
  const directory = await mkdtemp(join(tmpdir(), 'dsh-image-isolation-'))
  configureImageRuntime({ runtimeRoot: join(directory, 'runtime'), requestTimeoutMs: 120_000, startupTimeoutMs: 120_000 })
  try {
    await run()
  } finally {
    await disposeImageRuntime()
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}

test('core image facade never loads Sharp into the calling process', async () => {
  const source = [
    "import { inspectImageBytes, sharpVersion, disposeImageRuntime } from './src/index.ts';",
    "import { readFileSync } from 'node:fs';",
    "const before=process.moduleLoadList.filter(x=>/sharp|libvips/i.test(x));",
    "const bytes=readFileSync(process.argv[1]);",
    "const result=await inspectImageBytes({dataBase64:bytes.toString('base64')});",
    "const version=await sharpVersion();",
    "const after=process.moduleLoadList.filter(x=>/sharp|libvips/i.test(x));",
    "console.log(JSON.stringify({before,after,result,version,pid:process.pid}));",
    "await disposeImageRuntime();",
  ].join('\n')
  const projectRoot = fileURLToPath(new URL('..', import.meta.url))
  const dataRoot = await mkdtemp(join(tmpdir(), 'dsh-image-isolation-child-'))
  const tsx = fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url))
  try {
    const { stdout } = await execFileAsync(process.execPath, ['--import', pathToFileURL(tsx).href, '--input-type=module', '-e', source, fixture], {
      cwd: projectRoot,
      timeout: 180_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, DSH_XXJ_DESIGN_DATA_ROOT: dataRoot },
    })
    const result = JSON.parse(stdout.trim()) as { before: string[]; after: string[]; result: { width: number; height: number; format: string }; version: string; pid: number }
    assert.deepEqual(result.before, [])
    assert.deepEqual(result.after, [], 'the caller must never load native Sharp/libvips')
    assert.equal(result.result.width, 1773)
    assert.equal(result.result.height, 2364)
    assert.equal(result.result.format, 'jpeg')
    assert.equal(result.version, '0.35.5')
    assert.notEqual(result.pid, process.pid)
  } finally {
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('built dist image runtime starts its private Sharp child without loading Sharp in the caller', {
  timeout: 30_000,
  skip: !existsSync(fileURLToPath(new URL('../dist/image-runtime/client.js', import.meta.url)))
    || !process.env['DSH_XXJ_IMAGE_RUNTIME_PREINSTALLED_ROOT'],
}, async () => {
  const projectRoot = fileURLToPath(new URL('..', import.meta.url))
  const runtimeRoot = process.env['DSH_XXJ_IMAGE_RUNTIME_PREINSTALLED_ROOT']!
  assert.ok(existsSync(join(runtimeRoot, '.runtime-install.json')), 'the supplied runtime root must already be installed')
  const source = [
    "import { createImageRuntimeClient } from './dist/image-runtime/index.js';",
    "const before=process.moduleLoadList.filter(x=>/sharp|libvips/i.test(x));",
    "const client=createImageRuntimeClient({runtimeRoot:process.argv[1],autoInstall:false});",
    "const result=await client.request('ping');",
    "const after=process.moduleLoadList.filter(x=>/sharp|libvips/i.test(x));",
    "const diagnostics=client.getDiagnostics();",
    "await client.dispose();",
    "console.log(JSON.stringify({before,after,result,childPid:diagnostics.childPid,pid:process.pid}));",
  ].join('\n')
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', source, runtimeRoot], {
    cwd: projectRoot,
    timeout: 25_000,
    maxBuffer: 1024 * 1024,
    env: process.env,
  })
  const result = JSON.parse(stdout.trim()) as { before: string[]; after: string[]; result: { pong: boolean }; childPid: number; pid: number }
  assert.deepEqual(result.before, [])
  assert.deepEqual(result.after, [])
  assert.deepEqual(result.result, { pong: true })
  assert.ok(result.childPid)
  assert.notEqual(result.childPid, result.pid)
})

test('runtime child PID is separate and retained leases dispose idempotently', { timeout: 180_000 }, async () => {
  await withRuntime(async () => {
    const lease = retainImageRuntime()
    try {
      const metadata = await inspectImageBytes({ dataBase64: (await readFile(fixture)).toString('base64') })
      const diagnostics = getImageRuntimeDiagnostics()
      assert.equal(metadata.format, 'jpeg')
      assert.ok(diagnostics.childPid)
      assert.notEqual(diagnostics.childPid, process.pid)
      assert.equal(diagnostics.sharpVersion, '0.35.5')
    } finally {
      await lease.release()
      await lease.release()
    }
  })
})
