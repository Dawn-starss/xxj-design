import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { analyzeProductImage, toProductFacts } from '../src/product/imageAnalysis.ts'

test('local image analysis records observable facts without inventing material claims', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-analysis-'))
  try {
    const imagePath = join(directory, 'product.png')
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800"><rect width="640" height="800" fill="#f4f1ec"/><circle cx="320" cy="360" r="120" fill="#b08d57"/><circle cx="320" cy="360" r="70" fill="#f4f1ec"/></svg>'
    await sharp(Buffer.from(svg)).png().toFile(imagePath)
    const analysis = await analyzeProductImage({ imagePath, productId: 'test-necklace' })
    assert.equal(analysis.sourceImage.width, 640)
    assert.equal(analysis.sourceImage.height, 800)
    assert.match(analysis.sourceImage.hash, /^[a-f0-9]{64}$/)
    assert.ok(analysis.facts.some((fact) => fact.key === 'image.dominant_colors'))
    assert.ok(analysis.uncertainties.some((item) => item.includes('材质')))
    assert.ok(!analysis.facts.some((fact) => /纯银|足金|认证|尺寸/.test(fact.value)))
    const facts = toProductFacts(analysis, 'test-necklace')
    assert.equal(facts.productId, 'test-necklace')
    assert.equal(facts.sourceImages.length, 1)
    assert.ok(facts.forbiddenClaims.length > 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
