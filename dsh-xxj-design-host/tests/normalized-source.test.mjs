import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { sha256 } from 'dsh-xxj-design'

const require = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))
const sharp = require('sharp')
const here = dirname(fileURLToPath(import.meta.url))
const hostRoot = resolve(here, '..')

test('normalized real source is deterministic, square and opaque', async () => {
  const prepared = JSON.parse(execFileSync(process.execPath, [resolve(hostRoot, '.e2e', 'prepare-normalized-source.mjs')], { encoding: 'utf8' }))
  assert.equal(prepared.hash, 'c783d5ee9245b2e8a605e88932c904ed213fb19f5009c47bbf56e204e4dd4cd1')
  assert.equal(prepared.width, 1024)
  assert.equal(prepared.height, 1024)
  const bytes = readFileSync(prepared.outputPath)
  assert.equal(sha256(bytes), prepared.hash)
  const metadata = await sharp(bytes).metadata()
  assert.equal(metadata.width, 1024)
  assert.equal(metadata.height, 1024)
  assert.equal(metadata.hasAlpha, false)
})
