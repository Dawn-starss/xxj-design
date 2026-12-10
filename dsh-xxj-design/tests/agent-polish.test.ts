import assert from 'node:assert/strict'
import test from 'node:test'
import {
  agentPolishRecordSchema,
  emptyAgentPolishRecord,
  requiresHumanAfterPolish,
} from '../src/agent/polish.ts'

test('an empty polish record is accepted and does not require human review', () => {
  const record = emptyAgentPolishRecord()
  assert.deepEqual(record, { polishRounds: 0, polishFindings: [], polishAccepted: true })
  assert.equal(agentPolishRecordSchema.safeParse(record).success, true)
  assert.equal(requiresHumanAfterPolish(record), false)
})

test('a two-round unaccepted record requires human review', () => {
  const record = {
    polishRounds: 2,
    polishFindings: [
      { round: 1, assetId: 'asset-1', issue: '商品边缘被背景吃掉', instruction: 'keep the product edge sharp' },
      { round: 2, assetId: 'asset-1', issue: '商品颜色偏移', instruction: 'restore the product colour exactly' },
    ],
    polishAccepted: false,
  }
  assert.equal(agentPolishRecordSchema.safeParse(record).success, true)
  assert.equal(requiresHumanAfterPolish(record), true)
})

test('polish evidence fails closed on inconsistent rounds and empty failures', () => {
  assert.equal(agentPolishRecordSchema.safeParse({
    polishRounds: 0,
    polishFindings: [{ round: 1, assetId: 'asset-1', issue: 'x', instruction: 'y' }],
    polishAccepted: true,
  }).success, false)
  assert.equal(agentPolishRecordSchema.safeParse({
    polishRounds: 1,
    polishFindings: [{ round: 2, assetId: 'asset-1', issue: 'x', instruction: 'y' }],
    polishAccepted: false,
  }).success, false)
  assert.equal(agentPolishRecordSchema.safeParse({ polishRounds: 1, polishFindings: [], polishAccepted: false }).success, false)
  assert.equal(agentPolishRecordSchema.safeParse({ polishRounds: 3, polishFindings: [], polishAccepted: true }).success, false)
  assert.equal(agentPolishRecordSchema.safeParse({ polishRounds: 1, polishFindings: [], polishAccepted: true, extra: 1 }).success, false)
})
