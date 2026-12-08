import assert from 'node:assert/strict'
import test from 'node:test'
import { resolve } from 'node:path'
import {
  buildSeedreamBatchPrompt,
  parseSeedreamBatchArgs,
} from '../scripts/seedream-batch.ts'
import { renderSeedreamPrompt, SEEDREAM_PROMPT_CHAR_LIMIT } from '../src/providers/seedreamTransport.ts'

test('seedream batch parser keeps explicit authorization and hard limits', () => {
  const options = parseSeedreamBatchArgs([
    '--input', 'cases.json',
    '--out', 'out',
    '--allow-cloud',
    '--allow-upload',
    '--max-cloud-calls', '4',
    '--concurrency', '2',
  ])
  assert.ok(options)
  assert.equal(options.inputPath, resolve('cases.json'))
  assert.equal(options.outputDir, resolve('out'))
  assert.equal(options.allowCloud, true)
  assert.equal(options.allowUpload, true)
  assert.equal(options.maxCloudCalls, 4)
  assert.equal(options.concurrency, 2)
})

test('seedream batch parser rejects missing input and invalid concurrency', () => {
  assert.throws(() => parseSeedreamBatchArgs(['--out', 'out']), /--input is required/)
  assert.throws(() => parseSeedreamBatchArgs(['--input', 'cases.json', '--out', 'out', '--concurrency', '5']), /--concurrency must be an integer from 1 to 4/)
})

test('seedream batch prompt includes the subject and stays within the 4.0 limit', () => {
  const prompt = buildSeedreamBatchPrompt('一对米色蝴蝶结发夹', '粉色绗缝织物背景，柔和晨光，真实接触阴影')
  assert.match(prompt.sceneBrief, /一对米色蝴蝶结发夹/)
  const rendered = renderSeedreamPrompt(prompt)
  assert.match(rendered, /一对米色蝴蝶结发夹/)
  assert.ok(rendered.length <= SEEDREAM_PROMPT_CHAR_LIMIT)
})
