import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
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
