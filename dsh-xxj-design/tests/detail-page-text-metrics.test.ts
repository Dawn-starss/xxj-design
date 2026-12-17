import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { composeDetailPage } from '../src/render/detailPage.ts'

async function fixture(directory: string): Promise<string> {
  const assetPath = join(directory, 'asset.png')
  await sharp({ create: { width: 400, height: 400, channels: 3, background: '#FFFFFF' } }).png().toFile(assetPath)
  return assetPath
}

test('detail page uses rendered font advances for wrapping decisions and line geometry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-metrics-'))
  try {
    const assetPath = await fixture(directory)
    const titleSize = 45 // width 1000 with default minimums
    const lineHeight = Math.round(titleSize * 1.28)
    const fits = '一二三四五六七八九十一二三四五六' // 16 CJK glyphs = 720px, narrower than the 756px title slot
    const overflows = '一二三四五六七八九十一二三四五六七' // 17 glyphs = 765px, wider than the slot
    const first = await composeDetailPage({
      outputPath: join(directory, 'fits.png'),
      width: 1000,
      maxHeight: 20000,
      safeMargin: 0.05,
      sections: [{ assetPath, layoutId: 'hero-centered', title: fits }],
    })
    assert.equal(first.layout.titleFontSize, titleSize)
    const fitsBox = first.sectionResults[0]!.textBoxes.find((box) => box.region === 'title')
    assert.ok(fitsBox)
    assert.equal(fitsBox.height, lineHeight, '16 CJK glyphs must stay on one measured line; the old estimate wrapped them')

    const second = await composeDetailPage({
      outputPath: join(directory, 'overflows.png'),
      width: 1000,
      maxHeight: 20000,
      safeMargin: 0.05,
      sections: [{ assetPath, layoutId: 'hero-centered', title: overflows }],
    })
    const overflowsBox = second.sectionResults[0]!.textBoxes.find((box) => box.region === 'title')
    assert.ok(overflowsBox)
    assert.equal(overflowsBox.height, lineHeight * 2, '17 CJK glyphs need exactly two measured lines')

    const narrow = await composeDetailPage({
      outputPath: join(directory, 'narrow.png'),
      width: 1000,
      maxHeight: 20000,
      safeMargin: 0.05,
      sections: [{ assetPath, layoutId: 'scene-full-bleed', title: 'i'.repeat(30) }],
    })
    const narrowBox = narrow.sectionResults[0]!.textBoxes.find((box) => box.region === 'title')
    assert.ok(narrowBox)
    assert.equal(narrowBox.height, lineHeight, 'narrow rendered glyphs fit one line even though character ratios predict two')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail page handles XML, Unicode, emoji and grapheme clusters with deterministic evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-unicode-'))
  try {
    const assetPath = await fixture(directory)
    const title = 'A < B & "C" > D 😀👨‍👩‍👧‍👦 e\u0301 中文，换行测试'
    const sections = [{
      assetPath,
      layoutId: 'scene-full-bleed',
      title,
      subtitle: '说明 <xml attr="x">&',
      bullets: ['第一条 & <tag>', '第二点 😀'],
    }]
    const firstPath = join(directory, 'first.png')
    const first = await composeDetailPage({
      outputPath: firstPath,
      width: 900,
      maxHeight: 20000,
      sections,
    })
    const firstBytes = await readFile(firstPath)
    const secondPath = join(directory, 'second.png')
    const second = await composeDetailPage({
      outputPath: secondPath,
      width: 900,
      maxHeight: 20000,
      sections,
    })
    const secondBytes = await readFile(secondPath)
    assert.equal(second.height, first.height)
    assert.deepEqual(second.sectionHeights, first.sectionHeights)
    assert.deepEqual(second.sectionResults, first.sectionResults)
    assert.equal(secondBytes.equals(firstBytes), true, 'same measured text must compose identical bytes')

    const safe = first.layout.safeArea
    const boxes = first.sectionResults[0]!.textBoxes
    assert.ok(boxes.length >= 3)
    for (const box of boxes) {
      assert.ok(box.x >= safe.left)
      assert.ok(box.y >= safe.top)
      assert.ok(box.x + box.width <= safe.right)
      assert.ok(box.y + box.height <= safe.bottom)
    }
    const { data, info } = await sharp(firstBytes).raw().toBuffer({ resolveWithObject: true })
    let minX = info.width
    let minY = info.height
    let maxX = -1
    let maxY = -1
    for (let y = 0; y < info.height; y += 1) {
      for (let x = 0; x < info.width; x += 1) {
        const offset = (y * info.width + x) * info.channels
        const luminance = ((data[offset] ?? 255) + (data[offset + 1] ?? 255) + (data[offset + 2] ?? 255)) / 3
        if (luminance < 128) {
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
        }
      }
    }
    assert.ok(maxX >= minX && maxY >= minY, 'rendered text must be visible')
    assert.ok(minX >= safe.left && maxX <= safe.right, 'rendered text ink must stay in the horizontal safe area')
    assert.ok(minY >= safe.top && maxY <= safe.bottom, 'rendered text ink must stay in the vertical safe area')

    const precomposed = await composeDetailPage({
      outputPath: join(directory, 'precomposed.png'),
      width: 1000,
      maxHeight: 20000,
      sections: [{ assetPath, layoutId: 'scene-full-bleed', title: 'é'.repeat(40) }],
    })
    const decomposed = await composeDetailPage({
      outputPath: join(directory, 'decomposed.png'),
      width: 1000,
      maxHeight: 20000,
      sections: [{ assetPath, layoutId: 'scene-full-bleed', title: 'e\u0301'.repeat(40) }],
    })
    const preBox = precomposed.sectionResults[0]!.textBoxes.find((box) => box.region === 'title')
    const decomposedBox = decomposed.sectionResults[0]!.textBoxes.find((box) => box.region === 'title')
    assert.ok(preBox && decomposedBox)
    const bodyLineHeight = Math.round(precomposed.layout.titleFontSize * 1.28)
    assert.ok(preBox.height > bodyLineHeight)
    assert.equal(decomposedBox.height, preBox.height, 'combining marks must stay attached to their grapheme base')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail page wraps long unbreakable words without truncation and grows table rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-longword-'))
  try {
    const assetPath = await fixture(directory)
    const result = await composeDetailPage({
      outputPath: join(directory, 'page.png'),
      width: 800,
      maxHeight: 20000,
      sections: [{
        assetPath,
        layoutId: 'spec-table-two-column',
        title: '规格',
        subtitle: '说明',
        table: [['材质', 'A'.repeat(120)], ['尺寸', '约 6 cm']],
      }],
    })
    const tableBox = result.sectionResults[0]!.textBoxes.find((box) => box.region === 'table')
    assert.ok(tableBox)
    const tableLineHeight = Math.round(result.layout.bodyFontSize * 1.35)
    assert.ok(tableBox.height >= tableLineHeight * 3, 'the long unbreakable table value must wrap across several lines')
    const safe = result.layout.safeArea
    assert.ok(tableBox.x >= safe.left && tableBox.y >= safe.top)
    assert.ok(tableBox.x + tableBox.width <= safe.right)
    assert.ok(tableBox.y + tableBox.height <= safe.bottom)
    const bytes = await readFile(join(directory, 'page.png'))
    const metadata = await sharp(bytes).metadata()
    assert.equal(metadata.width, result.width)
    assert.equal(metadata.height, result.height)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('detail page keeps overflow failures for oversized glyphs, page height and overly long input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-detail-overflow-'))
  try {
    const assetPath = await fixture(directory)
    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'wide.png'),
      width: 1000,
      maxHeight: 20000,
      minTitleFontSize: 1000,
      sections: [{ assetPath, layoutId: 'hero-centered', title: 'W' }],
    }), /wider than its slot/)

    const rows: Array<[string, string]> = Array.from({ length: 8 }, (_, index) => [
      '参数' + (index + 1),
      '这是一段需要换行的较长规格值，用来验证表格行高按实际换行增长 ' + (index + 1),
    ])
    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'tall.png'),
      width: 800,
      maxHeight: 1200,
      sections: [{ assetPath, layoutId: 'spec-table-two-column', title: '规格', subtitle: '说明', table: rows }],
    }), /exceeds the platform maximum/)

    await assert.rejects(composeDetailPage({
      outputPath: join(directory, 'massive.png'),
      width: 800,
      maxHeight: 20000,
      sections: [{ assetPath, layoutId: 'hero-centered', title: 'A'.repeat(50001) }],
    }), /supported limit/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
