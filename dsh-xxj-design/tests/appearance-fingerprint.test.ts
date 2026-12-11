import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { sha256 } from '../src/core/hash.ts'
import { computeAppearanceFingerprint } from '../src/image-runtime/operations/appearance.ts'

const directory = mkdtempSync(join(tmpdir(), 'dsh-appearance-fingerprint-'))
after(() => rmSync(directory, { recursive: true, force: true }))

async function image(name: string, options: { background: string; product: string; composition: 'center' | 'left'; textured?: boolean }): Promise<{ path: string; hash: string }> {
  const size = 96
  const productWidth = 36
  const productHeight = 30
  const top = 33
  const left = options.composition === 'center' ? Math.floor((size - productWidth) / 2) : 12
  const base = sharp({ create: { width: size, height: size, channels: 3, background: options.background } })
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: options.product } }).png().toBuffer()
  const composed = await base.composite([{ input: product, left, top }]).removeAlpha().raw().toBuffer()
  const output = Buffer.from(composed)
  if (options.textured) {
    for (let pixel = 0; pixel < size * size; pixel += 1) {
      const x = pixel % size
      const y = Math.floor(pixel / size)
      const inside = x >= left && x < left + productWidth && y >= top && y < top + productHeight
      if (!inside) continue
      // A 2px weave survives the 96→64 analysis resize; 1px alternation averages out.
      const weave = (Math.floor(x / 2) + Math.floor(y / 2)) % 2 === 0 ? 12 : -12
      for (let channel = 0; channel < 3; channel += 1) {
        output[pixel * 3 + channel] = Math.max(0, Math.min(255, output[pixel * 3 + channel]! + weave))
      }
    }
  }
  const bytes = await sharp(output, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer()
  const path = join(directory, name + '.png')
  writeFileSync(path, bytes)
  return { path, hash: sha256(bytes) }
}

test('the fingerprint captures background, composition, lighting and texture', async () => {
  const flat = await image('flat-center', { background: '#FFFFFF', product: '#202124', composition: 'center' })
  const flatFingerprint = await computeAppearanceFingerprint({ imagePath: flat.path, expectedHash: flat.hash })
  assert.ok(flatFingerprint.palette.length >= 2)
  assert.match(flatFingerprint.palette[0]!, /^#[0-9A-F]{6}$/)
  assert.equal(flatFingerprint.background, 'flat')
  assert.equal(flatFingerprint.composition, 'centered')
  assert.equal(flatFingerprint.lighting, 'even')

  const textured = await image('textured-left', { background: '#FFFFFF', product: '#C8A97E', composition: 'left', textured: true })
  const texturedFingerprint = await computeAppearanceFingerprint({ imagePath: textured.path, expectedHash: textured.hash })
  assert.equal(texturedFingerprint.composition, 'off-center')
  assert.notEqual(texturedFingerprint.texture, 'smooth')
})

test('dark backgrounds are classified as dark and the hash is enforced', async () => {
  const dark = await image('dark', { background: '#111111', product: '#C9A96A', composition: 'center' })
  const fingerprint = await computeAppearanceFingerprint({ imagePath: dark.path, expectedHash: dark.hash })
  assert.equal(fingerprint.background, 'dark')
  await assert.rejects(computeAppearanceFingerprint({ imagePath: dark.path, expectedHash: '0'.repeat(64) }), /hash does not match/)
})

test('alpha images are rejected instead of guessed', async () => {
  const path = join(directory, 'alpha.png')
  writeFileSync(path, await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 0.5 } } }).png().toBuffer())
  await assert.rejects(computeAppearanceFingerprint({ imagePath: path }), /alpha/)
})
