import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sha256, verifyAgentPackageArtifacts, verifyAgentPackagePath } from 'dsh-xxj-design'
import { createAgentHostTools } from '../host.js'

const names = ['intake_agent_images', 'get_agent_task', 'update_agent_task', 'analyze_agent_products', 'plan_agent_skus', 'sample_agent_directions', 'plan_agent_delivery', 'generate_agent_assets', 'package_agent_assets', 'delete_agent_task']

/**
 * Manual runner for an authorized local ComfyUI and a real DSH model context.
 * Import runRealComfyE2e from a host harness, or pass a local module exporting
 * createRun(). It supplies ctx, exec, config, inputs and decideSkus. No service
 * is started, no authorization is synthesized and no model output is mocked.
 */
export async function runRealComfyE2e({ ctx, exec, config, inputs, decideSkus, runRoot }) {
  assert.equal(typeof ctx?.llm?.prepareCall, 'function', 'A real DSH model context is required')
  assert.equal(typeof decideSkus, 'function', 'Supply decisions based on the current product evidence')
  assert.equal(config?.mode ?? 'local', 'local', 'This runner only verifies the local Qwen route')
  assert.equal(config?.productUnderstandingMode ?? 'dsh-llm', 'dsh-llm')
  const base = new URL(config?.comfyBaseUrl ?? 'http://127.0.0.1:8188')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
  assert.ok(!base.username && !base.password)
  const root = resolve(runRoot)
  await mkdir(root)
  const definitions = createAgentHostTools(ctx, {
    ...config,
    mode: 'local', productUnderstandingMode: 'dsh-llm',
    stateDirectory: join(root, 'state'), outputDirectory: join(root, 'output'), packageDirectory: join(root, 'packages'),
    storageKey: randomBytes(32).toString('hex'),
  })
  const originalFetch = globalThis.fetch
  const submissions = []
  const calls = []
  let stage = 'intake'
  let taskId
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    const method = String(init.method ?? input?.method ?? 'GET').toUpperCase()
    if (url.origin !== base.origin || url.pathname !== '/prompt' || method !== 'POST') return originalFetch(input, init)
    const graph = JSON.parse(String(init.body)).prompt
    assert.ok(Object.values(graph).some((node) => node.class_type === 'TextEncodeQwenImage21'))
    assert.equal(Object.values(graph).some((node) => node.class_type === 'CheckpointLoaderSimple'), false)
    const record = { stage, graphHash: sha256(JSON.stringify(graph)), promptId: undefined, status: undefined }
    submissions.push(record)
    const response = await originalFetch(input, init)
    record.status = response.status
    record.promptId = (await response.clone().json()).prompt_id
    return response
  }
  const call = async (name, args) => {
    const tool = definitions.find((entry) => entry.name === name)
    assert.ok(tool, 'Missing tool ' + name)
    const value = await tool.execute(args, exec)
    calls.push({ name, taskId: value.taskId, phase: value.phase, revision: value.revision })
    return value
  }
  try {
    assert.deepEqual(definitions.map((tool) => tool.name), names)
    const intake = await call('intake_agent_images', { images: inputs.images })
    taskId = intake.taskId
    assert.ok(intake.images.length)
    stage = 'analysis'
    await call('update_agent_task', { taskId, requirements: inputs.requirements, userInput: inputs.userInput, ...(inputs.groups ? { groups: inputs.groups } : {}) })
    const analyzed = await call('analyze_agent_products', { taskId })
    assert.equal(analyzed.phase, 'sku-confirmation')
    const state = await call('get_agent_task', { taskId })
    for (const group of state.groups) {
      const proposal = await call('plan_agent_skus', { taskId, productId: group.productId })
      const decisions = await decideSkus({ group, plan: proposal.plan, task: state })
      await call('plan_agent_skus', { taskId, productId: group.productId, decisions })
    }
    stage = 'directions'
    for (const group of state.groups) {
      let sampled
      for (let round = 0; round < 3; round++) {
        sampled = await call('sample_agent_directions', { taskId, productId: group.productId })
        if (sampled.selectedDirection?.status === 'selected') break
        assert.equal(sampled.nextAction, 'resample-direction-samples', 'Direction sampling is blocked')
      }
      assert.equal(sampled.selectedDirection?.status, 'selected')
    }
    stage = 'delivery'
    await call('plan_agent_delivery', { taskId, products: inputs.deliveryProducts })
    stage = 'production'
    const generated = await call('generate_agent_assets', { taskId })
    assert.equal(generated.phase, 'packaging', 'Generation or review did not pass')
    stage = 'package'
    await call('package_agent_assets', { taskId })
    const final = await definitions.taskStore.load(taskId)
    assert.equal(final.phase, 'completed')
    assert.equal(final.review.status, 'passed')
    assert.equal(final.publishReadiness.status, 'publish-ready')
    assert.equal(final.packageManifest.packageFormat, 'complete-v1')
    const manifest = final.packageManifest
    const binding = { revision: manifest.baseRevision, stateHash: manifest.baseStateHash }
    const verified = await verifyAgentPackagePath(final, final.packagePath, manifest.createdAt, binding, true, manifest.schemaVersion)
    assert.equal(verified.hash, manifest.packageHash)
    await verifyAgentPackageArtifacts(final, manifest.artifacts, manifest.createdAt, binding, manifest.schemaVersion)
    for (const asset of final.assets) assert.equal(sha256(await readFile(asset.path)), asset.hash)
    const report = { ok: true, taskId, packagePath: final.packagePath, calls, submissions, humanVisualAcceptance: 'not-performed' }
    await writeFile(join(root, 'e2e-result.json'), JSON.stringify(report, null, 2))
    return report
  } catch (error) {
    await writeFile(join(root, 'e2e-result.json'), JSON.stringify({ ok: false, taskId, failedStage: stage, message: String(error.message), calls, submissions, humanVisualAcceptance: 'not-performed' }, null, 2))
    throw error
  } finally {
    globalThis.fetch = originalFetch
    await definitions.close()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2], 'Usage: node tests/real-comfy-e2e.mjs <authorized-local-harness.mjs>')
  const harness = await import(pathToFileURL(resolve(process.argv[2])).href)
  const run = await harness.createRun()
  run.runRoot ??= join(dirname(fileURLToPath(import.meta.url)), '..', '.e2e', 'qwen-' + Date.now())
  const report = await runRealComfyE2e(run)
  console.log(JSON.stringify({ taskId: report.taskId, packagePath: report.packagePath, humanVisualAcceptance: report.humanVisualAcceptance }))
}
