import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { buildFidelityContactSheet } from '../src/evaluation/contactSheet.ts'

test('contact sheet skips missing evidence files and keeps the remaining cells', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-xxj-contact-'))
  try {
    const source = join(dir, 'source.png')
    const output = join(dir, 'contact.jpg')
    await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ffffff' } }).png().toFile(source)
    await buildFidelityContactSheet({
      items: [
        { label: 'SOURCE', path: source },
        { label: 'MISSING SCENE', path: join(dir, 'missing.png') },
      ],
      outputPath: output,
      cellWidth: 120,
      cellHeight: 80,
    })
    const metadata = await sharp(output).metadata()
    assert.equal(metadata.width, 120)
    assert.equal(metadata.height, 116)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
