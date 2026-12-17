import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import test, { type TestContext } from 'node:test'
import sharp from 'sharp'
import { sha256 } from '../src/core/hash.ts'
import type { AgentTaskState, VerifiedAgentPackageManifest } from '../src/agent/interaction.ts'
import {
  buildAgentPackageArtifactsFromSnapshot,
  buildAgentPackageEntries,
  buildCompleteAgentPackageEntries,
  buildStoredZip,
  getAgentPackageContentsHash,
  packageAssetEntryName,
  packageSourceEntryName,
  readAgentPackageDirectorySnapshot,
  verifyAgentPackageArtifacts,
  verifyAgentPackageArtifactsFromSnapshotAsync,
  verifyAgentPackageArtifactsFromSnapshotSync,
  verifyAgentPackageArtifactsSync,
  verifyAgentPackageBytes,
  verifyCompleteAgentPackageEntries,
  verifyCompleteAgentPackageEntriesAsync,
  type StoredZipEntry,
} from '../src/agent/packageArchive.ts'
import { createAgentPackageDirectory } from '../src/agent/packageDirectory.ts'
import {
  buildAgentPackageContactSheet,
  readAgentPackageContactSheetMetadata,
} from '../src/agent/packagePreview.ts'

const createdAt = '2026-12-06T12:00:00.000Z'
const png = (color: string): Promise<Buffer> => sharp({
  create: { width: 32, height: 32, channels: 3, background: color },
}).png().toBuffer()

interface Fixture {
  readonly directory: string
  readonly state: AgentTaskState
  readonly assetBytes: Buffer[]
}

async function fixture(t: TestContext): Promise<Fixture> {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-complete-package-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const sources = await Promise.all([
    png('#ff0000').then(async (data) => {
      const path = join(directory, 'source-a.png')
      writeFileSync(path, data)
      return { id: 'source-a', path, hash: sha256(data), width: 32, height: 32 }
    }),
    png('#00ff00').then(async (data) => {
      const path = join(directory, 'source-b.png')
      writeFileSync(path, data)
      return { id: 'source-b', path, hash: sha256(data), width: 32, height: 32 }
    }),
    png('#0000ff').then(async (data) => {
      const path = join(directory, 'source-unreferenced.png')
      writeFileSync(path, data)
      return { id: 'source-unreferenced', path, hash: sha256(data), width: 32, height: 32 }
    }),
  ])
  const assetBytes = await Promise.all([png('#111111'), png('#777777'), png('#eeeeee')])
  const assets = await Promise.all(assetBytes.map(async (data, index) => {
    const assetId = 'asset-' + String(index + 1)
    const path = join(directory, assetId + '.png')
    writeFileSync(path, data)
    return {
      assetId,
      productId: index === 2 ? 'product-b' : 'product-a',
      role: index === 0 ? 'hero' : index === 1 ? 'detail' : 'lifestyle',
      path,
      hash: sha256(data),
      width: 32,
      height: 32,
    }
  }))
  const skuMatrix = {
    axes: [{ key: 'color', name: '颜色', values: [{ value: 'black', label: '黑色' }] }],
    variants: [{ id: 'variant-1', values: { color: 'black' }, assetIds: ['asset-1'] }],
  }
  const state = {
    schemaVersion: 12,
    taskId: 'task-complete',
    revision: 7,
    groups: [{ productId: 'product-a' }, { productId: 'product-b' }],
    sourceImages: sources,
    assets,
    productionAttempt: 2,
    review: { status: 'passed', assetIds: assets.map((asset) => asset.assetId) },
    productionRun: {
      taskId: 'task-complete',
      attempt: 2,
      sourceImages: sources,
      assets,
      execution: {
        mode: 'local',
        primaryProvider: 'comfyui',
        routes: assets.map((asset) => ({
          assetId: asset.assetId,
          assetHash: asset.hash,
          providerId: 'comfyui',
          attempts: ['comfyui'],
          fallbackUsed: false,
          cloudCalls: 0,
        })),
      },
    },
    delivery: {
      contractVersion: 1,
      createdAt,
      products: [
        {
          productId: 'product-a',
          copy: { strategy: { titleCandidates: [{ id: 'title-a', text: 'Title A' }] } },
          specifications: { skuMatrix },
          imagePlan: { items: [{ sourceImageId: 'source-a' }, { sourceImageId: 'source-b' }] },
          skuSourceMap: [],
        },
        {
          productId: 'product-b',
          copy: { strategy: { titleCandidates: [{ id: 'title-b', text: 'Title B' }] } },
          specifications: {},
          imagePlan: { items: [{ sourceImageId: 'source-a' }] },
          skuSourceMap: [],
        },
      ],
    },
  } as unknown as AgentTaskState
  return { directory, state, assetBytes }
}

