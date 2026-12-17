import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import type { CategoryProfile, PreflightCheck, ProductFacts } from '../src/core/types.ts'
import {
  AgentPublishReadinessSchema,
  buildAgentPublishReadiness,
  createLegacyAgentPublishReadiness,
  verifyAgentPublishReadiness,
  type AgentPublishReadiness,
  type AgentPublishReadinessAssetReport,
  type BuildAgentPublishReadinessInput,
} from '../src/agent/publishReadiness.ts'
import {
  agentDeliveryContractSchema,
  buildAgentDeliveryContract,
  type AgentDeliveryContract,
  type AgentDeliveryProduct,
} from '../src/agent/delivery.ts'
import { canonicalJson } from '../src/agent/stateSigning.ts'
import { agentPackageManifestSchema } from '../src/agent/interaction.ts'

const now = '2026-12-06T00:00:00.000Z'
const profile = getCategoryProfile('necklace')

test('complete-v1 folder manifests omit ZIP while legacy ZIP manifests remain readable', () => {
  const hash = 'a'.repeat(64)
  const legacyZipManifest = {
    schemaVersion: 12,
    taskId: 'task',
    baseRevision: 1,
    baseStateHash: hash,
    packagePath: '/package.zip',
    packageHash: hash,
    createdAt: now,
    reviewStatus: 'passed',
    productIds: ['product-1'],
    assets: [{ assetId: 'asset-1', productId: 'product-1', role: 'main-square', path: '/asset.png', hash, width: 16, height: 16 }],
  }
  assert.equal(agentPackageManifestSchema.safeParse(legacyZipManifest).success, true)
  const descriptor = (kind: 'contact-sheet' | 'copy' | 'review' | 'sources' | 'provider-usage', path: string) => ({ kind, path, size: 1, hash })
  const folderManifest = agentPackageManifestSchema.parse({
    ...legacyZipManifest,
    schemaVersion: 14,
    packagePath: '/package',
    packageFormat: 'complete-v1',
    contentsHash: hash,
    artifacts: {
      directory: { path: '/package', treeHash: hash, fileCount: 8 },
      previews: [descriptor('contact-sheet', '/package/preview/contact-sheet.jpg')],
      evidence: [descriptor('copy', '/package/copy.json'), descriptor('review', '/package/review.json'), descriptor('sources', '/package/source-manifest.json'), descriptor('provider-usage', '/package/provider-usage.json')],
      contentsHash: hash,
    },
  })
  assert.equal(Object.hasOwn(folderManifest.artifacts!, 'zip'), false)
  assert.equal(agentPackageManifestSchema.safeParse({ ...folderManifest, contentsHash: 'b'.repeat(64) }).success, false)
  const artifactsWithoutContentsHash: Record<string, unknown> = { ...folderManifest.artifacts! }
  delete artifactsWithoutContentsHash.contentsHash
  assert.equal(agentPackageManifestSchema.safeParse({
    ...folderManifest,
    artifacts: artifactsWithoutContentsHash,
  }).success, false)
})

function facts(productId: string): ProductFacts {
  return {
    productId,
    sourceImages: [{ id: 'source-' + productId, path: 'source.png', hash: sha256('source-' + productId), width: 800, height: 1000 }],
    facts: [
      { key: 'product_type', value: '项链', source: 'user', confidence: 'high', evidenceRefs: ['user:type'], requiresUserConfirmation: false },
      { key: 'brand', value: '示例品牌', source: 'user', confidence: 'high', evidenceRefs: ['user:brand'], requiresUserConfirmation: false },
      { key: 'material', value: '银', source: 'user', confidence: 'high', evidenceRefs: ['user:material'], requiresUserConfirmation: false },
      { key: 'style', value: '简约', source: 'user', confidence: 'high', evidenceRefs: ['user:style'], requiresUserConfirmation: false },
      { key: 'color', value: '银色', source: 'user', confidence: 'high', evidenceRefs: ['user:color'], requiresUserConfirmation: false },
      { key: 'audience', value: '女性', source: 'user', confidence: 'high', evidenceRefs: ['user:audience'], requiresUserConfirmation: false },
    ],
    observedVisuals: [],
    uncertainties: [],
    forbiddenClaims: [],
    skuMetadata: [],
  }
}

