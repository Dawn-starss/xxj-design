import assert from 'node:assert/strict'
import test from 'node:test'
import { runPolishLoop } from '../polish-loop.js'

const asset = { assetId: 'a1', role: 'main-square', hash: 'old' }
const white = { assetId: 'w1', role: 'white-background', hash: 'white' }

test('a clean first review stops immediately and records one round', async () => {
  let reviews = 0
  let regenerations = 0
  const result = await runPolishLoop({
    assets: [asset, white],
    review: async () => { reviews += 1; return { findings: [] } },
    regenerate: async () => { regenerations += 1; return { assets: [], routes: [] } },
  })
  assert.equal(reviews, 1)
  assert.equal(regenerations, 0)
  assert.equal(result.polish.polishRounds, 1)
  assert.equal(result.polish.polishAccepted, true)
  assert.deepEqual(result.polish.polishFindings, [])
})

test('a finding triggers one targeted regeneration and a clean second review', async () => {
  let reviews = 0
  const regenerated = []
  const result = await runPolishLoop({
    assets: [asset, white],
    routes: [{ assetId: 'a1', assetHash: 'old' }],
    review: async (current) => {
      reviews += 1
      return reviews === 1
        ? { findings: [{ assetId: current.assetId, issue: '边缘被吃掉', instruction: 'keep the product edge sharp' }] }
        : { findings: [] }
    },
    regenerate: async ({ assetIds, revisions, round }) => {
      regenerated.push({ assetIds, revisions: [...revisions.entries()], round })
      return {
        assets: [{ ...asset, hash: 'new' }],
        routes: [{ assetId: 'a1', assetHash: 'new' }],
      }
    },
  })
  assert.equal(reviews, 2)
  assert.equal(regenerated.length, 1)
  assert.deepEqual(regenerated[0].assetIds, ['a1'])
  assert.equal(regenerated[0].round, 1)
  assert.equal(result.assets[0].hash, 'new')
  assert.equal(result.routes[0].assetHash, 'new')
  assert.equal(result.polish.polishRounds, 2)
  assert.equal(result.polish.polishAccepted, true)
  assert.equal(result.polish.polishFindings.length, 1)
  assert.equal(result.polish.polishFindings[0].round, 1)
})

test('findings after the second round are unaccepted and require human review', async () => {
  let regenerations = 0
  const result = await runPolishLoop({
    assets: [asset],
    review: async () => ({ findings: [{ assetId: 'a1', issue: '颜色偏移', instruction: 'restore the exact product colour' }] }),
    regenerate: async () => { regenerations += 1; return { assets: [], routes: [] } },
  })
  assert.equal(regenerations, 1)
  assert.equal(result.polish.polishRounds, 2)
  assert.equal(result.polish.polishAccepted, false)
  assert.equal(result.polish.polishFindings.length, 2)
  assert.deepEqual(result.polish.polishFindings.map((item) => item.round), [1, 2])
})

test('white-background-only production and failed reviewers do not invent polish evidence', async () => {
  const whiteOnly = await runPolishLoop({
    assets: [white],
    review: async () => { throw new Error('should not run') },
    regenerate: async () => ({ assets: [], routes: [] }),
  })
  assert.equal(whiteOnly.polish, undefined)
  const failed = await runPolishLoop({
    assets: [asset],
    review: async () => { throw new Error('vision unavailable') },
    regenerate: async () => ({ assets: [], routes: [] }),
  })
  assert.equal(failed.polish, undefined)
})

test('a failed second review after findings stays unaccepted instead of dropping evidence', async () => {
  let reviews = 0
  const result = await runPolishLoop({
    assets: [asset],
    review: async () => {
      reviews += 1
      if (reviews === 1) return { findings: [{ assetId: 'a1', issue: '边缘被吃掉', instruction: 'keep the product edge sharp' }] }
      throw new Error('vision unavailable on the second round')
    },
    regenerate: async () => ({ assets: [], routes: [] }),
  })
  assert.equal(result.polish.polishRounds, 1)
  assert.equal(result.polish.polishAccepted, false)
  assert.equal(result.polish.polishFindings.length, 1)
})

test('each round is capped at the three most damaging findings', async () => {
  const result = await runPolishLoop({
    assets: [asset],
    maxRounds: 1,
    review: async () => ({
      findings: [1, 2, 3, 4].map((index) => ({ assetId: 'a1', issue: 'issue-' + index, instruction: 'fix-' + index })),
    }),
    regenerate: async () => ({ assets: [], routes: [] }),
  })
  assert.equal(result.polish.polishFindings.length, 3)
  assert.equal(result.polish.polishAccepted, false)
})
