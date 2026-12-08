import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { runSharpPipeline } from '../src/agent/orchestrator.ts'
import { directionChoiceFor } from './helpers/pipeline.ts'

async function createFixture(path: string, kind: 'necklace' | 'bag'): Promise<void> {
  const svg = kind === 'necklace'
    ? '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#f5f2ec"/><ellipse cx="400" cy="430" rx="190" ry="250" fill="none" stroke="#b08d57" stroke-width="18"/><circle cx="400" cy="680" r="70" fill="#d4af37"/></svg>'
    : '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1200"><rect width="900" height="1200" fill="#e8ddcf"/><path d="M250 470 L650 470 L700 980 L200 980 Z" fill="#8b5e3c"/><path d="M330 470 C330 220 570 220 570 470" fill="none" stroke="#5d4037" stroke-width="28"/><rect x="360" y="620" width="180" height="90" rx="12" fill="#d4af37"/></svg>'
  await sharp(Buffer.from(svg)).png().toFile(path)
}

test('two categories complete the Sharp pipeline with zero cloud calls', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-pipeline-'))
  try {
    const necklacePath = join(directory, 'necklace.png')
    const bagPath = join(directory, 'bag.png')
    await Promise.all([createFixture(necklacePath, 'necklace'), createFixture(bagPath, 'bag')])
    const necklaceDirectionChoice = await directionChoiceFor(necklacePath, 'necklace', 'necklace-1')
    const bagDirectionChoice = await directionChoiceFor(bagPath, 'bag', 'bag-1')
    const necklace = await runSharpPipeline({
      imagePath: necklacePath,
      outputDir: join(directory, 'necklace-out'),
      categoryId: 'necklace',
      productId: 'necklace-1',
      directionChoice: necklaceDirectionChoice,
      headline: '温柔光泽',
      subline: '日常搭配',
      publishInput: {
        title: '示例品牌 银色项链',
        attributeDecisions: [
          { key: 'brand', status: 'confirmed', value: '示例品牌' },
          { key: 'material', status: 'confirmed', value: '银' },
          { key: 'style', status: 'confirmed', value: '简约' },
          { key: 'color', status: 'confirmed', value: '银色' },
          { key: 'audience', status: 'confirmed', value: '女性' },
        ],
        skuMetadata: [{ skuId: 'necklace-sku', name: '银色 42cm', specs: { color: '银色', size: '42cm' }, imagePath: necklacePath }],
        skuClassificationDecisions: [{ skuId: 'necklace-sku', categoryId: 'standard', attributeValues: { color: '银色', size: '42cm' } }],
        logistics: { dispatchTime: '24小时内', dispatchLocation: '浙江杭州', deliveryMethod: '物流配送' },
      },
    })
    const bag = await runSharpPipeline({ imagePath: bagPath, outputDir: join(directory, 'bag-out'), categoryId: 'bag', productId: 'bag-1', directionChoice: bagDirectionChoice, headline: '轻装出门', subline: '日常通勤' })
    for (const result of [necklace, bag]) {
      assert.equal(result.assets.length, 4)
      assert.equal(result.usage.cloudCalls, 0)
      assert.equal(result.usage.providerCalls, 4)
      assert.ok(result.reviews.every((review) => review.status === 'passed'), JSON.stringify(result.reviews, null, 2))
      for (const generation of result.generations) {
        assert.equal(generation.providerId, 'sharp')
        assert.equal(generation.usage.cloudCalls, 0)
        assert.ok((await stat(generation.outputPaths[0]!)).size > 1024)
      }
      const white = result.generations.find((generation) => result.assets.find((asset) => asset.id === generation.assetId)?.role === 'white-background')
      assert.ok(white)
      const metadata = await sharp(white.outputPaths[0]!).metadata()
      assert.equal(metadata.width, 800)
      assert.equal(metadata.height, 800)
    }
    assert.ok(necklace.categoryProfile.categoryId.includes('项链'))
    assert.ok(bag.categoryProfile.categoryId.includes('包袋'))
    assert.equal(necklace.publishPreflight.status, 'passed')
    assert.equal(necklace.publishPreflight.canAutoPublish, true)
    assert.equal(bag.publishPreflight.status, 'needs-human')
    const persisted = JSON.parse(await readFile(join(directory, 'necklace-out', 'publish-preflight.json'), 'utf8'))
    assert.equal(persisted.status, 'passed')
    assert.equal(persisted.canAutoPublish, true)

    const titleCandidate = necklace.salesStrategy.titleCandidates[0]
    assert.ok(titleCandidate)
    const selectedTitle = await runSharpPipeline({
      imagePath: necklacePath,
      outputDir: join(directory, 'selected-title-out'),
      categoryId: 'necklace',
      productId: 'necklace-1',
      directionChoice: necklaceDirectionChoice,
      mainCount: 1,
      detailCount: 1,
      includeWhiteBackground: false,
      learningEnabled: false,
      titleCandidateId: titleCandidate.id,
      publishInput: {
        title: '示例品牌 银色项链',
        attributeDecisions: [
          { key: 'brand', status: 'confirmed', value: '示例品牌' },
          { key: 'material', status: 'confirmed', value: '银' },
          { key: 'style', status: 'confirmed', value: '简约' },
          { key: 'color', status: 'confirmed', value: '银色' },
          { key: 'audience', status: 'confirmed', value: '女性' },
        ],
        skuMetadata: [{ skuId: 'necklace-sku', name: '银色 42cm', specs: { color: '银色', size: '42cm' }, imagePath: necklacePath }],
        skuClassificationDecisions: [{ skuId: 'necklace-sku', categoryId: 'standard', attributeValues: { color: '银色', size: '42cm' } }],
        logistics: { dispatchTime: '24小时内', dispatchLocation: '浙江杭州', deliveryMethod: '物流配送' },
      },
    })
    assert.equal(selectedTitle.selectedTitle?.id, titleCandidate.id)
    assert.notEqual(selectedTitle.selectedTitle?.text, '示例品牌 银色项链')
    assert.equal(selectedTitle.publishPreflight.status, 'passed', JSON.stringify(selectedTitle.publishPreflight, null, 2))
    assert.equal(selectedTitle.publishPreflight.requiredFieldChecks.find((check) => check.code === 'required-field-title')?.status, 'passed')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
