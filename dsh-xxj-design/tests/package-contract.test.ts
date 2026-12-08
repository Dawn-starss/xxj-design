import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as api from '../src/index.ts'
import * as collectionApi from '../src/collection/index.ts'

const packageJson = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as Record<string, unknown>
const skill = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8')

test('package entry points and scene APIs are publicly exported', () => {
  assert.equal(packageJson.main, './dist/index.js')
  assert.equal(packageJson.types, './dist/index.d.ts')
  const exportsMap = packageJson.exports as Record<string, { types?: string; import?: string }>
  assert.equal(exportsMap['.']?.import, './dist/index.js')
  assert.equal(exportsMap['./tools']?.import, './dist/tools/index.js')
  assert.equal(exportsMap['./collection']?.import, './dist/collection/index.js')
  assert.equal(typeof api.createSceneCanvas, 'function')
  assert.equal(typeof api.getSceneVariantForRole, 'function')
  assert.equal(typeof api.buildPrompt, 'function')
  assert.equal(typeof api.generateBatch, 'function')
  assert.equal(typeof api.SeedreamImagesTransport, 'function')
  assert.equal(typeof api.renderSeedreamPrompt, 'function')
  assert.equal(typeof api.requestSeedreamImageSize, 'function')
  for (const name of [
    'createAgentTaskState',
    'transitionAgentTask',
    'selectDirectionFromRealSamples',
    'canStartAgentProduction',
    'getNextAgentTaskAction',
    'askUserOnce',
    'submitUserAnswers',
    'buildAgentPackageManifest',
    'buildAgentCompletePackageManifest',
    'migrateAgentTaskStateFromV12',
    'createAgentTaskId',
    'restoreAgentTaskState',
    'migrateAgentTaskStateFromV6',
    'migrateAgentTaskStateFromV7',
    'produceVerifiedAgentDirectionSampleSet',
    'verifyAgentDirectionSampleEvidence',
    'verifyDirectionSampleReviews',
    'verifySourceImages',
    'verifyAgentAssetReferences',
    'runAgentProduction',
    'createAgentZipPackage',
    'createAgentFileCleanupToken',
    'safelyRemoveAgentFile',
    'createAgentCompletePackage',
    'cleanupAgentCompletePackage',
    'readAgentPackageContactSheetMetadata',
    'assertAgentPackageContactSheetMetadata',
    'buildAgentPackageContactSheet',
    'verifyAgentPackageContactSheet',
    'assertRealDirectoryChain',
    'createAgentPackageDirectory',
    'verifyAgentPackagePath',
    'verifyAgentPackagePathSync',
    'assertTrustedAgentTaskState',
    'analyzeAgentProductGroups',
    'normalizeAgentProductAnalyses',
    'intakeAgentImages',
    'createAgentTaskFromImages',
    'groupAgentProducts',
    'groupAgentProductsWithSemanticGrouper',
    'intakeVerifiedSourceImages',
    'createAgentTaskStateFromVerifiedSourceImages',
    'FileAgentTaskStateStore',
    'MemoryAgentTaskStateAnchor',
  ] as const) {
    assert.equal(typeof api[name], 'function', 'missing public agent API: ' + name)
  }
  assert.equal(api.LEGACY_AGENT_TASK_SCHEMA_VERSION, 6)
  assert.equal(api.PREVIOUS_AGENT_TASK_SCHEMA_VERSION, 7)
  assert.equal(api.AGENT_TASK_SCHEMA_VERSION, 14)
  assert.equal(api.AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION, 13)
  assert.equal(api.AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION, 12)
  assert.equal(api.AGENT_DIRECTION_SAMPLE_EVIDENCE_SCHEMA_VERSION, 1)
  assert.equal(typeof api.tools.createAgentIntakeTools, 'function')
  assert.equal(typeof api.tools.createAgentAnalysisTools, 'function')
  assert.equal(typeof api.tools.createAgentDirectionSampleTools, 'function')
  assert.equal(typeof api.tools.createAgentQuestionTools, 'function')
  assert.equal(typeof api.tools.createAgentProductionTools, 'function')
  assert.equal(typeof collectionApi.runOfflineCollectionPipeline, 'function')
  assert.equal(typeof api.runOfflineCollectionPipeline, 'function')
  assert.equal(typeof api.canonicalize, 'function')
  assert.equal(typeof api.stableJson, 'function')
  assert.equal(typeof api.deterministicId, 'function')
})

