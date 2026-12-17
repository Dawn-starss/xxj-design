import { after } from 'node:test'

if (process.env.NODE_TEST_CONTEXT) {
  after(async () => {
    const { disposeImageRuntime } = await import('../../src/image-runtime/index.ts')
    await disposeImageRuntime()
  })
}