function checklistStatus(checks: PreflightCheck[]): 'passed' | 'needs-human' | 'failed' {
  if (checks.some((check) => check.status === 'failed')) return 'failed'
  if (checks.some((check) => check.status === 'needs-human')) return 'needs-human'
  return 'passed'
}

function setCheck(product: AgentDeliveryProduct, code: string, status: PreflightCheck['status']): AgentDeliveryProduct {
  const checks = product.publishChecklist.checks.map((check) => check.code === code ? { ...check, status } : check)
  return { ...product, publishChecklist: { status: checklistStatus(checks), checks } }
}

function buildPassedDelivery(productId = 'product-1'): AgentDeliveryContract {
  const productFacts = facts(productId)
  const sourceId = productFacts.sourceImages[0]!.id
  const draft = buildAgentDeliveryContract({
    createdAt: now,
    groups: [{ productId, sourceImageIds: [sourceId], primaryImageId: sourceId }],
    sourceImages: productFacts.sourceImages,
    productAnalyses: [productFacts],
    categoryProfile: profile,
    selectedDirections: { [productId]: { candidateId: 'direction-1' } },
    productInputs: [{
      productId,
      attributeDecisions: ['brand', 'material', 'style', 'color', 'audience'].map((key) => ({ key, status: 'confirmed' as const })),
      skus: [{ skuId: 'sku-' + productId, name: '银色 42cm', specs: { color: '银色', size: '42cm' }, imagePath: 'source.png' }],
      skuClassificationDecisions: [{ skuId: 'sku-' + productId, categoryId: 'standard', attributeValues: { color: '银色', size: '42cm' } }],
      logistics: { dispatchTime: '24小时内', dispatchLocation: '浙江杭州', deliveryMethod: '物流配送', returnService: '七天无理由' },
    }],
  })
  const product = draft.products[0]!
  const selectedTitleCandidateId = product.copy.strategy.titleCandidates[0]!.id
  const ready = setCheck(product, 'title.selected', 'passed')
  const checks = ready.publishChecklist.checks.map((check) => check.code.startsWith('asset.role.') ? { ...check, status: 'passed' as const } : check)
  return agentDeliveryContractSchema.parse({
    ...draft,
    products: [{
      ...ready,
      imagePlan: {
        ...ready.imagePlan,
        items: ready.imagePlan.items.map((item) => {
          const { workflowId: _workflowId, processingRoute: _processingRoute, ...legacyItem } = item
          return legacyItem
        }),
      },
      copy: { ...ready.copy, selectedTitleCandidateId },
      generatedAssetIds: ready.imagePlan.items.map((item) => item.id),
      publishChecklist: { status: checklistStatus(checks), checks },
    }],
  })
}

function assetHashes(delivery: AgentDeliveryContract): Record<string, string> {
  return Object.fromEntries(delivery.products.flatMap((product) => product.imagePlan.items.map((item) => [item.id, sha256('asset-hash:' + item.id)])))
}

function inputFor(delivery = buildPassedDelivery(), categoryProfile: CategoryProfile = profile): BuildAgentPublishReadinessInput {
  return {
    delivery,
    categoryProfile,
    review: { status: 'passed', assetReports: assetReports(delivery, 'passed') },
    productionAttempt: 1,
    assetHashes: assetHashes(delivery),
    now,
  }
}

function assetReports(delivery: AgentDeliveryContract, status: AgentPublishReadinessAssetReport['status']): AgentPublishReadinessAssetReport[] {
  return delivery.products.flatMap((product) => product.imagePlan.items.map((item) => ({
    assetId: item.id,
    status,
    issues: status === 'passed' ? [] : [{ severity: 'error' as const, code: 'review.test', message: '测试审核问题', assetId: item.id }],
    checkedAt: now,
    reviewer: 'local-rules' as const,
  })))
}

function replaceProduct(delivery: AgentDeliveryContract, product: AgentDeliveryProduct): AgentDeliveryContract {
  return agentDeliveryContractSchema.parse({ ...delivery, products: [product] })
}