function entry(entries: readonly StoredZipEntry[], name: string): StoredZipEntry {
  const found = entries.find((candidate) => candidate.name === name)
  assert.ok(found, 'missing fixture entry: ' + name)
  return found
}

function replaceEntry(entries: readonly StoredZipEntry[], name: string, data: Buffer): StoredZipEntry[] {
  return entries.map((candidate) => candidate.name === name ? { name, data } : candidate)
}

function refreshContents(entries: readonly StoredZipEntry[]): StoredZipEntry[] {
  const parsed = JSON.parse(entry(entries, 'package-contents.json').data.toString('utf8')) as Record<string, unknown>
  const members = entries.filter((candidate) => candidate.name !== 'package-contents.json')
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  parsed.entries = members.map((member) => ({ name: member.name, size: member.data.length, sha256: sha256(member.data) }))
  const preview = members.find((member) => member.name === 'preview/contact-sheet.jpg')
  assert.ok(preview)
  parsed.previews = [{ kind: 'contact-sheet', path: preview.name, size: preview.data.length, hash: sha256(preview.data) }]
  return replaceEntry(entries, 'package-contents.json', Buffer.from(JSON.stringify(parsed, null, 2) + '\n', 'utf8'))
}

test('complete entries contain the exact complete-v1 members and frozen evidence', async (t) => {
  const { state } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const sortedSources = [...state.sourceImages].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  assert.deepEqual(entries.map((item) => item.name), [
    ...state.assets.map((asset, index) => packageAssetEntryName(index, asset)),
    ...sortedSources.map((source, index) => packageSourceEntryName(index, source.id, source.path)),
    'delivery.json',
    'sku-matrix.json',
    'copy.json',
    'review.json',
    'source-manifest.json',
    'provider-usage.json',
    'preview/contact-sheet.jpg',
    'package-contents.json',
  ])
  assert.deepEqual(JSON.parse(entry(entries, 'review.json').data.toString('utf8')), state.review)
  assert.deepEqual(JSON.parse(entry(entries, 'provider-usage.json').data.toString('utf8')), state.productionRun?.execution)
  assert.deepEqual(JSON.parse(entry(entries, 'source-manifest.json').data.toString('utf8')), {
    contractVersion: 1,
    taskId: state.taskId,
    productionAttempt: state.productionAttempt,
    sources: sortedSources,
  })
  assert.deepEqual(JSON.parse(entry(entries, 'copy.json').data.toString('utf8')), {
    contractVersion: 1,
    products: state.delivery?.products.map((product) => ({ productId: product.productId, copy: product.copy })),
  })
  const contents = JSON.parse(entry(entries, 'package-contents.json').data.toString('utf8')) as {
    packageFormat: string
    contentsHash?: string
    entries: Array<{ name: string; size: number; sha256: string }>
    evidence: Array<{ kind: string; path: string }>
    previews: Array<{ kind: string; path: string }>
  }
  assert.equal(contents.packageFormat, 'complete-v1')
  assert.equal('contentsHash' in contents, false)
  assert.equal(contents.entries.some((member) => member.name === 'package-contents.json'), false)
  assert.deepEqual(contents.entries, entries.filter((item) => item.name !== 'package-contents.json')
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    .map((item) => ({ name: item.name, size: item.data.length, sha256: sha256(item.data) })))
  assert.deepEqual(contents.evidence.map((item) => item.kind), ['copy', 'review', 'sources', 'provider-usage'])
  assert.deepEqual(contents.previews.map((item) => item.path), ['preview/contact-sheet.jpg'])
  verifyCompleteAgentPackageEntries(state, entries, createdAt)
  await verifyCompleteAgentPackageEntriesAsync(state, entries, createdAt)
})

test('legacy package entries remain the default and do not gain complete-v1 evidence', async (t) => {
  const { state } = await fixture(t)
  const entries = await buildAgentPackageEntries(state, createdAt)
  assert.equal(entries.some((item) => item.name === 'copy.json' || item.name === 'review.json' || item.name.startsWith('preview/')), false)
  assert.equal(entries.filter((item) => item.name.startsWith('sources/')).length, 2)
  assert.equal(entry(entries, 'package-contents.json').data.toString('utf8').includes('complete-v1'), false)
})