test('complete-v1 manifests require every artifact and contents hash while legacy manifests remain unchanged', () => {
  const hash = 'a'.repeat(64)
  const descriptor = (kind: 'contact-sheet' | 'copy' | 'review' | 'sources' | 'provider-usage', path: string) => ({ kind, path, size: 1, hash })
  const legacy = {
    schemaVersion: 12, taskId: 'task', baseRevision: 1, baseStateHash: hash,
    packagePath: '/package', packageHash: hash, createdAt: '2026-12-02T08:00:00.000Z',
    reviewStatus: 'passed', productIds: ['product-1'],
    assets: [{ assetId: 'asset-1', productId: 'product-1', role: 'main-square', path: '/asset.png', hash, width: 16, height: 16 }],
  }
  const parsedLegacy = api.agentPackageManifestSchema.parse(legacy)
  assert.equal(Object.hasOwn(parsedLegacy, 'packageFormat'), false)
  assert.equal(Object.hasOwn(parsedLegacy, 'artifacts'), false)
  assert.equal(Object.hasOwn(parsedLegacy, 'contentsHash'), false)
  const complete = {
    ...legacy, schemaVersion: 14, packageFormat: 'complete-v1', contentsHash: hash,
    artifacts: {
      directory: { path: '/package', treeHash: hash, fileCount: 8 },
      previews: [descriptor('contact-sheet', '/package/contact-sheet.jpg')],
      evidence: [descriptor('copy', '/package/copy.json'), descriptor('review', '/package/review.json'), descriptor('sources', '/package/source-manifest.json'), descriptor('provider-usage', '/package/provider-usage.json')],
      contentsHash: hash,
    },
  }
  assert.equal(api.agentPackageManifestSchema.safeParse(complete).success, true)
  for (const field of ['artifacts', 'contentsHash'] as const) {
    const incomplete: Record<string, unknown> = { ...complete }
    delete incomplete[field]
    assert.equal(api.agentPackageManifestSchema.safeParse(incomplete).success, false, field + ' must be required')
  }
  assert.equal(api.agentPackageManifestSchema.safeParse({ ...complete, schemaVersion: 12 }).success, false)
  assert.equal(api.agentPackageManifestSchema.safeParse({ ...legacy, contentsHash: hash }).success, false)
})

test('image runtime pins its private child-process Sharp dependency', () => {
  const dependencies = packageJson.dependencies as Record<string, string>
  assert.equal(dependencies.sharp, '0.35.5')
})

test('package distribution includes built entry points and builds before packing', () => {
  const files = packageJson.files as string[]
  const scripts = packageJson.scripts as Record<string, string>
  assert.ok(files.includes('dist/'))
  assert.ok(files.includes('README.md'))
  assert.ok(files.includes('SKILL.md'))
  assert.equal(scripts.prepack, 'npm run build')
})

test('npm pack uses an isolated temporary build and contains every public runtime entry point', () => {
  const projectRoot = fileURLToPath(new URL('..', import.meta.url))
  const workspace = mkdtempSync(join(tmpdir(), 'dsh-xxj-design-pack-'))
  const staging = join(workspace, 'package')
  const destination = join(workspace, 'tarballs')
  try {
    mkdirSync(staging)
    mkdirSync(destination)
    for (const entry of ['package.json', 'README.md', 'SKILL.md']) {
      cpSync(join(projectRoot, entry), join(staging, entry))
    }

    const tscCli = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url))
    execFileSync(process.execPath, [tscCli, '-p', join(projectRoot, 'tsconfig.build.json'), '--outDir', join(staging, 'dist')], {
      cwd: projectRoot,
      timeout: 120000,
      stdio: 'pipe',
    })

    const npmCli = process.env.npm_execpath
    const command = npmCli ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm')
    const args = npmCli
      ? [npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', destination]
      : ['pack', '--ignore-scripts', '--json', '--pack-destination', destination]
    const output = execFileSync(command, args, {
      cwd: staging,
      encoding: 'utf8',
      timeout: 120000,
      ...(npmCli ? {} : { shell: true }),
    })
    const [packed] = JSON.parse(output) as { filename: string; files: { path: string }[] }[]
    assert.ok(packed)
    const paths = new Set(packed.files.map((file) => file.path))
    for (const entry of ['dist/index.js', 'dist/index.d.ts', 'dist/tools/index.js', 'dist/tools/index.d.ts', 'dist/collection/index.js', 'dist/collection/index.d.ts', 'dist/image-runtime/index.js', 'dist/image-runtime/client.js', 'dist/image-runtime/child.js', 'dist/image-runtime/runtime-installer.js', 'README.md', 'SKILL.md']) {
      assert.ok(paths.has(entry), 'missing packed entry: ' + entry)
    }
    assert.ok(statSync(join(destination, packed.filename)).size > 0)
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
})

test('skill metadata is machine-readable and keeps the offline boundary explicit', () => {
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/)
  assert.ok(frontmatter)
  assert.match(frontmatter[1]!, /^name: dsh-xxj-design$/m)
  assert.match(frontmatter[1]!, /^version: \d+\.\d+\.\d+$/m)
  assert.match(frontmatter[1]!, /^description: .+/m)
  assert.match(frontmatter[1]!, /^allowed-tools: .+/m)
  assert.match(skill, /不访问真实淘宝/)
  assert.match(skill, /run_generation 必须显式注入 runner/)
})
