import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { openCollectionStore, type CollectionStore } from '../src/collection/index.ts'
import {
  importOfflineSnapshotsBatch,
  type OfflineCollectionBatchItem,
  type OfflineSnapshotInput,
} from '../src/collection/pipeline.ts'

interface CliOptions {
  databasePath: string
  platform: string
  ids: string[]
  snapshotPaths: string[]
  inputPaths: string[]
  now?: string | undefined
  ttlSeconds: number
  help: boolean
}

const USAGE = [
  'Usage: tsx scripts/collection.ts --database <collection-cache.sqlite> [options]',
  '',
  'Options:',
  '  --database <path>       SQLite database path (alias: --db)',
  '  --platform <name>       Platform name (default: taobao)',
  '  --id <product-id>       Platform product ID; repeatable',
  '  --snapshot <json-file>  Offline snapshot JSON; repeatable and paired with --id by order',
  '  --input <json-file>     JSON array of IDs, {platformProductId, snapshot}, or full snapshots',
  '  --now <iso-time>        Fixed evaluation time for reproducible cache freshness',
  '  --ttl-seconds <n>       Cache TTL in seconds (default: 86400)',
  '  --help                  Show this help',
  '',
  'Without --id, --snapshot/--input must contain a JSON array or an object with a product ID.',
  'Exit codes: 0 success, 1 argument/storage/item error, 2 one or more blocked items.',
].join('\n')

function fail(message: string): never {
  throw new Error(message)
}

function parseArgs(argv: string[]): CliOptions {
  const values = new Map<string, string>()
  const ids: string[] = []
  const snapshotPaths: string[] = []
  const inputPaths: string[] = []
  let help = false

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (!arg.startsWith('--')) fail('Unexpected argument: ' + arg)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) fail('Missing value for ' + arg)
    index += 1
    if (arg === '--id') {
      if (!value.trim()) fail('--id cannot be empty')
      ids.push(value)
      continue
    }
    if (arg === '--snapshot') {
      snapshotPaths.push(resolve(value))
      continue
    }
    if (arg === '--input') {
      inputPaths.push(resolve(value))
      continue
    }
    const canonical = arg === '--db' ? '--database' : arg === '--ttl' ? '--ttl-seconds' : arg
    if (values.has(canonical)) fail('Duplicate option: ' + arg)
    values.set(canonical, value)
  }

  if (help) {
    return { databasePath: '', platform: 'taobao', ids: [], snapshotPaths: [], inputPaths: [], ttlSeconds: 86400, help: true }
  }

  const databasePath = values.get('--database')
  if (!databasePath?.trim()) fail('--database is required')
  const platform = values.get('--platform') ?? 'taobao'
  if (!platform.trim()) fail('--platform cannot be empty')
  const ttlRaw = values.get('--ttl-seconds') ?? '86400'
  const ttlSeconds = Number(ttlRaw)
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 0) fail('--ttl-seconds must be a non-negative number')
  const now = values.get('--now')
  if (now !== undefined && !Number.isFinite(Date.parse(now))) fail('--now must be a valid ISO timestamp')

  const allowed = new Set(['--database', '--platform', '--ttl-seconds', '--now'])
  for (const key of values.keys()) {
    if (!allowed.has(key)) fail('Unknown option: ' + key)
  }

  return {
    databasePath: resolve(databasePath),
    platform,
    ids,
    snapshotPaths,
    inputPaths,
    ...(now !== undefined ? { now } : {}),
    ttlSeconds,
    help: false,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch (error) {
    fail('Cannot read JSON file ' + path + ': ' + (error instanceof Error ? error.message : String(error)))
  }
}

function productIdFrom(record: Record<string, unknown>, source: string): string {
  const value = record.platformProductId ?? record.id
  if (typeof value !== 'string' || !value.trim()) fail(source + ' requires a non-empty platformProductId (or id)')
  return value
}