test('contact sheet covers every asset and any decode failure is fatal', async (t) => {
  const { state, assetBytes } = await fixture(t)
  const previewAssets = state.assets.map((asset, index) => ({ asset, data: assetBytes[index]! }))
  const preview = await buildAgentPackageContactSheet(previewAssets)
  assert.equal(preview.readUInt16BE(0), 0xffd8)
  assert.equal(preview.readUInt16BE(preview.length - 2), 0xffd9)
  const metadata = readAgentPackageContactSheetMetadata(preview)
  assert.deepEqual(metadata.assets.map((asset) => ({ assetId: asset.assetId, productId: asset.productId, role: asset.role })), state.assets.map((asset) => ({
    assetId: asset.assetId,
    productId: asset.productId,
    role: asset.role,
  })))
  assert.equal(metadata.assets.length, state.assets.length)
  const invalidBytes = Buffer.from('not an image')
  await assert.rejects(buildAgentPackageContactSheet([
    { asset: { ...state.assets[0]!, hash: sha256(invalidBytes) }, data: invalidBytes },
  ]), /could not decode asset/)
})

test('missing production execution or review evidence fails closed', async (t) => {
  const { state } = await fixture(t)
  const noExecution = {
    ...state,
    productionRun: { ...state.productionRun!, execution: undefined },
  } as unknown as AgentTaskState
  await assert.rejects(buildCompleteAgentPackageEntries(noExecution, createdAt), /production execution evidence/)
  const noReview = { ...state, review: undefined } as unknown as AgentTaskState
  await assert.rejects(buildCompleteAgentPackageEntries(noReview, createdAt), /review evidence/)
})

test('complete verification rejects tampered, missing, and extra members', async (t) => {
  const { state } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const assetName = packageAssetEntryName(0, state.assets[0]!)
  const tamperedAsset = replaceEntry(entries, assetName, Buffer.from('tampered'))
  assert.throws(() => verifyCompleteAgentPackageEntries(state, tamperedAsset, createdAt), /contents|asset bytes/)
  assert.throws(() => verifyCompleteAgentPackageEntries(state, entries.filter((item) => item.name !== 'review.json'), createdAt), /member set/)
  assert.throws(() => verifyCompleteAgentPackageEntries(state, [...entries, { name: 'extra.txt', data: Buffer.from('extra') }], createdAt), /member set/)
  const tamperedEvidence = refreshContents(replaceEntry(entries, 'provider-usage.json', Buffer.from('{}\n')))
  assert.throws(() => verifyCompleteAgentPackageEntries(state, tamperedEvidence, createdAt), /evidence/)
})

test('contact sheet verification rejects incomplete coverage even with refreshed member metadata', async (t) => {
  const { state, assetBytes } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const incomplete = await buildAgentPackageContactSheet([{ asset: state.assets[0]!, data: assetBytes[0]! }])
  const changed = refreshContents(replaceEntry(entries, 'preview/contact-sheet.jpg', incomplete))
  assert.throws(() => verifyCompleteAgentPackageEntries(state, changed, createdAt), /coverage|member set/)
})

test('async complete verification rejects JPEG pixel tampering with intact coverage metadata', async (t) => {
  const { state } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const preview = Buffer.from(entry(entries, 'preview/contact-sheet.jpg').data)
  preview[preview.length - 3] = preview[preview.length - 3]! ^ 0x01
  const changed = refreshContents(replaceEntry(entries, 'preview/contact-sheet.jpg', preview))
  verifyCompleteAgentPackageEntries(state, changed, createdAt)
  await assert.rejects(verifyCompleteAgentPackageEntriesAsync(state, changed, createdAt), /not deterministic/)
})

test('contentsHash is stable and optional complete ZIP verification is strict', async (t) => {
  const { state } = await fixture(t)
  const first = await buildCompleteAgentPackageEntries(state, createdAt)
  const second = await buildCompleteAgentPackageEntries(state, createdAt)
  assert.equal(getAgentPackageContentsHash(first), getAgentPackageContentsHash(second))
  assert.equal(getAgentPackageContentsHash(first), sha256(entry(first, 'package-contents.json').data))
  verifyAgentPackageBytes(state, buildStoredZip(first, createdAt), createdAt, undefined, true)
  const missingReview = first.filter((item) => item.name !== 'review.json')
  assert.throws(() => verifyAgentPackageBytes(state, buildStoredZip(missingReview, createdAt), createdAt, undefined, true), /member set/)
})