test('all passed checklist, preflight, and aggregate review produce publish-ready', () => {
  const input = inputFor()
  const readiness = buildAgentPublishReadiness(input)
  assert.equal(readiness.status, 'publish-ready')
  assert.equal(readiness.checklistStatus, 'passed')
  assert.equal(readiness.preflightStatus, 'passed')
  assert.equal(readiness.productionAttempt, 1)
  assert.deepEqual(readiness.assetHashes, assetHashes(input.delivery))
  assert.deepEqual(readiness.blockers, [])
  assert.equal(readiness.products[0]?.checklistStatus, 'passed')
  assert.equal(readiness.products[0]?.preflight.status, 'passed')
  assert.equal(readiness.products[0]?.preflight.checkedAt, now)
  assert.doesNotThrow(() => verifyAgentPublishReadiness(readiness, input))
})

test('checklist needs-human produces draft with blockers', () => {
  const delivery = buildPassedDelivery()
  const product = setCheck(delivery.products[0]!, 'title.selected', 'needs-human')
  const readiness = buildAgentPublishReadiness(inputFor(replaceProduct(delivery, product)))
  assert.equal(readiness.status, 'draft')
  assert.equal(readiness.checklistStatus, 'needs-human')
  assert.equal(readiness.products[0]?.checklistStatus, 'needs-human')
  assert.ok(readiness.blockers.some((check) => check.code === 'title.selected' && check.status === 'needs-human'))
})

test('checklist failed produces draft with blockers', () => {
  const delivery = buildPassedDelivery()
  const product = setCheck(delivery.products[0]!, 'title.selected', 'failed')
  const readiness = buildAgentPublishReadiness(inputFor(replaceProduct(delivery, product)))
  assert.equal(readiness.status, 'draft')
  assert.equal(readiness.checklistStatus, 'failed')
  assert.ok(readiness.blockers.some((check) => check.code === 'title.selected' && check.status === 'failed'))
})

test('missing selected title fails required title preflight even with a passed checklist', () => {
  const delivery = buildPassedDelivery()
  const product = delivery.products[0]!
  const withoutTitle = replaceProduct(delivery, {
    ...product,
    copy: { strategy: product.copy.strategy, selectedSellingPointCandidateIds: product.copy.selectedSellingPointCandidateIds },
  })
  const readiness = buildAgentPublishReadiness(inputFor(withoutTitle))
  assert.equal(readiness.status, 'draft')
  assert.equal(readiness.preflightStatus, 'needs-human')
  assert.ok(readiness.blockers.some((check) => check.code === 'required-field-title'))
})

test('unsupported requiredProductFields keep readiness in draft', () => {
  const categoryProfile: CategoryProfile = {
    ...profile,
    publishSchema: { ...profile.publishSchema, requiredProductFields: ['title', 'weight'] },
  }
  const readiness = buildAgentPublishReadiness(inputFor(buildPassedDelivery(), categoryProfile))
  assert.equal(readiness.status, 'draft')
  assert.ok(readiness.blockers.some((check) => check.code === 'required-field-unsupported' && check.field === 'weight'))
})

test('invalid important attribute allowedValues produce failed preflight and draft', () => {
  const delivery = buildPassedDelivery()
  const product = delivery.products[0]!
  const invalid = replaceProduct(delivery, {
    ...product,
    specifications: {
      ...product.specifications,
      attributes: product.specifications.attributes.map((attribute) => attribute.key === 'material' ? { ...attribute, confirmedValue: '不存在' } : attribute),
    },
  })
  const readiness = buildAgentPublishReadiness(inputFor(invalid))
  assert.equal(readiness.status, 'draft')
  assert.equal(readiness.preflightStatus, 'failed')
  assert.ok(readiness.blockers.some((check) => check.code === 'important-attribute-invalid' && check.status === 'failed'))
})

test('aggregate review needs-human and failed without asset evidence fail closed', () => {
  for (const status of ['needs-human', 'failed'] as const) {
    const input = { ...inputFor(), review: { status } }
    assert.throws(
      () => buildAgentPublishReadiness(input),
      /requires complete asset-level review reports/,
    )
  }
})

