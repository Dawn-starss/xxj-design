import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { PublishPreflightReport } from '../src/core/types.ts'
import { persistPublishPreflight } from '../src/publish/preflightStore.ts'

test('non-passed preflight reports remain archived after a later passed report', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'dsh-xxj-preflight-store-'))
  try {
    const failed: PublishPreflightReport = {
      status: 'failed',
      checkedAt: '2026-12-01T10:00:00.000Z',
      categoryId: '饰品/流行首饰/时尚饰品新/项链',
      canAutoPublish: false,
      importantAttributeChecks: [],
      skuClassificationChecks: [],
      requiredFieldChecks: [],
      assetChecks: [],
      logisticsChecks: [],
    }
    await persistPublishPreflight(outputDir, failed, '2026-12-01T10:00:00.000Z')

    const passed: PublishPreflightReport = {
      ...failed,
      status: 'passed',
      checkedAt: '2026-12-01T10:01:00.000Z',
      canAutoPublish: true,
    }
    await persistPublishPreflight(outputDir, passed, '2026-12-01T10:01:00.000Z')

    const current = JSON.parse(await readFile(join(outputDir, 'publish-preflight.json'), 'utf8')) as PublishPreflightReport
    assert.equal(current.status, 'passed')

    const historyFiles = await readdir(join(outputDir, 'publish-preflight-history'))
    assert.equal(historyFiles.length, 1)
    const historyFile = historyFiles[0]
    assert.ok(historyFile)
    const archived = JSON.parse(await readFile(join(outputDir, 'publish-preflight-history', historyFile), 'utf8')) as PublishPreflightReport
    assert.equal(archived.status, 'failed')
  } finally {
    await rm(outputDir, { recursive: true, force: true })
  }
})