test('directory snapshots preserve on-disk createdAt and derive artifacts from the same member bytes', async (t) => {
  const { directory, state } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const packageDirectory = join(directory, 'package')
  for (const member of entries) {
    const target = join(packageDirectory, member.name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, member.data)
  }
  const snapshot = await readAgentPackageDirectorySnapshot(packageDirectory)
  assert.equal(snapshot.createdAt, createdAt)
  assert.equal(snapshot.entries.length, entries.length)
  const artifacts = buildAgentPackageArtifactsFromSnapshot(state, snapshot)
  assert.equal(artifacts.directory.fileCount, entries.length)
  assert.equal(artifacts.contentsHash, getAgentPackageContentsHash(entries))
  verifyAgentPackageArtifactsFromSnapshotSync(state, artifacts, snapshot, createdAt)
  await verifyAgentPackageArtifactsFromSnapshotAsync(state, artifacts, snapshot, createdAt)
})

test('artifact verification reads each directory member only once per invocation', async (t) => {
  const { directory, state } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const packageDirectory = join(directory, 'package')
  for (const member of entries) {
    const target = join(packageDirectory, member.name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, member.data)
  }
  const snapshot = await readAgentPackageDirectorySnapshot(packageDirectory)
  const artifacts = buildAgentPackageArtifactsFromSnapshot(state, snapshot)
  const originalSyncRead = fs.readFileSync
  let syncReads = 0
  fs.readFileSync = ((...args: unknown[]) => {
    const path = String(args[0])
    if (path === packageDirectory || path.startsWith(packageDirectory + '/') || path.startsWith(packageDirectory + '\\')) {
      syncReads += 1
      if (syncReads > entries.length) throw new Error('package directory was read more than once')
    }
    return Reflect.apply(originalSyncRead, fs, args)
  }) as typeof fs.readFileSync
  syncBuiltinESMExports()
  try {
    verifyAgentPackageArtifactsSync(state, artifacts, createdAt)
  } finally {
    fs.readFileSync = originalSyncRead
    syncBuiltinESMExports()
  }
  assert.equal(syncReads, entries.length)

  const originalAsyncRead = fsPromises.readFile
  let asyncReads = 0
  fsPromises.readFile = (async (...args: unknown[]) => {
    const path = String(args[0])
    if (path === packageDirectory || path.startsWith(packageDirectory + '/') || path.startsWith(packageDirectory + '\\')) {
      asyncReads += 1
      if (asyncReads > entries.length) throw new Error('package directory was read more than once')
    }
    return Reflect.apply(originalAsyncRead, fsPromises, args)
  }) as typeof fsPromises.readFile
  syncBuiltinESMExports()
  try {
    await verifyAgentPackageArtifacts(state, artifacts, createdAt)
  } finally {
    fsPromises.readFile = originalAsyncRead
    syncBuiltinESMExports()
  }
  assert.equal(asyncReads, entries.length)
})

test('staging cleanup-token creation failure removes the empty staging directory and permits retry', async (t) => {
  const { directory, state } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const destination = join(directory, 'package')
  const originalLstat = fsPromises.lstat
  let injected = false
  fsPromises.lstat = (async (...args: unknown[]) => {
    const path = String(args[0])
    if (!injected && existsSync(path) && basename(path).startsWith('.package.tmp-')) {
      injected = true
      throw Object.assign(new Error('injected staging cleanup-token failure'), { code: 'EIO' })
    }
    return Reflect.apply(originalLstat, fsPromises, args)
  }) as typeof fsPromises.lstat
  syncBuiltinESMExports()
  const options = {
    entries,
    buildManifest: async (publication: { snapshot: { path: string } }) => ({ packagePath: publication.snapshot.path }) as VerifiedAgentPackageManifest,
  }
  try {
    await assert.rejects(createAgentPackageDirectory(state, destination, createdAt, options), /injected staging cleanup-token failure/)
  } finally {
    fsPromises.lstat = originalLstat
    syncBuiltinESMExports()
  }
  assert.equal(injected, true)
  assert.equal(existsSync(destination), false)
  assert.equal(readdirSync(directory).some((name) => name.startsWith('.package.tmp-')), false)
  await createAgentPackageDirectory(state, destination, createdAt, options)
  assert.equal(existsSync(join(destination, 'package-contents.json')), true)
})

