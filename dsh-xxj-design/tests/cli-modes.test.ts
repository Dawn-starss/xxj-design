import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { directionChoiceFor } from './helpers/pipeline.ts'

const execFileAsync = promisify(execFile)

async function createFixture(path: string): Promise<void> {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#e8ddcf"/><path d="M250 470 L650 470 L700 980 L200 980 Z" fill="#8b5e3c"/><path d="M330 470 C330 220 570 220 570 470" fill="none" stroke="#5d4037" stroke-width="28"/></svg>'
  await sharp(Buffer.from(svg)).png().toFile(path)
}

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd() })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? -1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

test('CLI explore emits selectable candidates and no assets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-modes-'))
  try {
    const imagePath = join(directory, 'bag.png')
    const outputDir = join(directory, 'explore-out')
    await createFixture(imagePath)
    const result = await runCli([
      '--image', imagePath,
      '--out', outputDir,
      '--category', 'bag',
      '--product', 'cli-product',
      '--mode', 'explore',
      '--no-learning',
    ])
    assert.equal(result.code, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.mode, 'explore')
    assert.equal(output.state, 'awaiting-direction-selection')
    assert.equal(output.awaitingUserSelection, true)
    assert.equal(output.assetCount, 0)
    assert.equal(output.directionCandidateCount, 3)
    assert.deepEqual((await readdir(outputDir)).sort(), ['direction-candidates.json', 'manifest.json', 'sales-strategy.json'])
    const manifest = JSON.parse(await readFile(join(outputDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.mode, 'explore')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('CLI defaults to production and fails closed without a selected direction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-gate-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    const result = await runCli([
      '--image', imagePath,
      '--out', join(directory, 'production-out'),
      '--category', 'bag',
      '--product', 'cli-product',
      '--no-learning',
    ])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /confirmed direction choice is required before generation/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('CLI rejects an invalid interaction mode', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-invalid-mode-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    const result = await runCli([
      '--image', imagePath,
      '--out', join(directory, 'invalid-out'),
      '--mode', 'invalid',
    ])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /--mode must be explore, production, or refine/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('CLI production succeeds only with an explicit selected direction', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-cli-production-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    const directionChoice = await directionChoiceFor(imagePath, 'bag', 'cli-product')
    const result = await runCli([
      '--image', imagePath,
      '--out', join(directory, 'production-out'),
      '--category', 'bag',
      '--product', 'cli-product',
      '--mode', 'production',
      '--direction-choice', JSON.stringify(directionChoice),
      '--main-count', '1',
      '--detail-count', '0',
      '--no-learning',
    ])
    assert.equal(result.code, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.mode, 'production')
    assert.equal(output.state, 'completed')
    assert.equal(output.directionSelectionStatus, 'selected')
    assert.equal(output.assetCount, 2)
    assert.equal(output.attempts, 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
