import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  agentDeliveryHash,
  sha256,
  verifyAgentPackageArtifacts,
  verifyAgentPackagePath,
} from 'dsh-xxj-design'

/**
 * Verifies an already completed demo-real-run.mjs run without regenerating images.
 * Usage: node tests/demo-verify-run.mjs <run-root>
 */
const runRoot = resolve(process.argv[2])
const stateDirectory = join(runRoot, 'state')
const stateFile = readdirSync(stateDirectory).find((name) => /^agent_task_[a-f0-9]{24}\.json$/.test(name))
assert.ok(stateFile, 'no task state found in ' + runRoot)
const state = JSON.parse(readFileSync(join(stateDirectory, stateFile), 'utf8'))
const productId = Object.keys(state.selectedDirections)[0]
assert.equal(state.phase, 'completed', 'demo run did not finish: ' + state.phase)
assert.equal(state.review.status, 'passed', 'review did not pass')
assert.equal(state.publishReadiness?.status, 'publish-ready', 'publish readiness did not pass')
assert.equal(state.packageManifest.packageFormat, 'complete-v1')

const binding = {
  revision: state.packageManifest.baseRevision,
  stateHash: state.packageManifest.baseStateHash,
}
const verified = await verifyAgentPackagePath(
  state, state.packagePath, state.packageManifest.createdAt,
  binding, true, state.packageManifest.schemaVersion,
)
assert.equal(verified.hash, state.packageManifest.packageHash, 'package hash mismatch')
await verifyAgentPackageArtifacts(
  state, state.packageManifest.artifacts, state.packageManifest.createdAt,
  binding, state.packageManifest.schemaVersion,
)
assert.equal(state.assets.length, state.delivery.products[0].imagePlan.items.length)

const result = {
  ok: true,
  verifiedAt: new Date().toISOString(),
  runRoot,
  taskId: state.taskId,
  sourceHash: state.sourceImages[0].hash,
  workflowId: state.directionSampleEvidence[productId]?.workflowId,
  finalRevision: state.revision,
  phase: state.phase,
  directionDecision: state.selectedDirections[productId],
  directionReviews: (state.directionReviews[productId] ?? []).map((review) => ({
    candidateId: review.candidateId,
    scores: review.scores,
    issues: review.issues,
  })),
  reviewStatus: state.review.status,
  readiness: state.publishReadiness.status,
  productionExecution: state.productionRun?.execution,
  deliverySummary: state.deliverySummary,
  deliveryHash: agentDeliveryHash(state.delivery),
  packagePath: state.packagePath,
  packageHash: verified.hash,
  packageMembers: [...verified.memberNames].sort(),
  assetHashes: state.assets.map((asset) => ({
    id: asset.assetId,
    role: asset.role,
    path: asset.path,
    sha256: sha256(readFileSync(asset.path)),
  })),
  packageIsDirectory: lstatSync(state.packagePath).isDirectory(),
  packageFilesPresent: existsSync(join(state.packagePath, 'package-contents.json')),
}
writeFileSync(join(runRoot, 'demo-result.json'), JSON.stringify(result, null, 2) + '\n')
console.log('[DEMO VERIFY] PASS', JSON.stringify({
  taskId: state.taskId,
  phase: state.phase,
  packagePath: state.packagePath,
  packageHash: verified.hash,
  assets: state.assets.length,
}, null, 1))