test('complete explicit asset reports preserve aggregate-passed behavior and canonical ordering', () => {
  const input = inputFor()
  const readiness = buildAgentPublishReadiness(input)
  assert.equal(readiness.status, 'publish-ready')
  assert.ok(readiness.products[0]?.preflight.assetChecks.every((check) => check.status === 'passed'))

  const explicit = buildAgentPublishReadiness({ ...input, review: { status: 'passed', assetReports: assetReports(input.delivery, 'passed').reverse() } })
  assert.deepEqual(explicit.products, readiness.products)
})

test('explicit asset-level needs-human and failed reports each block publish-ready', () => {
  for (const status of ['needs-human', 'failed'] as const) {
    const input = inputFor()
    const readiness = buildAgentPublishReadiness({ ...input, review: { status, assetReports: assetReports(input.delivery, status) } })
    assert.equal(readiness.status, 'draft')
    assert.ok(readiness.blockers.some((check) => check.code === 'asset-review.' + status && check.status === status))
  }
})

test('asset reports for unknown planned asset IDs are rejected', () => {
  const input = inputFor()
  const reports = assetReports(input.delivery, 'passed')
  assert.throws(
    () => buildAgentPublishReadiness({
      ...input,
      review: { status: 'passed', assetReports: [...reports, { ...reports[0]!, assetId: 'unknown-asset' }] },
    }),
    /must reference planned assets only/,
  )
})

test('asset reports match by asset ID and non-passed asset evidence blocks readiness', () => {
  const input = inputFor()
  const reports = assetReports(input.delivery, 'passed')
  const requiredAssetId = input.delivery.products[0]!.imagePlan.items.find((item) => item.role === 'main-square')!.id
  const failedReports = reports.map((report) => report.assetId === requiredAssetId ? { ...report, status: 'failed' as const } : report).reverse()
  const readiness = buildAgentPublishReadiness({ ...input, review: { status: 'passed', assetReports: failedReports } })
  assert.equal(readiness.status, 'draft')
  assert.equal(readiness.preflightStatus, 'failed')
  assert.ok(readiness.blockers.some((check) => check.code === 'required-asset-review-failed'))
  assert.ok(readiness.blockers.some((check) => check.code === 'asset-review.failed' && check.field === requiredAssetId))
})

test('evidenceHash and reportHash tampering are rejected', () => {
  const input = inputFor()
  const readiness = buildAgentPublishReadiness(input)
  assert.throws(
    () => verifyAgentPublishReadiness({ ...readiness, evidenceHash: '0'.repeat(64) }, input),
    /evidenceHash/,
  )
  assert.throws(
    () => verifyAgentPublishReadiness({ ...readiness, reportHash: '0'.repeat(64) }, input),
    /reportHash/,
  )
})

test('changed delivery or review input rejects stale readiness', () => {
  const input = inputFor()
  const readiness = buildAgentPublishReadiness(input)
  const changedDelivery = { ...input.delivery, createdAt: '2026-12-06T01:00:00.000Z' }
  assert.throws(() => verifyAgentPublishReadiness(readiness, { ...input, delivery: changedDelivery }), /evidenceHash/)
  assert.throws(
    () => verifyAgentPublishReadiness(readiness, {
      ...input,
      review: { status: 'needs-human', assetReports: assetReports(input.delivery, 'needs-human') },
    }),
    /evidenceHash/,
  )
})

test('now is deterministic and binds evaluatedAt plus reportHash', () => {
  const input = inputFor()
  const first = buildAgentPublishReadiness(input)
  const second = buildAgentPublishReadiness(input)
  assert.deepEqual(first, second)
  assert.equal(first.evaluatedAt, now)
  assert.equal(first.reportHash, sha256(canonicalJson({
    status: first.status,
    checklistStatus: first.checklistStatus,
    preflightStatus: first.preflightStatus,
    evaluatedAt: first.evaluatedAt,
    products: first.products,
    blockers: first.blockers,
    evidenceHash: first.evidenceHash,
    productionAttempt: first.productionAttempt,
    assetHashes: first.assetHashes,
  })))
  assert.throws(() => verifyAgentPublishReadiness(first, { ...input, now: '2026-12-06T01:00:00.000Z' }), /products|report|input/)
})