function snapshotFrom(value: unknown, source: string): OfflineSnapshotInput {
  if (!isRecord(value)) fail(source + ' snapshot must be a JSON object')
  return value as unknown as OfflineSnapshotInput
}

function itemFromJson(value: unknown, defaultPlatform: string, source: string): OfflineCollectionBatchItem {
  if (typeof value === 'string') {
    if (!value.trim()) fail(source + ' contains an empty product ID')
    return { platform: defaultPlatform, platformProductId: value }
  }
  if (!isRecord(value)) fail(source + ' entries must be strings or objects')

  const platformProductId = productIdFrom(value, source)
  const platform = typeof value.platform === 'string' && value.platform.trim() ? value.platform : defaultPlatform
  const hasSnapshot = value.snapshot !== undefined
  const hasOfflineSnapshot = value.offlineSnapshot !== undefined
  if (hasSnapshot && hasOfflineSnapshot) fail(source + ' cannot contain both snapshot and offlineSnapshot')
  if (hasSnapshot || hasOfflineSnapshot) {
    return { platform, platformProductId, offlineSnapshot: snapshotFrom(hasSnapshot ? value.snapshot : value.offlineSnapshot, source) }
  }

  if (typeof value.title === 'string') {
    const { platform: _platform, platformProductId: _productProductId, ...offlineSnapshot } = value
    return { platform, platformProductId, offlineSnapshot: offlineSnapshot as unknown as OfflineSnapshotInput }
  }

  return { platform, platformProductId }
}

function appendJsonItems(items: OfflineCollectionBatchItem[], value: unknown, defaultPlatform: string, source: string): void {
  const entries = Array.isArray(value) ? value : [value]
  for (const [index, entry] of entries.entries()) {
    items.push(itemFromJson(entry, defaultPlatform, source + '[' + index + ']'))
  }
}

async function loadItems(options: CliOptions): Promise<OfflineCollectionBatchItem[]> {
  const items: OfflineCollectionBatchItem[] = []

  for (const path of options.inputPaths) {
    appendJsonItems(items, await readJson(path), options.platform, path)
  }

  if (options.ids.length > 0) {
    if (options.snapshotPaths.length > 0 && options.snapshotPaths.length !== options.ids.length) {
      fail('--id and --snapshot counts must match when both are supplied')
    }
    for (const [index, platformProductId] of options.ids.entries()) {
      const snapshotPath = options.snapshotPaths[index]
      if (snapshotPath === undefined) {
        items.push({ platform: options.platform, platformProductId })
        continue
      }
      const value = await readJson(snapshotPath)
      const entries = Array.isArray(value) ? value : [value]
      if (entries.length !== 1) fail(snapshotPath + ' must contain one snapshot object when paired with --id')
      items.push({
        platform: options.platform,
        platformProductId,
        offlineSnapshot: snapshotFrom(entries[0], snapshotPath),
      })
    }
  } else {
    for (const path of options.snapshotPaths) {
      appendJsonItems(items, await readJson(path), options.platform, path)
    }
  }

  if (items.length === 0) fail('Provide at least one --id, --snapshot, or --input JSON array')
  return items
}

function emit(value: unknown): void {
  console.log(JSON.stringify(value, null, 2))
}

async function main(): Promise<number> {
  let options: CliOptions
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    emit({ status: 'error', error: error instanceof Error ? error.message : String(error), usage: USAGE })
    return 1
  }

  if (options.help) {
    console.log(USAGE)
    return 0
  }

  let store: CollectionStore | undefined
  try {
    const items = await loadItems(options)
    store = openCollectionStore({ databasePath: options.databasePath })
    const result = importOfflineSnapshotsBatch({
      store,
      items,
      platform: options.platform,
      ttlSeconds: options.ttlSeconds,
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
    emit(result)
    if (result.failed > 0) return 1
    if (result.blocked > 0) return 2
    return 0
  } catch (error) {
    emit({ status: 'error', error: error instanceof Error ? error.message : String(error) })
    return 1
  } finally {
    store?.close()
  }
}

main().then((code) => {
  process.exitCode = code
})
