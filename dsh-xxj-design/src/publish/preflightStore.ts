import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { sha256 } from '../core/hash.ts'
import type { PublishPreflightReport } from '../core/types.ts'

/** Persist the current report and archive every non-passed report for later audit. */
export async function persistPublishPreflight(
  outputDir: string,
  report: PublishPreflightReport,
  createdAt: string = new Date().toISOString(),
): Promise<void> {
  const root = resolve(outputDir)
  await mkdir(root, { recursive: true })
  await writeFile(resolve(root, 'publish-preflight.json'), JSON.stringify(report, null, 2), 'utf8')

  if (report.status === 'passed') return
  const historyDir = resolve(root, 'publish-preflight-history')
  await mkdir(historyDir, { recursive: true })
  const digest = sha256(JSON.stringify(report)).slice(0, 12)
  const safeTime = createdAt.replace(/[:.]/g, '-')
  const historyPath = resolve(historyDir, safeTime + '-' + report.status + '-' + digest + '.json')
  await writeFile(historyPath, JSON.stringify(report, null, 2), 'utf8')
}