test('reservation cleanup-token creation failure removes the empty destination and permits retry', async (t) => {
  const { directory, state } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const destination = join(directory, 'package')
  const originalLstat = fsPromises.lstat
  let injected = false
  fsPromises.lstat = (async (...args: unknown[]) => {
    const path = String(args[0])
    if (!injected && path === destination && existsSync(path)) {
      injected = true
      throw Object.assign(new Error('injected reservation cleanup-token failure'), { code: 'EIO' })
    }
    return Reflect.apply(originalLstat, fsPromises, args)
  }) as typeof fsPromises.lstat
  syncBuiltinESMExports()
  const options = {
    entries,
    buildManifest: async (publication: { snapshot: { path: string } }) => ({ packagePath: publication.snapshot.path }) as VerifiedAgentPackageManifest,
  }
  try {
    await assert.rejects(createAgentPackageDirectory(state, destination, createdAt, options), /injected reservation cleanup-token failure/)
  } finally {
    fsPromises.lstat = originalLstat
    syncBuiltinESMExports()
  }
  assert.equal(injected, true)
  assert.equal(existsSync(destination), false)
  assert.equal(readdirSync(directory).some((name) => name.startsWith('.package.tmp-')), false)
  await createAgentPackageDirectory(state, destination, createdAt, options)
  assert.equal(existsSync(join(destination, 'package-contents.json')), true)
})

test('artifact verification checks only the directory and validates contentsHash', async (t) => {
  const { directory, state } = await fixture(t)
  const entries = await buildCompleteAgentPackageEntries(state, createdAt)
  const packageDirectory = join(directory, 'package')
  const sortedEntries = [...entries].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  for (const member of sortedEntries) {
    const target = join(packageDirectory, member.name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, member.data)
  }
  const treeHash = sha256('dsh-xxj-design-agent-package-directory-v1\n' + JSON.stringify(sortedEntries.map((member) => ({
    name: member.name,
    size: member.data.length,
    sha256: sha256(member.data),
  }))) + '\n')
  const preview = entry(entries, 'preview/contact-sheet.jpg')
  const evidence = ['copy.json', 'review.json', 'source-manifest.json', 'provider-usage.json'].map((name) => {
    const member = entry(entries, name)
    return {
      kind: name === 'copy.json' ? 'copy' as const
        : name === 'review.json' ? 'review' as const
          : name === 'source-manifest.json' ? 'sources' as const : 'provider-usage' as const,
      path: name,
      size: member.data.length,
      hash: sha256(member.data),
    }
  })
  const artifacts = {
    directory: { path: packageDirectory, treeHash, fileCount: entries.length },
    previews: [{ kind: 'contact-sheet' as const, path: preview.name, size: preview.data.length, hash: sha256(preview.data) }],
    evidence,
    contentsHash: getAgentPackageContentsHash(entries),
  }
  assert.throws(() => verifyAgentPackageArtifactsSync(state, {
    ...artifacts,
    contentsHash: '0'.repeat(64),
  }, createdAt), /contents hash/)
  for (const file of [...state.assets, ...state.sourceImages]) rmSync(file.path, { force: true })
  assert.equal(verifyAgentPackageArtifactsSync(state, artifacts, createdAt), undefined)
  assert.equal(await verifyAgentPackageArtifacts(state, artifacts, createdAt), undefined)
})

test('complete package routes bind explicit delivery evidence per asset', async (t) => {
  const { state } = await fixture(t)
  const explicit = structuredClone(state) as AgentTaskState
  explicit.delivery = {
    ...explicit.delivery!,
    products: explicit.delivery!.products.map((product) => ({
      ...product,
      imagePlan: {
        ...product.imagePlan,
        items: explicit.assets
          .filter((asset) => asset.productId === product.productId)
          .map((asset) => ({
            id: asset.assetId,
            role: asset.role,
            processingRoute: 'source-preserving-layout' as const,
          })),
      },
    })),
  } as unknown as AgentTaskState['delivery']
  explicit.productionRun = {
    ...explicit.productionRun!,
    execution: {
      ...explicit.productionRun!.execution!,
      routes: explicit.productionRun!.execution!.routes.map((route) => ({
        ...route,
        providerId: 'sharp' as const,
        attempts: ['sharp' as const],
        processingRoute: 'source-preserving-layout' as const,
      })),
    },
  }
  const entries = await buildCompleteAgentPackageEntries(explicit, createdAt)
  verifyCompleteAgentPackageEntries(explicit, entries, createdAt)

  const missing = structuredClone(explicit)
  const firstRoute = missing.productionRun!.execution!.routes[0]! as Record<string, unknown>
  delete firstRoute.processingRoute
  delete firstRoute.workflowId
  await assert.rejects(buildCompleteAgentPackageEntries(missing, createdAt), /must declare processingRoute/)
})
