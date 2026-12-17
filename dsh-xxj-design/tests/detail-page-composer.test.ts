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

test('detail page renderer fails closed instead of silently dropping content a layout cannot draw', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-page-loss-'))
  try {
    const { hero } = await fixture(directory)
    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'loss.png'),
      width: 1000,
      maxHeight: 20000,
      sections: [{
        assetPath: hero,
        layoutId: 'scene-full-bleed',
        title: '标题',
        table: [['材质', '棉']],
      }],
    }), /does not render|cannot render/i)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail page renderer keeps the whole subject with contain and records source and rendered geometry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-page-contain-'))
  try {
    const portrait = join(directory, 'portrait.png')
    await sharp({ create: { width: 600, height: 800, channels: 3, background: '#336699' } }).png().toFile(portrait)
    const result = await composeDetailPage({
      outputPath: join(directory, 'page.png'),
      width: 1000,
      maxHeight: 20000,
      sections: [{ assetPath: portrait, layoutId: 'hero-centered', title: '完整主体' }],
    })
    const section = result.sectionResults[0]!
    assert.equal(section.image?.fit, 'contain')
    assert.equal(section.image?.sourceWidth, 600)
    assert.equal(section.image?.sourceHeight, 800)
    assert.equal(section.image?.crop, null)
    assert.ok(section.image)
    assert.ok(Math.abs(section.image.renderedWidth / section.image.renderedHeight - 600 / 800) < 0.02)
    assert.ok(section.image.renderedWidth <= section.image.slot.width)
    assert.ok(section.image.renderedHeight <= section.image.slot.height)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail page renderer grows sections for wrapped tables and long copy, and still fails over maxHeight', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-page-adaptive-'))
  try {
    const { hero } = await fixture(directory)
    const rows: Array<[string, string]> = Array.from({ length: 8 }, (_, index) => [
      '参数' + (index + 1),
      '这是一段需要换行的较长规格值，用来验证表格行高按实际换行增长 ' + (index + 1),
    ])
    const short = await composeDetailPage({
      outputPath: join(directory, 'short.png'),
      width: 800,
      maxHeight: 20000,
      sections: [{ assetPath: hero, layoutId: 'spec-table-two-column', title: '规格', subtitle: '仅展示已确认信息', table: [['材质', '棉']] }],
    })
    const long = await composeDetailPage({
      outputPath: join(directory, 'long.png'),
      width: 800,
      maxHeight: 20000,
      sections: [{ assetPath: hero, layoutId: 'spec-table-two-column', title: '规格', subtitle: '仅展示已确认信息', table: rows }],
    })
    assert.ok(long.sectionResults[0]!.height > short.sectionResults[0]!.height)
    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'too-tall.png'),
      width: 800,
      maxHeight: 1200,
      sections: [{ assetPath: hero, layoutId: 'spec-table-two-column', title: '规格', subtitle: '仅展示已确认信息', table: rows }],
    }), /exceeds the platform maximum/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail page renderer emits the requested platform format and enforces maxFileBytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-page-format-'))
  try {
    const { hero } = await fixture(directory)
    const outputPath = join(directory, 'page.jpg')
    const result = await composeDetailPage({
      outputPath,
      width: 1000,
      maxHeight: 20000,
      outputFormat: 'jpeg',
      maxFileBytes: 1000000,
      sections: [{ assetPath: hero, layoutId: 'hero-centered', title: '格式' }],
    })
    const bytes = await readFile(outputPath)
    assert.equal(result.format, 'jpeg')
    assert.ok(bytes[0] === 0xff && bytes[1] === 0xd8)
    assert.equal(result.fileBytes, bytes.length)
    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'small.jpg'),
      width: 1000,
      maxHeight: 20000,
      outputFormat: 'jpeg',
      maxFileBytes: 256,
      sections: [{ assetPath: hero, layoutId: 'hero-centered', title: '格式' }],
    }), /maxFileBytes|file size/i)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail page text boxes stay inside the platform safe area and full-bleed copy carries a backdrop', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-page-safe-'))
  try {
    const { scene } = await fixture(directory)
    const result = await composeDetailPage({
      outputPath: join(directory, 'safe.png'),
      width: 1000,
      maxHeight: 20000,
      safeMargin: 0.07,
      sections: [{ assetPath: scene, layoutId: 'scene-full-bleed', title: '场景标题', subtitle: '场景说明', bullets: ['日常通勤佩戴'] }],
    })
    const safe = result.layout.safeArea
    const boxes = result.sectionResults[0]!.textBoxes
    assert.ok(boxes.length >= 2)
    for (const box of boxes) {
      assert.ok(box.x >= safe.left, 'text starts left of safe area')
      assert.ok(box.y >= safe.top, 'text starts above safe area')
      assert.ok(box.x + box.width <= safe.right, 'text exceeds right safe edge')
      assert.ok(box.y + box.height <= safe.bottom, 'text exceeds bottom safe edge')
    }
    assert.ok(boxes.some((box) => box.backdrop === true))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
