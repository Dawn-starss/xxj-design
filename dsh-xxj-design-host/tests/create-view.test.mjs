import test from 'node:test'
import assert from 'node:assert/strict'
import { readCreateImageFiles, renderCreateScreen } from '../client/create-view.js'

const originalFileReader = globalThis.FileReader

class FakeFileReader {
  readAsDataURL(file) {
    this.result = 'data:' + file.type + ';base64,' + Buffer.from(file.bytes).toString('base64')
    queueMicrotask(() => this.onload())
  }
}

test.after(() => { globalThis.FileReader = originalFileReader })

test('create view encodes selected images without exposing local paths', async () => {
  globalThis.FileReader = FakeFileReader
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
  const result = await readCreateImageFiles([{ name: '<pearl>.png', size: bytes.length, type: 'image/png', bytes }])
  assert.deepEqual(result.images, [{ id: 'image-1', dataBase64: bytes.toString('base64') }])
  assert.deepEqual(result.items, [{ id: 'image-1', name: '<pearl>.png', size: bytes.length, type: 'image/png' }])
  const html = renderCreateScreen({ items: result.items })
  assert.match(html, /&lt;pearl&gt;\.png/)
  assert.doesNotMatch(html, /<pearl>/)
  assert.match(html, /id="taskImages"/)
  assert.match(html, /id="createTask"/)
})

test('create view rejects empty, excessive, zero-byte and oversized selections before reading', async () => {
  globalThis.FileReader = FakeFileReader
  await assert.rejects(() => readCreateImageFiles([]), /至少选择一张/)
  await assert.rejects(() => readCreateImageFiles(Array.from({ length: 13 }, (_, index) => ({ name: String(index), size: 1, type: 'image/png', bytes: Buffer.from([1]) }))), /最多上传 12 张/)
  await assert.rejects(() => readCreateImageFiles([{ name: 'empty.png', size: 0, type: 'image/png', bytes: Buffer.alloc(0) }]), /1 字节至 8 MiB/)
  await assert.rejects(() => readCreateImageFiles([{ name: 'large.png', size: 8 * 1024 * 1024 + 1, type: 'image/png', bytes: Buffer.alloc(0) }]), /1 字节至 8 MiB/)
  await assert.rejects(() => readCreateImageFiles(Array.from({ length: 5 }, (_, index) => ({ name: String(index), size: 7 * 1024 * 1024, type: 'image/png' }))), /总大小不能超过 32 MiB/)
})
