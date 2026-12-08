import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { canonicalize, deterministicId, stableJson } from '../src/core/ids.ts'

test('stable JSON and deterministic IDs preserve the persisted golden vectors', () => {
  const value = { b: 2, a: 1, nested: { z: undefined, y: 'x' }, arr: [{ b: 2, a: 1 }] }
  assert.equal(stableJson(value), '{"a":1,"arr":[{"a":1,"b":2}],"b":2,"nested":{"y":"x"}}')
  assert.equal(deterministicId('snapshot', value), 'snapshot_a978de5135007f404e5f9a6eb675d8d6e2c20ec3fde8b82945f5016a1217330f')
  assert.equal(
    deterministicId('product', { platform: 'taobao', platformProductId: 'item-1' }),
    'product_03b83265cf4b16dc60100d6b1791e10158649f318e8db118414e1dd806da9dac',
  )
})

test('stable JSON ignores object key insertion order and undefined object fields', () => {
  assert.equal(stableJson({ b: 2, a: 1 }), stableJson({ a: 1, b: 2 }))
  assert.equal(stableJson({ a: 1, b: undefined }), stableJson({ a: 1 }))
  assert.deepEqual(canonicalize({ b: 2, a: 1 }), { a: 1, b: 2 })
})

test('stable JSON preserves array order and keeps legacy raw JSON IDs distinct', () => {
  assert.notEqual(stableJson([1, 2]), stableJson([2, 1]))
  const value = { b: 2, a: 1 }
  const rawLegacyHash = createHash('sha256').update(JSON.stringify(value)).digest('hex')
  assert.equal(rawLegacyHash, '3fb75453225c732a76b7899ea2096dda1455189c89817239732182f73fe5a09f')
  assert.notEqual(deterministicId('product', value), 'product_' + rawLegacyHash)
})
