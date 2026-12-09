import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { composeDetailPage } from '../src/render/detailPage.ts'
import { sha256 } from '../src/core/hash.ts'

async function fixture(directory: string): Promise<{ hero: string; scene: string }> {
  const hero = join(directory, 'hero.png')
  const scene = join(directory, 'scene.png')
  await sharp({ create: { width: 800, height: 800, channels: 3, background: '#F2E7D6' } })
    .composite([{ input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800"><rect x="200" y="200" width="400" height="400" fill="#3A3A3A"/></svg>'), top: 0, left: 0 }])
    .png().toFile(hero)
  await sharp({ create: { width: 800, height: 800, channels: 3, background: '#D8C3A5' } }).png().toFile(scene)
  return { hero, scene }
}

test('detail page composes stacked sections with local text and no alpha', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-page-'))
  try {
    const { hero, scene } = await fixture(directory)
    const outputPath = join(directory, 'page.png')
    const result = await composeDetailPage({
      outputPath,
      width: 1000,
      maxHeight: 20000,
      safeMargin: 0.05,
      minTitleFontSize: 24,
      minBodyFontSize: 16,
      sections: [
        { assetPath: hero, layoutId: 'hero-centered', title: '碎花蝴蝶结发夹（两只装）', subtitle: '布面与金属配件', bullets: ['约 6 cm', '成人通用'] },
        { assetPath: scene, layoutId: 'scene-full-bleed', title: '使用场景', bullets: ['日常通勤佩戴'] },
      ],
    })
    assert.equal(result.width, 1000)
    assert.equal(result.sectionCount, 2)
    assert.ok(result.height > 1000)
    assert.ok(result.height <= 20000)
    assert.equal(result.sectionHeights.length, 2)

    const bytes = await readFile(outputPath)
    const metadata = await sharp(bytes).metadata()
    assert.equal(metadata.width, 1000)
    assert.equal(metadata.height, result.height)
    assert.equal(metadata.hasAlpha, false)
    assert.ok(bytes.length > 4096)

    const again = await composeDetailPage({
      outputPath: join(directory, 'page-2.png'),
      width: 1000,
      maxHeight: 20000,
      safeMargin: 0.05,
      minTitleFontSize: 24,
      minBodyFontSize: 16,
      sections: [
        { assetPath: hero, layoutId: 'hero-centered', title: '碎花蝴蝶结发夹（两只装）', subtitle: '布面与金属配件', bullets: ['约 6 cm', '成人通用'] },
        { assetPath: scene, layoutId: 'scene-full-bleed', title: '使用场景', bullets: ['日常通勤佩戴'] },
      ],
    })
    assert.equal(again.height, result.height, 'same input must compose the same height')
    assert.equal(sha256(await readFile(join(directory, 'page-2.png'))), sha256(bytes), 'composition must be deterministic')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail page rejects overflow, unknown layouts and missing assets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-page-bad-'))
  try {
    const { hero } = await fixture(directory)
    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'a.png'),
      width: 1000,
      maxHeight: 1500,
      sections: [
        { assetPath: hero, layoutId: 'hero-centered', title: 'A' },
        { assetPath: hero, layoutId: 'scene-full-bleed', title: 'B' },
      ],
    }), /exceeds the platform maximum/)

    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'b.png'),
      width: 1000,
      maxHeight: 20000,
      sections: [{ assetPath: hero, layoutId: 'no-such-layout', title: 'A' }],
    }), /Unknown layout id/)

    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'c.png'),
      width: 1000,
      maxHeight: 20000,
      sections: [{ assetPath: join(directory, 'missing.png'), layoutId: 'hero-centered', title: 'A' }],
    }), /Cannot read section asset/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