test('readiness aggregates every delivery product', () => {
  const first = buildPassedDelivery('product-1')
  const second = buildPassedDelivery('product-2')
  const delivery = agentDeliveryContractSchema.parse({ ...first, products: [...first.products, ...second.products] })
  const readiness = buildAgentPublishReadiness(inputFor(delivery))
  assert.equal(readiness.status, 'publish-ready')
  assert.equal(readiness.products.length, 2)

  const blockedSecond = setCheck(delivery.products[1]!, 'title.selected', 'needs-human')
  const blockedDelivery = agentDeliveryContractSchema.parse({ ...delivery, products: [delivery.products[0]!, blockedSecond] })
  const blocked = buildAgentPublishReadiness(inputFor(blockedDelivery))
  assert.equal(blocked.status, 'draft')
  assert.equal(blocked.checklistStatus, 'needs-human')
})

test('readiness binds the production attempt and exact planned asset hashes', () => {
  const input = inputFor()
  const readiness = buildAgentPublishReadiness({ ...input, productionAttempt: 2 })
  assert.equal(readiness.productionAttempt, 2)
  assert.throws(
    () => verifyAgentPublishReadiness(readiness, { ...input, productionAttempt: 3 }),
    /production attempt does not match/,
  )
  assert.throws(
    () => verifyAgentPublishReadiness(readiness, { ...input, productionAttempt: 2, assetHashes: { ...input.assetHashes, [Object.keys(input.assetHashes)[0]!]: 'f'.repeat(64) } }),
    /asset hashes do not match/,
  )
})

test('restarted production rejects legacy readiness without attempt and asset hash binding', () => {
  const input = inputFor()
  const legacyAttemptOneShape = buildAgentPublishReadiness({ ...input, productionAttempt: 2 }, { includeAttemptBinding: false })
  assert.equal(legacyAttemptOneShape.productionAttempt, undefined)
  assert.equal(legacyAttemptOneShape.assetHashes, undefined)
  assert.throws(
    () => verifyAgentPublishReadiness(legacyAttemptOneShape, { ...input, productionAttempt: 2 }),
    /requires production attempt and asset hash binding/,
  )
})

test('attempt-one legacy receipts remain verifiable while new receipts bind attempt and hashes', () => {
  const input = inputFor()
  const legacyAttemptOneShape = buildAgentPublishReadiness(input, { includeAttemptBinding: false })
  assert.equal(legacyAttemptOneShape.productionAttempt, undefined)
  assert.equal(legacyAttemptOneShape.assetHashes, undefined)
  assert.doesNotThrow(() => verifyAgentPublishReadiness(legacyAttemptOneShape, input))
  assert.throws(
    () => buildAgentPublishReadiness({ ...input, assetHashes: {} }),
    /must cover planned assets exactly/,
  )
  assert.throws(
    () => buildAgentPublishReadiness({ ...input, assetHashes: { ...input.assetHashes, unknown: sha256('unknown') } }),
    /must cover planned assets exactly/,
  )
  assert.throws(
    () => buildAgentPublishReadiness({ ...input, assetHashes: { ...input.assetHashes, [Object.keys(input.assetHashes)[0]!]: 'not-a-hash' } }),
    /must be SHA-256 values/,
  )
})

test('legacy-unverified readiness is stable, schema-valid, and verified without business input', () => {
  const legacy = createLegacyAgentPublishReadiness(now)
  assert.equal(legacy.status, 'legacy-unverified')
  assert.equal(legacy.checklistStatus, 'not-evaluated')
  assert.equal(legacy.preflightStatus, 'not-evaluated')
  assert.deepEqual(legacy.products, [])
  assert.deepEqual(legacy.blockers, [])
  assert.deepEqual(createLegacyAgentPublishReadiness(now), legacy)
  assert.equal(AgentPublishReadinessSchema.safeParse(legacy).success, true)
  assert.doesNotThrow(() => verifyAgentPublishReadiness(legacy, inputFor()))
  assert.throws(() => verifyAgentPublishReadiness({ ...legacy, evidenceHash: '0'.repeat(64) }, inputFor()), /evidenceHash/)
  assert.throws(() => verifyAgentPublishReadiness({ ...legacy, reportHash: '0'.repeat(64) }, inputFor()), /reportHash/)
})
