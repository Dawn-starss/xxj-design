import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { sha256 } from '../core/hash.ts'
import { assertProcessingRouteEvidenceBinding, assertProcessingRouteExecutionSemantics } from '../core/processingRoute.ts'
import type { AgentAssetReference, AgentTaskState } from './interaction.ts'
import {
  agentDetailPageEvidenceSchema,
  agentDetailPageReviewReportSchema,
  assertAgentDetailPageEvidence,
  assertUniqueDetailPageFileNames,
  type AgentDetailPageEvidence,
} from './detailPageComposer.ts'
import { agentDeliveryContractSchema, agentDeliveryHash } from './delivery.ts'
import {
  assertAgentPackageContactSheetMetadata,
  buildAgentPackageContactSheet,
  type AgentPackagePreviewAsset,
} from './packagePreview.ts'

function assertPackagePathNotLinked(requestedPath: string, normalizedPath: string): void {
  try {
    readlinkSync(requestedPath)
    throw new Error('Agent package path must not be a symbolic link')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EINVAL') {
      // Regular files and directories are not links.
    } else {
      throw error
    }
  }
  const same = process.platform === 'win32'
    ? requestedPath.toLowerCase() === normalizedPath.toLowerCase()
    : requestedPath === normalizedPath
  if (!same) throw new Error('Agent package path must not be a symbolic link')
}

export interface StoredZipEntry {
  readonly name: string
  readonly data: Buffer
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(iso: string): { time: number; date: number } {
  const value = new Date(iso)
  if (!Number.isFinite(value.getTime())) throw new Error('Package timestamp is invalid')
  const year = Math.min(2107, Math.max(1980, value.getUTCFullYear()))
  return {
    time: (value.getUTCHours() << 11) | (value.getUTCMinutes() << 5) | Math.floor(value.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((value.getUTCMonth() + 1) << 5) | value.getUTCDate(),
  }
}

function safeComponent(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '')
  return safe || 'item'
}

export function assertSafeEntryName(name: string): void {
  if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new Error('ZIP package contains an unsafe entry name')
  }
  if (name.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('ZIP package contains an unsafe entry name')
  }
}

export function packageAssetEntryName(index: number, asset: AgentAssetReference): string {
  const extension = extname(asset.path).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.bin'
  return 'assets/' + String(index + 1).padStart(3, '0') + '-' + safeComponent(asset.assetId) + extension
}

export function packageSourceEntryName(index: number, sourceImageId: string, path: string): string {
  return 'sources/' + String(index + 1).padStart(3, '0') + '-' + safeComponent(sourceImageId) + (extname(path).toLowerCase() || '.bin')
}

function extname(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot) : ''
}

export function buildAgentPackageContents(
  state: AgentTaskState,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  contentsSchemaVersion?: number,
) {
  const schemaVersion: number = contentsSchemaVersion ?? state.schemaVersion
  return {
    schemaVersion: contentsSchemaVersion ?? ((schemaVersion === 11 || schemaVersion === 12 || schemaVersion === 13) && state.publishReadiness?.status === 'legacy-unverified'
      ? (state.skuLegacyUnverified
          ? (state.learningReceipt?.status === 'legacy-unverified' ? 8 : 9)
          : 10)
      : schemaVersion === 9 && state.learningReceipt?.status === 'legacy-unverified'
        ? 8
        : schemaVersion === 10 && state.skuLegacyUnverified
          ? (state.learningReceipt?.status === 'legacy-unverified' ? 8 : 9)
          : schemaVersion),
    taskId: state.taskId,
    revision: binding?.revision ?? state.revision,
    stateHash: binding?.stateHash ?? sha256(JSON.stringify(state, null, 2) + '\n'),
    createdAt,
    reviewStatus: state.review.status,
    productIds: state.groups.map((group) => group.productId),
    assets: state.assets,
    ...(state.delivery ? { deliveryHash: agentDeliveryHash(state.delivery) } : {}),
  }
}

export function buildStoredZip(entries: readonly StoredZipEntry[], iso: string): Buffer {
  if (entries.length > 0xffff) throw new Error('ZIP package has too many entries')
  const names = new Set<string>()
  for (const entry of entries) {
    assertSafeEntryName(entry.name)
    if (names.has(entry.name)) throw new Error('ZIP package entry names must be unique')
    names.add(entry.name)
  }
  const { time, date } = dosDateTime(iso)
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    if (entry.data.length > 0xffffffff) throw new Error('ZIP entry exceeds the non-ZIP64 size limit')
    const name = Buffer.from(entry.name, 'utf8')
    const crc = crc32(entry.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(entry.data.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, entry.data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(entry.data.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + entry.data.length
  }
  const centralDirectory = Buffer.concat(centrals)
  if (offset > 0xffffffff || centralDirectory.length > 0xffffffff) throw new Error('ZIP package exceeds the non-ZIP64 size limit')
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralDirectory, end])
}

function requireRange(bytes: Buffer, offset: number, length: number, label: string): void {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new Error('ZIP package is truncated or malformed: ' + label)
  }
}

export function parseStoredZip(bytes: Buffer): StoredZipEntry[] {
  if (bytes.length < 22) throw new Error('ZIP package is too short')
  const eocd = bytes.length - 22
  if (bytes.readUInt32LE(eocd) !== 0x06054b50 || bytes.readUInt16LE(eocd + 20) !== 0) {
    throw new Error('ZIP package end record is invalid')
  }
  const disk = bytes.readUInt16LE(eocd + 4)
  const centralDisk = bytes.readUInt16LE(eocd + 6)
  const diskEntries = bytes.readUInt16LE(eocd + 8)
  const totalEntries = bytes.readUInt16LE(eocd + 10)
  const centralSize = bytes.readUInt32LE(eocd + 12)
  const centralOffset = bytes.readUInt32LE(eocd + 16)
  if (disk !== 0 || centralDisk !== 0 || diskEntries !== totalEntries || totalEntries === 0xffff) {
    throw new Error('ZIP package multi-disk or ZIP64 records are not supported')
  }
  if (centralOffset + centralSize !== eocd) throw new Error('ZIP package central directory bounds are invalid')
  const entries: StoredZipEntry[] = []
  const names = new Set<string>()
  const localRanges: Array<{ start: number; end: number }> = []
  let cursor = centralOffset
  for (let index = 0; index < totalEntries; index += 1) {
    requireRange(bytes, cursor, 46, 'central header')
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP package central header is invalid')
    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const crc = bytes.readUInt32LE(cursor + 16)
    const compressedSize = bytes.readUInt32LE(cursor + 20)
    const uncompressedSize = bytes.readUInt32LE(cursor + 24)
    const nameLength = bytes.readUInt16LE(cursor + 28)
    const extraLength = bytes.readUInt16LE(cursor + 30)
    const commentLength = bytes.readUInt16LE(cursor + 32)
    const localOffset = bytes.readUInt32LE(cursor + 42)
    if ((flags & ~0x0800) !== 0 || method !== 0 || compressedSize !== uncompressedSize || compressedSize === 0xffffffff) {
      throw new Error('ZIP package entries must be unencrypted stored non-ZIP64 files')
    }
    requireRange(bytes, cursor + 46, nameLength + extraLength + commentLength, 'central variable fields')
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength)
    const name = nameBytes.toString('utf8')
    if (!Buffer.from(name, 'utf8').equals(nameBytes)) throw new Error('ZIP package entry name is not valid UTF-8')
    assertSafeEntryName(name)
    if (names.has(name)) throw new Error('ZIP package entry names must be unique')
    names.add(name)
    requireRange(bytes, localOffset, 30, 'local header')
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('ZIP package local header is invalid')
    const localFlags = bytes.readUInt16LE(localOffset + 6)
    const localMethod = bytes.readUInt16LE(localOffset + 8)
    const localCrc = bytes.readUInt32LE(localOffset + 14)
    const localCompressedSize = bytes.readUInt32LE(localOffset + 18)
    const localUncompressedSize = bytes.readUInt32LE(localOffset + 22)
    const localNameLength = bytes.readUInt16LE(localOffset + 26)
    const localExtraLength = bytes.readUInt16LE(localOffset + 28)
    if (localFlags !== flags || localMethod !== method || localCrc !== crc
      || localCompressedSize !== compressedSize || localUncompressedSize !== uncompressedSize || localNameLength !== nameLength) {
      throw new Error('ZIP package local and central headers do not match')
    }
    requireRange(bytes, localOffset + 30, localNameLength + localExtraLength, 'local variable fields')
    if (!bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes)) {
      throw new Error('ZIP package local and central entry names do not match')
    }
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    requireRange(bytes, dataStart, compressedSize, 'entry data')
    if (dataStart + compressedSize > centralOffset) throw new Error('ZIP package entry data overlaps the central directory')
    const data = bytes.subarray(dataStart, dataStart + compressedSize)
    if (crc32(data) !== crc) throw new Error('ZIP package entry CRC does not match: ' + name)
    localRanges.push({ start: localOffset, end: dataStart + compressedSize })
    entries.push({ name, data })
    cursor += 46 + nameLength + extraLength + commentLength
  }
  if (cursor !== centralOffset + centralSize) throw new Error('ZIP package central directory size is invalid')
  localRanges.sort((left, right) => left.start - right.start)
  let nextLocalOffset = 0
  for (const range of localRanges) {
    if (range.start !== nextLocalOffset) throw new Error('ZIP package local entries overlap or leave gaps')
    nextLocalOffset = range.end
  }
  if (nextLocalOffset !== centralOffset) throw new Error('ZIP package local entries do not match the central directory offset')
  return entries
}

export function readAgentPackageCreatedAt(bytes: Buffer): string {
  const entries = parseStoredZip(bytes)
  const contents = entries.find((entry) => entry.name === 'package-contents.json')
  if (!contents) throw new Error('ZIP package is missing package-contents.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(contents.data.toString('utf8'))
  } catch {
    throw new Error('ZIP package contents are not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || !('createdAt' in parsed)
    || typeof parsed.createdAt !== 'string' || !Number.isFinite(new Date(parsed.createdAt).getTime())) {
    throw new Error('ZIP package contents contain an invalid createdAt')
  }
  return parsed.createdAt
}

export async function buildAgentPackageEntries(
  state: AgentTaskState,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  contentsSchemaVersion?: number,
): Promise<StoredZipEntry[]> {
  const entries: StoredZipEntry[] = []
  for (const [index, asset] of state.assets.entries()) {
    const data = await readFile(asset.path)
    if (sha256(data) !== asset.hash) throw new Error('Agent asset bytes do not match the verified asset: ' + asset.assetId)
    entries.push({ name: packageAssetEntryName(index, asset), data })
  }
  const sourceImages = state.delivery
    ? state.sourceImages.filter((image) => state.delivery!.products.some((product) => product.imagePlan.items.some((item) => item.sourceImageId === image.id) || product.skuSourceMap.some((item) => item.sourceImageId === image.id))).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    : []
  for (const [index, source] of sourceImages.entries()) {
    const data = await readFile(source.path)
    if (sha256(data) !== source.hash) throw new Error('Agent source image bytes do not match the uploaded source: ' + source.id)
    entries.push({ name: packageSourceEntryName(index, source.id, source.path), data })
  }
  if (state.delivery) entries.push({ name: 'delivery.json', data: Buffer.from(JSON.stringify(state.delivery, null, 2) + '\n', 'utf8') })
  if (state.delivery?.products.some((product) => product.specifications.skuMatrix)) {
    const matrices = state.delivery.products.map((product) => ({ productId: product.productId, matrix: product.specifications.skuMatrix }))
    entries.push({ name: 'sku-matrix.json', data: Buffer.from(JSON.stringify({ contractVersion: 1, products: matrices }, null, 2) + '\n', 'utf8') })
  }
  entries.push({ name: 'package-contents.json', data: Buffer.from(JSON.stringify(buildAgentPackageContents(state, createdAt, binding, contentsSchemaVersion), null, 2) + '\n', 'utf8') })
  return entries
}

export function verifyAgentPackageEntries(
  state: AgentTaskState,
  entries: readonly StoredZipEntry[],
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  label = 'Package',
  contentsSchemaVersion?: number,
): void {
  const expectedContents = buildAgentPackageContents(state, createdAt, binding, contentsSchemaVersion)
  if (state.delivery) agentDeliveryContractSchema.parse(state.delivery)
  const sourceImages = state.delivery
    ? state.sourceImages.filter((image) => state.delivery!.products.some((product) => product.imagePlan.items.some((item) => item.sourceImageId === image.id) || product.skuSourceMap.some((item) => item.sourceImageId === image.id))).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    : []
  const expectedNames = [
    ...state.assets.map((asset, index) => packageAssetEntryName(index, asset)),
    ...sourceImages.map((image, index) => packageSourceEntryName(index, image.id, image.path)),
    ...(state.delivery ? ['delivery.json'] : []),
    ...(state.delivery?.products.some((product) => product.specifications.skuMatrix) ? ['sku-matrix.json'] : []),
    'package-contents.json',
  ]
  const actualNames = entries.map((entry) => entry.name)
  if (actualNames.length !== expectedNames.length || expectedNames.some((name) => !actualNames.includes(name))) {
    throw new Error(label + ' entries do not match the agent task assets')
  }
  const contents = entries.find((entry) => entry.name === 'package-contents.json')
  const expectedContentsBytes = Buffer.from(JSON.stringify(expectedContents, null, 2) + '\n', 'utf8')
  if (!contents || !contents.data.equals(expectedContentsBytes)) throw new Error(label + ' contents do not match the agent task')
  if (state.delivery?.products.some((product) => product.specifications.skuMatrix)) {
    const matrixEntry = entries.find((entry) => entry.name === 'sku-matrix.json')
    const matrices = state.delivery.products.map((product) => ({ productId: product.productId, matrix: product.specifications.skuMatrix }))
    const expectedBytes = Buffer.from(JSON.stringify({ contractVersion: 1, products: matrices }, null, 2) + '\n', 'utf8')
    if (!matrixEntry || !matrixEntry.data.equals(expectedBytes)) throw new Error(label + ' SKU matrix bytes are not deterministic')
  }
  if (state.delivery) {
    const deliveryEntry = entries.find((entry) => entry.name === 'delivery.json')
    let packagedDelivery: unknown
    try { packagedDelivery = JSON.parse(deliveryEntry?.data.toString('utf8') ?? '') } catch { throw new Error(label + ' delivery.json is not valid JSON') }
    const parsed = agentDeliveryContractSchema.parse(packagedDelivery)
    if (agentDeliveryHash(parsed) !== agentDeliveryHash(state.delivery)) throw new Error(label + ' delivery contract does not match the agent task')
    const expectedDeliveryBytes = Buffer.from(JSON.stringify(state.delivery, null, 2) + '\n', 'utf8')
    if (!deliveryEntry?.data.equals(expectedDeliveryBytes)) throw new Error(label + ' delivery bytes are not deterministic')
  }
  for (const [index, source] of sourceImages.entries()) {
    const entry = entries.find((item) => item.name === packageSourceEntryName(index, source.id, source.path))
    if (!entry || sha256(entry.data) !== source.hash) throw new Error(label + ' source image bytes do not match the uploaded source: ' + source.id)
  }
  for (const [index, asset] of state.assets.entries()) {
    const entry = entries.find((item) => item.name === packageAssetEntryName(index, asset))
    if (!entry || sha256(entry.data) !== asset.hash) throw new Error(label + ' asset bytes do not match the verified asset: ' + asset.assetId)
  }
}

export interface AgentPackageArtifactDescriptor {
  readonly kind: 'contact-sheet' | 'html' | 'copy' | 'review' | 'sources' | 'provider-usage' | 'detail-pages'
  readonly path: string
  readonly size: number
  readonly hash: string
}

export interface AgentPackageArtifacts {
  readonly directory: { readonly path: string; readonly treeHash: string; readonly fileCount: number }
  readonly previews: readonly AgentPackageArtifactDescriptor[]
  readonly evidence: readonly AgentPackageArtifactDescriptor[]
  readonly contentsHash: string
}

const COMPLETE_PACKAGE_FORMAT = 'complete-v1'
const COMPLETE_CONTENTS_NAME = 'package-contents.json'
const COMPLETE_PREVIEW_NAME = 'preview/contact-sheet.jpg'

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function frozenBytes(value: unknown): Buffer {
  const json = JSON.stringify(value, null, 2)
  if (json === undefined) throw new Error('Complete package evidence is not JSON serializable')
  return Buffer.from(json + '\n', 'utf8')
}

function requireCompletePackageState(state: AgentTaskState) {
  if (!state.delivery) throw new Error('Complete package requires frozen delivery evidence')
  if (!state.review) throw new Error('Complete package requires frozen review evidence')
  if (!state.productionRun) throw new Error('Complete package requires frozen production evidence')
  if (!state.productionRun.execution) throw new Error('Complete package requires production execution evidence')
  if (state.review.status !== 'passed') throw new Error('Complete package requires passed review evidence')
  if (state.assets.length === 0) throw new Error('Complete package requires at least one verified asset')
  if (state.productionRun.taskId !== state.taskId || state.productionRun.attempt !== state.productionAttempt) {
    throw new Error('Complete package production evidence does not match the frozen task attempt')
  }
  if (JSON.stringify(state.productionRun.assets) !== JSON.stringify(state.assets)) {
    throw new Error('Complete package production assets do not match the frozen task assets')
  }
  if (JSON.stringify(state.productionRun.sourceImages) !== JSON.stringify(state.sourceImages)) {
    throw new Error('Complete package production sources do not match the frozen task sources')
  }
  const assetIds = new Set(state.assets.map((asset) => asset.assetId))
  if (assetIds.size !== state.assets.length) throw new Error('Complete package asset IDs must be unique')
  const sourceIds = new Set(state.sourceImages.map((source) => source.id))
  if (sourceIds.size !== state.sourceImages.length) throw new Error('Complete package source image IDs must be unique')
  const reviewedIds = [...state.review.assetIds].sort(compareIds)
  if (reviewedIds.length !== state.assets.length || reviewedIds.some((id, index) => id !== [...assetIds].sort(compareIds)[index])) {
    throw new Error('Complete package review evidence must cover every frozen asset')
  }
  const execution = state.productionRun.execution
  if (execution.mode !== 'local' && execution.mode !== 'mixed') throw new Error('Complete package production execution mode is invalid')
  if (execution.primaryProvider !== 'comfyui' && execution.primaryProvider !== 'openai-compat') {
    throw new Error('Complete package production execution provider is invalid')
  }
  if (!Array.isArray(execution.routes) || execution.routes.length !== state.assets.length) {
    throw new Error('Complete package production execution must cover every frozen asset')
  }
  const deliveryItems = state.delivery.products.flatMap((product) => product.imagePlan.items)
  const plannedItems = deliveryItems.length > 0 && deliveryItems.every((item) => typeof item.id === 'string' && item.id.length > 0)
    ? new Map(deliveryItems.map((item) => [item.id, item]))
    : undefined
  if (plannedItems && plannedItems.size !== execution.routes.length) {
    throw new Error('Complete package production execution routes must cover every planned delivery asset')
  }
  const routedIds = new Set<string>()
  for (const route of execution.routes) {
    const asset = state.assets.find((candidate) => candidate.assetId === route.assetId)
    if (!asset || asset.hash !== route.assetHash || routedIds.has(route.assetId)) {
      throw new Error('Complete package production execution route does not match the frozen assets')
    }
    const planned = plannedItems?.get(route.assetId)
    if (plannedItems && !planned) throw new Error('Complete package production execution route does not match a planned delivery asset')
    const sharpLocal = route.providerId === 'sharp' && (asset.role === 'white-background' || route.processingRoute === 'source-preserving-layout' || planned?.processingRoute === 'source-preserving-layout')
    if (!Array.isArray(route.attempts) || route.attempts.length < 1
      || !route.attempts.every((provider) => provider === 'comfyui' || provider === 'openai-compat'
        || (sharpLocal && provider === 'sharp'))
      || !Number.isSafeInteger(route.cloudCalls) || route.cloudCalls < 0
      || typeof route.fallbackUsed !== 'boolean'
      || (route.providerId !== 'comfyui' && route.providerId !== 'openai-compat' && !sharpLocal)) {
      throw new Error('Complete package production execution route is invalid')
    }
    assertProcessingRouteExecutionSemantics(route)
    if (planned) assertProcessingRouteEvidenceBinding(planned, route)
    if (route.providerId === 'sharp' && route.cloudCalls !== 0) {
      throw new Error('Complete package deterministic local route must not declare cloud calls')
    }
    routedIds.add(route.assetId)
  }
  const productIds = state.groups.map((group) => group.productId).sort(compareIds)
  const deliveryIds = state.delivery.products.map((product) => product.productId).sort(compareIds)
  if (new Set(productIds).size !== productIds.length || new Set(deliveryIds).size !== deliveryIds.length
    || JSON.stringify(productIds) !== JSON.stringify(deliveryIds)) {
    throw new Error('Complete package delivery products do not match the frozen task groups')
  }
  for (const asset of state.assets) {
    if (!state.delivery.products.some((product) => product.productId === asset.productId)) {
      throw new Error('Complete package asset does not belong to a frozen delivery product')
    }
  }
  requireFrozenDetailPages(state)
  return {
    delivery: state.delivery,
    review: state.review,
    productionRun: state.productionRun,
    execution,
    sourceImages: [...state.sourceImages].sort((left, right) => compareIds(left.id, right.id)),
  }
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8])

function detailPageEntryName(productId: string, format: 'png' | 'jpeg' = 'png'): string {
  return 'detail-pages/' + safeComponent(productId) + '-detail-page.' + (format === 'jpeg' ? 'jpg' : 'png')
}

function jpegDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length < 4 || !bytes.subarray(0, 2).equals(JPEG_SIGNATURE)) return undefined
  let offset = 2
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) { offset += 1; continue }
    let marker = bytes[offset + 1]!
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1
      marker = bytes[offset + 1]!
    }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (offset + 4 > bytes.length) return undefined
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2) return undefined
    const isSof = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)
    if (isSof) {
      if (offset + 9 > bytes.length) return undefined
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return undefined
}

/** Returns frozen page evidence in delivery order; platform-less legacy states have none. */
function requireFrozenDetailPages(state: AgentTaskState): AgentDetailPageEvidence[] | undefined {
  const delivery = state.delivery
  if (!delivery?.platform) {
    if (delivery?.products.some((product) => product.imagePlan.items.some((item) => item.workflowId !== undefined))) {
      throw new Error('Complete package requires an explicit delivery platform for workflow-selected products')
    }
    if (state.detailPages !== undefined) throw new Error('Complete package detail page evidence requires a bound delivery platform')
    if (state.review?.pageReports !== undefined) throw new Error('Complete package detail page review reports require a bound delivery platform')
    return undefined
  }
  if (!Array.isArray(state.detailPages) || state.detailPages.length === 0) {
    throw new Error('Complete package requires frozen detail page evidence for every delivery product')
  }
  const parsed = state.detailPages.map((page) => agentDetailPageEvidenceSchema.parse(page))
  const deliveryProductIds = delivery.products.map((product) => product.productId)
  if (new Set(parsed.map((page) => page.productId)).size !== parsed.length
    || parsed.length !== deliveryProductIds.length
    || deliveryProductIds.some((productId) => !parsed.some((page) => page.productId === productId))) {
    throw new Error('Complete package detail page evidence must cover every delivery product exactly once')
  }
  assertUniqueDetailPageFileNames(deliveryProductIds, 'Complete package detail page')
  if (new Set(parsed.map((page) => page.outputPath)).size !== parsed.length) {
    throw new Error('Complete package detail page output paths must be unique per product')
  }
  for (const page of parsed) assertAgentDetailPageEvidence(state, page, state.assets)
  const pageReports = state.review?.pageReports
  if (!Array.isArray(pageReports) || pageReports.length !== parsed.length
    || new Set(pageReports.map((report) => report.productId)).size !== pageReports.length) {
    throw new Error('Complete package requires one passed review report for every detail page')
  }
  for (const reportRaw of pageReports) {
    const report = agentDetailPageReviewReportSchema.parse(reportRaw)
    const page = parsed.find((item) => item.productId === report.productId)
    if (!page) throw new Error('Complete package detail page report references an unknown product: ' + report.productId)
    if (report.pageHash !== page.outputHash) throw new Error('Complete package detail page report does not bind the exact page hash: ' + report.productId)
    if (report.status !== 'passed') throw new Error('Complete package requires passed detail page review reports: ' + report.productId)
  }
  return delivery.products.map((product) => parsed.find((page) => page.productId === product.productId)!)
}

function completeDetailPagesEntry(state: AgentTaskState, pages: readonly AgentDetailPageEvidence[]): StoredZipEntry {
  const delivery = state.delivery!
  return {
    name: 'detail-pages.json',
    data: frozenBytes({
      contractVersion: 1,
      taskId: state.taskId,
      productionAttempt: state.productionAttempt,
      deliveryHash: agentDeliveryHash(delivery),
      platform: delivery.platform,
      products: pages.map((page) => ({
        productId: page.productId,
        path: detailPageEntryName(page.productId, page.format),
        taskId: page.taskId,
        productionAttempt: page.productionAttempt,
        sourceRevision: page.sourceRevision,
        sourceStateHash: page.sourceStateHash,
        deliveryHash: page.deliveryHash,
        platform: page.platform,
        region: page.region,
        language: page.language,
        styleId: page.styleId,
        styleSource: page.styleSource,
        format: page.format,
        fileBytes: page.fileBytes,
        width: page.width,
        height: page.height,
        outputHash: page.outputHash,
        contentHash: page.contentHash,
        layout: page.layout,
        sections: page.sections,
        createdAt: page.createdAt,
      })),
    }),
  }
}

function assertDetailPageBytes(bytes: Buffer, page: AgentDetailPageEvidence, label: string): void {
  if (page.format === 'jpeg') {
    const dimensions = jpegDimensions(bytes)
    if (!dimensions || dimensions.width !== page.width || dimensions.height !== page.height) {
      throw new Error(label + ' detail page bytes do not match frozen dimensions: ' + page.productId)
    }
    return
  }
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    || bytes.readUInt32BE(16) !== page.width || bytes.readUInt32BE(20) !== page.height) {
    throw new Error(label + ' detail page bytes do not match frozen dimensions: ' + page.productId)
  }
}

function completeSkuMatrixEntries(state: AgentTaskState): StoredZipEntry[] {
  if (!state.delivery?.products.some((product) => product.specifications.skuMatrix)) return []
  const matrices = state.delivery.products.map((product) => ({ productId: product.productId, matrix: product.specifications.skuMatrix }))
  return [{ name: 'sku-matrix.json', data: frozenBytes({ contractVersion: 1, products: matrices }) }]
}

function completeEvidenceEntries(state: AgentTaskState): Array<{ descriptor: Omit<AgentPackageArtifactDescriptor, 'size' | 'hash'>; entry: StoredZipEntry }> {
  const frozen = requireCompletePackageState(state)
  const detailPages = requireFrozenDetailPages(state)
  const copy = frozenBytes({
    contractVersion: 1,
    products: frozen.delivery.products.map((product) => ({ productId: product.productId, copy: product.copy })),
  })
  const review = frozenBytes(frozen.review)
  const sources = frozenBytes({
    contractVersion: 1,
    taskId: state.taskId,
    productionAttempt: state.productionAttempt,
    sources: frozen.sourceImages,
  })
  const providerUsage = frozenBytes(frozen.execution)
  return [
    { descriptor: { kind: 'copy', path: 'copy.json' }, entry: { name: 'copy.json', data: copy } },
    { descriptor: { kind: 'review', path: 'review.json' }, entry: { name: 'review.json', data: review } },
    { descriptor: { kind: 'sources', path: 'source-manifest.json' }, entry: { name: 'source-manifest.json', data: sources } },
    { descriptor: { kind: 'provider-usage', path: 'provider-usage.json' }, entry: { name: 'provider-usage.json', data: providerUsage } },
    ...(detailPages === undefined ? [] : [{
      descriptor: { kind: 'detail-pages' as const, path: 'detail-pages.json' },
      entry: completeDetailPagesEntry(state, detailPages),
    }]),
  ]
}

function artifactDescriptor(
  descriptor: Omit<AgentPackageArtifactDescriptor, 'size' | 'hash'>,
  entry: StoredZipEntry,
): AgentPackageArtifactDescriptor {
  return { kind: descriptor.kind, path: descriptor.path, size: entry.data.length, hash: sha256(entry.data) }
}

function completeEvidenceDescriptors(state: AgentTaskState): AgentPackageArtifactDescriptor[] {
  const descriptors = completeEvidenceEntries(state).map(({ descriptor, entry }) => artifactDescriptor(descriptor, entry))
  const pages = requireFrozenDetailPages(state)
  for (const page of pages ?? []) {
    const bytes = readFileSync(page.outputPath)
    if (sha256(bytes) !== page.outputHash) {
      throw new Error('Frozen detail page bytes do not match verified evidence: ' + page.productId)
    }
    assertDetailPageBytes(bytes, page, 'Complete package evidence')
    descriptors.push(artifactDescriptor(
      { kind: 'detail-pages', path: detailPageEntryName(page.productId, page.format) },
      { name: detailPageEntryName(page.productId, page.format), data: bytes },
    ))
  }
  return descriptors
}

function buildCompleteAgentPackageContents(
  state: AgentTaskState,
  createdAt: string,
  binding: { revision: number; stateHash: string } | undefined,
  members: readonly StoredZipEntry[],
  contentsSchemaVersion?: number,
) {
  const evidence = completeEvidenceDescriptors(state)
  const previewEntry = members.find((entry) => entry.name === COMPLETE_PREVIEW_NAME)
  if (!previewEntry) throw new Error('Complete package contact sheet is missing')
  const previews = [artifactDescriptor({ kind: 'contact-sheet', path: COMPLETE_PREVIEW_NAME }, previewEntry)]
  const entries = [...members]
    .filter((entry) => entry.name !== COMPLETE_CONTENTS_NAME)
    .sort((left, right) => compareIds(left.name, right.name))
    .map((entry) => ({ name: entry.name, size: entry.data.length, sha256: sha256(entry.data) }))
  return {
    ...buildAgentPackageContents(state, createdAt, binding, contentsSchemaVersion),
    packageFormat: COMPLETE_PACKAGE_FORMAT,
    ...(state.delivery?.platform ? { deliveryPlatform: state.delivery.platform.platform } : {}),
    entries,
    evidence,
    previews,
  }
}

function hasBoundDetailPlatform(state: AgentTaskState): boolean {
  return Boolean(state.delivery?.platform)
}

/** Copies the frozen, reviewed page bytes; complete-v1 packaging never recomposes pages. */
async function completeDetailPageEntries(state: AgentTaskState): Promise<StoredZipEntry[]> {
  const pages = requireFrozenDetailPages(state)
  if (pages === undefined) return []
  const entries: StoredZipEntry[] = []
  for (const page of pages) {
    const bytes = await readFile(page.outputPath)
    if (sha256(bytes) !== page.outputHash) {
      throw new Error('Frozen detail page bytes do not match verified evidence: ' + page.productId)
    }
    assertDetailPageBytes(bytes, page, 'Complete package')
    entries.push({ name: detailPageEntryName(page.productId, page.format), data: bytes })
  }
  return entries
}

function completeMemberNames(state: AgentTaskState): string[] {
  const frozen = requireCompletePackageState(state)
  const pageFormatByProduct = new Map((state.detailPages ?? []).map((page) => [page.productId, page.format]))
  const detailPageNames = hasBoundDetailPlatform(state)
    ? state.delivery!.products.map((product) => detailPageEntryName(product.productId, pageFormatByProduct.get(product.productId) ?? 'png'))
    : []
  return [
    ...state.assets.map((asset, index) => packageAssetEntryName(index, asset)),
    ...frozen.sourceImages.map((source, index) => packageSourceEntryName(index, source.id, source.path)),
    ...(state.delivery ? ['delivery.json'] : []),
    ...completeSkuMatrixEntries(state).map((entry) => entry.name),
    ...completeEvidenceEntries(state).map(({ entry }) => entry.name),
    ...detailPageNames,
    COMPLETE_PREVIEW_NAME,
    COMPLETE_CONTENTS_NAME,
  ]
}

function assertCompleteZipBytes(
  state: AgentTaskState,
  bytes: Buffer,
  entries: readonly StoredZipEntry[],
  createdAt: string,
  label: string,
): void {
  const orderedEntries = completeMemberNames(state).map((name) => {
    const member = entries.find((entry) => entry.name === name)
    if (!member) throw new Error(label + ' member is missing: ' + name)
    return member
  })
  if (!bytes.equals(buildStoredZip(orderedEntries, createdAt))) {
    throw new Error(label + ' ZIP bytes are not deterministic')
  }
}

export async function buildCompleteAgentPackageEntries(
  state: AgentTaskState,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  contentsSchemaVersion?: number,
): Promise<StoredZipEntry[]> {
  const frozen = requireCompletePackageState(state)
  const entries: StoredZipEntry[] = []
  const previewAssets: AgentPackagePreviewAsset[] = []
  for (const [index, asset] of state.assets.entries()) {
    const data = await readFile(asset.path)
    if (sha256(data) !== asset.hash) throw new Error('Agent asset bytes do not match the verified asset: ' + asset.assetId)
    entries.push({ name: packageAssetEntryName(index, asset), data })
    previewAssets.push({ asset, data })
  }
  for (const [index, source] of frozen.sourceImages.entries()) {
    const data = await readFile(source.path)
    if (sha256(data) !== source.hash) throw new Error('Agent source image bytes do not match the uploaded source: ' + source.id)
    entries.push({ name: packageSourceEntryName(index, source.id, source.path), data })
  }
  entries.push({ name: 'delivery.json', data: frozenBytes(frozen.delivery) })
  entries.push(...completeSkuMatrixEntries(state))
  entries.push(...completeEvidenceEntries(state).map(({ entry }) => entry))
  entries.push(...await completeDetailPageEntries(state))
  const contactSheet = await buildAgentPackageContactSheet(previewAssets)
  entries.push({ name: COMPLETE_PREVIEW_NAME, data: contactSheet })
  const members = entries.filter((entry) => entry.name !== COMPLETE_CONTENTS_NAME)
  entries.push({ name: COMPLETE_CONTENTS_NAME, data: frozenBytes(buildCompleteAgentPackageContents(state, createdAt, binding, members, contentsSchemaVersion)) })
  return entries
}

export function getAgentPackageContentsHash(entries: readonly StoredZipEntry[]): string {
  const contents = entries.filter((entry) => entry.name === COMPLETE_CONTENTS_NAME)
  if (contents.length !== 1) throw new Error('Agent package must contain exactly one package-contents.json')
  return sha256(contents[0]!.data)
}

function requireExactEntryNames(actual: readonly StoredZipEntry[], expected: readonly string[], label: string): void {
  if (actual.length !== expected.length || new Set(actual.map((entry) => entry.name)).size !== actual.length
    || expected.some((name) => !actual.some((entry) => entry.name === name))) {
    throw new Error(label + ' entries do not match the complete-v1 package member set')
  }
}

function assertDetailPagePackageEntries(state: AgentTaskState, entries: readonly StoredZipEntry[], label: string): void {
  const delivery = state.delivery
  if (!delivery?.platform) {
    if (entries.some((entry) => entry.name === 'detail-pages.json' || entry.name.startsWith('detail-pages/'))) {
      throw new Error(label + ' detail page entries require a bound delivery platform')
    }
    return
  }
  const pages = requireFrozenDetailPages(state)!
  const expectedNames = ['detail-pages.json', ...pages.map((page) => detailPageEntryName(page.productId, page.format))]
  const actual = entries.filter((entry) => entry.name === 'detail-pages.json' || entry.name.startsWith('detail-pages/'))
  if (actual.length !== expectedNames.length || expectedNames.some((name) => !actual.some((entry) => entry.name === name))) {
    throw new Error(label + ' detail page member set does not match frozen evidence')
  }
  const expectedJson = completeDetailPagesEntry(state, pages)
  const jsonEntry = entries.find((entry) => entry.name === 'detail-pages.json')
  if (!jsonEntry || !jsonEntry.data.equals(expectedJson.data)) {
    throw new Error(label + ' detail-pages.json does not match frozen state evidence')
  }
  for (const page of pages) {
    const entry = entries.find((candidate) => candidate.name === detailPageEntryName(page.productId, page.format))
    if (!entry) throw new Error(label + ' detail page is missing: ' + page.productId)
    if (sha256(entry.data) !== page.outputHash) {
      throw new Error(label + ' detail page bytes do not match frozen evidence: ' + page.productId)
    }
    assertDetailPageBytes(entry.data, page, label)
  }
}

export function verifyCompleteAgentPackageEntries(
  state: AgentTaskState,
  entries: readonly StoredZipEntry[],
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  label = 'Complete package',
  contentsSchemaVersion?: number,
): void {
  const frozen = requireCompletePackageState(state)
  requireExactEntryNames(entries, completeMemberNames(state), label)
  const contents = entries.find((entry) => entry.name === COMPLETE_CONTENTS_NAME)
  if (!contents) throw new Error(label + ' package-contents.json is missing')
  const members = entries.filter((entry) => entry.name !== COMPLETE_CONTENTS_NAME)
  const expectedContentsBytes = frozenBytes(buildCompleteAgentPackageContents(state, createdAt, binding, members, contentsSchemaVersion))
  if (!contents.data.equals(expectedContentsBytes)) throw new Error(label + ' package-contents.json is not deterministic or contains inconsistent member metadata')
  const delivery = entries.find((entry) => entry.name === 'delivery.json')
  if (!delivery || !delivery.data.equals(frozenBytes(frozen.delivery))) throw new Error(label + ' delivery.json does not match frozen evidence')
  for (const matrix of completeSkuMatrixEntries(state)) {
    const entry = entries.find((candidate) => candidate.name === matrix.name)
    if (!entry || !entry.data.equals(matrix.data)) throw new Error(label + ' SKU matrix does not match frozen evidence')
  }
  for (const evidence of completeEvidenceEntries(state)) {
    const entry = entries.find((candidate) => candidate.name === evidence.entry.name)
    if (!entry || !entry.data.equals(evidence.entry.data)) throw new Error(label + ' evidence does not match frozen state: ' + evidence.entry.name)
  }
  for (const [index, asset] of state.assets.entries()) {
    const entry = entries.find((candidate) => candidate.name === packageAssetEntryName(index, asset))
    if (!entry || sha256(entry.data) !== asset.hash) throw new Error(label + ' asset bytes do not match the verified asset: ' + asset.assetId)
  }
  for (const [index, source] of frozen.sourceImages.entries()) {
    const entry = entries.find((candidate) => candidate.name === packageSourceEntryName(index, source.id, source.path))
    if (!entry || sha256(entry.data) !== source.hash) throw new Error(label + ' source image bytes do not match the uploaded source: ' + source.id)
  }
  assertDetailPagePackageEntries(state, entries, label)
  const preview = entries.find((entry) => entry.name === COMPLETE_PREVIEW_NAME)
  if (!preview) throw new Error(label + ' contact sheet is missing')
  try {
    assertAgentPackageContactSheetMetadata(state.assets, preview.data)
  } catch (error) {
    throw new Error(label + ' contact sheet is invalid: ' + (error instanceof Error ? error.message : String(error)))
  }
  getAgentPackageContentsHash(entries)
}

export async function verifyCompleteAgentPackageEntriesAsync(
  state: AgentTaskState,
  entries: readonly StoredZipEntry[],
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  label = 'Complete package',
  contentsSchemaVersion?: number,
): Promise<void> {
  verifyCompleteAgentPackageEntries(state, entries, createdAt, binding, label, contentsSchemaVersion)
  const previewAssets: AgentPackagePreviewAsset[] = state.assets.map((asset, index) => {
    const member = entries.find((entry) => entry.name === packageAssetEntryName(index, asset))
    if (!member) throw new Error(label + ' verified asset bytes are missing: ' + asset.assetId)
    return { asset, data: member.data }
  })
  const expectedPreview = await buildAgentPackageContactSheet(previewAssets)
  const preview = entries.find((entry) => entry.name === COMPLETE_PREVIEW_NAME)
  if (!preview || !preview.data.equals(expectedPreview)) {
    throw new Error(label + ' contact sheet bytes are not deterministic')
  }
}

export function verifyAgentPackageBytes(
  state: AgentTaskState,
  bytes: Buffer,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  complete = false,
  contentsSchemaVersion?: number,
): void {
  const entries = parseStoredZip(bytes)
  if (complete) {
    verifyCompleteAgentPackageEntries(state, entries, createdAt, binding, 'ZIP package', contentsSchemaVersion)
    assertCompleteZipBytes(state, bytes, entries, createdAt, 'ZIP package')
  } else {
    verifyAgentPackageEntries(state, entries, createdAt, binding, 'ZIP package', contentsSchemaVersion)
  }
}

export interface VerifiedAgentPackagePath {
  readonly kind: 'directory' | 'zip'
  readonly hash: string
  readonly memberNames: readonly string[]
}

/** One immutable read of a directory package, shared by verification and manifest construction. */
export interface AgentPackageDirectorySnapshot {
  readonly path: string
  readonly entries: readonly StoredZipEntry[]
  readonly treeHash: string
  readonly memberNames: readonly string[]
  readonly createdAt: string
}

function samePackagePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function readCreatedAtFromEntries(entries: readonly StoredZipEntry[], label: string): string {
  const contents = entries.filter((entry) => entry.name === COMPLETE_CONTENTS_NAME)
  if (contents.length !== 1 || !contents[0]) throw new Error(label + ' must contain exactly one package-contents.json')
  let parsed: unknown
  try {
    parsed = JSON.parse(contents[0].data.toString('utf8'))
  } catch {
    throw new Error(label + ' contents are not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || !('createdAt' in parsed)
    || typeof parsed.createdAt !== 'string' || !Number.isFinite(new Date(parsed.createdAt).getTime())) {
    throw new Error(label + ' contents contain an invalid createdAt')
  }
  return parsed.createdAt
}

function directorySnapshot(path: string, files: readonly StoredZipEntry[], directories: ReadonlySet<string>): AgentPackageDirectorySnapshot {
  const entries = [...files].sort((left, right) => compareIds(left.name, right.name))
  const expectedDirectories = new Set<string>()
  for (const file of entries) {
    const parts = file.name.split('/')
    for (let index = 1; index < parts.length; index += 1) expectedDirectories.add(parts.slice(0, index).join('/'))
  }
  if (directories.size !== expectedDirectories.size || [...directories].some((name) => !expectedDirectories.has(name))) {
    throw new Error('Package directory entries do not match the agent task assets')
  }
  const tree = entries.map((entry) => ({ name: entry.name, size: entry.data.length, sha256: sha256(entry.data) }))
  return Object.freeze({
    path,
    entries: Object.freeze(entries),
    treeHash: sha256('dsh-xxj-design-agent-package-directory-v1\n' + JSON.stringify(tree) + '\n'),
    memberNames: Object.freeze(tree.map((member) => member.name)),
    createdAt: readCreatedAtFromEntries(entries, 'Agent package directory'),
  })
}

function readDirectorySnapshotSync(packagePath: string): AgentPackageDirectorySnapshot {
  const requestedPath = resolve(packagePath.trim())
  const requestedRoot = lstatSync(requestedPath)
  if (requestedRoot.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  const normalizedPath = realpathSync.native(requestedPath)
  assertPackagePathNotLinked(requestedPath, normalizedPath)
  const root = lstatSync(normalizedPath)
  if (root.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  if (!root.isDirectory()) throw new Error('Agent package directory artifact must point to a regular directory')
  const files: StoredZipEntry[] = []
  const directories = new Set<string>()
  const walk = (directory: string): void => {
    const children = readdirSync(directory, { withFileTypes: true })
    children.sort((left, right) => compareIds(left.name, right.name))
    for (const child of children) {
      const absolute = join(directory, child.name)
      assertPackagePathNotLinked(absolute, absolute)
      const name = relative(normalizedPath, absolute).split(sep).join('/')
      assertSafeEntryName(name)
      const stat = lstatSync(absolute)
      if (stat.isSymbolicLink()) throw new Error('Agent package directory must not contain symbolic links')
      if (stat.isDirectory()) {
        directories.add(name)
        walk(absolute)
      } else if (stat.isFile()) {
        files.push({ name, data: readFileSync(absolute) })
      } else {
        throw new Error('Agent package directory contains a non-regular entry: ' + name)
      }
    }
  }
  walk(normalizedPath)
  return directorySnapshot(normalizedPath, files, directories)
}

export async function readAgentPackageDirectorySnapshot(packagePath: string): Promise<AgentPackageDirectorySnapshot> {
  const requestedPath = resolve(packagePath.trim())
  const requestedRoot = await lstat(requestedPath)
  if (requestedRoot.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  const normalizedPath = realpathSync.native(requestedPath)
  assertPackagePathNotLinked(requestedPath, normalizedPath)
  const root = await lstat(normalizedPath)
  if (root.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  if (!root.isDirectory()) throw new Error('Agent package directory artifact must point to a regular directory')
  const files: StoredZipEntry[] = []
  const directories = new Set<string>()
  const walk = async (directory: string): Promise<void> => {
    const children = await readdir(directory, { withFileTypes: true })
    children.sort((left, right) => compareIds(left.name, right.name))
    for (const child of children) {
      const absolute = join(directory, child.name)
      assertPackagePathNotLinked(absolute, absolute)
      const name = relative(normalizedPath, absolute).split(sep).join('/')
      assertSafeEntryName(name)
      const stat = await lstat(absolute)
      if (stat.isSymbolicLink()) throw new Error('Agent package directory must not contain symbolic links')
      if (stat.isDirectory()) {
        directories.add(name)
        await walk(absolute)
      } else if (stat.isFile()) {
        files.push({ name, data: await readFile(absolute) })
      } else {
        throw new Error('Agent package directory contains a non-regular entry: ' + name)
      }
    }
  }
  await walk(normalizedPath)
  return directorySnapshot(normalizedPath, files, directories)
}

export function verifyAgentPackageDirectorySnapshotSync(
  state: AgentTaskState,
  snapshot: AgentPackageDirectorySnapshot,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  complete = false,
  contentsSchemaVersion?: number,
): VerifiedAgentPackagePath {
  if (snapshot.createdAt !== createdAt) throw new Error('Agent package directory timestamp does not match its package-contents.json')
  if (complete) verifyCompleteAgentPackageEntries(state, snapshot.entries, createdAt, binding, 'Package directory', contentsSchemaVersion)
  else verifyAgentPackageEntries(state, snapshot.entries, createdAt, binding, 'Package directory', contentsSchemaVersion)
  return { kind: 'directory', hash: snapshot.treeHash, memberNames: snapshot.memberNames }
}

export async function verifyAgentPackageDirectorySnapshotAsync(
  state: AgentTaskState,
  snapshot: AgentPackageDirectorySnapshot,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  complete = false,
  contentsSchemaVersion?: number,
): Promise<VerifiedAgentPackagePath> {
  if (snapshot.createdAt !== createdAt) throw new Error('Agent package directory timestamp does not match its package-contents.json')
  if (complete) await verifyCompleteAgentPackageEntriesAsync(state, snapshot.entries, createdAt, binding, 'Package directory', contentsSchemaVersion)
  else verifyAgentPackageEntries(state, snapshot.entries, createdAt, binding, 'Package directory', contentsSchemaVersion)
  return { kind: 'directory', hash: snapshot.treeHash, memberNames: snapshot.memberNames }
}

export async function verifyAgentPackagePath(
  state: AgentTaskState,
  packagePath: string,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  complete = false,
  contentsSchemaVersion?: number,
): Promise<VerifiedAgentPackagePath> {
  const requestedPath = resolve(packagePath.trim())
  const requestedRoot = await lstat(requestedPath)
  if (requestedRoot.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  const normalizedPath = realpathSync.native(requestedPath)
  assertPackagePathNotLinked(requestedPath, normalizedPath)
  const root = await lstat(normalizedPath)
  if (root.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  if (root.isFile()) {
    const bytes = await readFile(normalizedPath)
    const entries = parseStoredZip(bytes)
    if (complete) {
      await verifyCompleteAgentPackageEntriesAsync(state, entries, createdAt, binding, 'ZIP package', contentsSchemaVersion)
      assertCompleteZipBytes(state, bytes, entries, createdAt, 'ZIP package')
    } else {
      verifyAgentPackageBytes(state, bytes, createdAt, binding, false, contentsSchemaVersion)
    }
    return { kind: 'zip', hash: sha256(bytes), memberNames: entries.map((entry) => entry.name) }
  }
  if (!root.isDirectory()) throw new Error('Agent package path must be a regular file or directory')
  const snapshot = await readAgentPackageDirectorySnapshot(requestedPath)
  return verifyAgentPackageDirectorySnapshotAsync(state, snapshot, createdAt, binding, complete, contentsSchemaVersion)
}

function assertArtifactDescriptor(value: AgentPackageArtifactDescriptor): void {
  if (!value || typeof value.path !== 'string' || !value.path || !Number.isSafeInteger(value.size) || value.size < 0
    || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)) {
    throw new Error('Agent package artifact descriptor is invalid')
  }
  if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(['hash', 'kind', 'path', 'size'])) {
    throw new Error('Agent package artifact descriptor has unexpected fields')
  }
  assertSafeEntryName(value.path)
  if (!['contact-sheet', 'html', 'copy', 'review', 'sources', 'provider-usage', 'detail-pages'].includes(value.kind)) {
    throw new Error('Agent package artifact descriptor kind is invalid')
  }
}

function assertArtifactDescriptorList(actual: readonly AgentPackageArtifactDescriptor[], expected: readonly AgentPackageArtifactDescriptor[], label: string): void {
  if (!Array.isArray(actual) || actual.length !== expected.length) throw new Error('Agent package ' + label + ' descriptor set is invalid')
  for (const descriptor of actual) assertArtifactDescriptor(descriptor)
  const remaining = [...actual]
  for (const descriptor of expected) {
    const index = remaining.findIndex((candidate) => candidate.kind === descriptor.kind && candidate.path === descriptor.path
      && candidate.size === descriptor.size && candidate.hash === descriptor.hash)
    if (index < 0) throw new Error('Agent package ' + label + ' descriptors do not match the complete package')
    remaining.splice(index, 1)
  }
  if (remaining.length !== 0) throw new Error('Agent package ' + label + ' descriptors contain unexpected entries')
}

function assertArtifactsShape(artifacts: AgentPackageArtifacts): void {
  if (!artifacts || !artifacts.directory || !Array.isArray(artifacts.previews) || !Array.isArray(artifacts.evidence)) {
    throw new Error('Agent package artifacts are invalid')
  }
  if (typeof artifacts.directory.path !== 'string' || !artifacts.directory.path.trim()
    || typeof artifacts.directory.treeHash !== 'string' || !/^[a-f0-9]{64}$/.test(artifacts.directory.treeHash)
    || !Number.isSafeInteger(artifacts.directory.fileCount) || artifacts.directory.fileCount < 1) {
    throw new Error('Agent package directory artifact descriptor is invalid')
  }
  if (typeof artifacts.contentsHash !== 'string' || !/^[a-f0-9]{64}$/.test(artifacts.contentsHash)) {
    throw new Error('Agent package contents hash artifact descriptor is invalid')
  }
  for (const descriptor of artifacts.previews) assertArtifactDescriptor(descriptor)
  for (const descriptor of artifacts.evidence) assertArtifactDescriptor(descriptor)
}

export function buildAgentPackageArtifactsFromSnapshot(
  state: AgentTaskState,
  snapshot: AgentPackageDirectorySnapshot,
): AgentPackageArtifacts {
  const kindForPath = (path: string): AgentPackageArtifactDescriptor['kind'] | undefined => {
    if (path === COMPLETE_PREVIEW_NAME) return 'contact-sheet'
    if (path === 'copy.json') return 'copy'
    if (path === 'review.json') return 'review'
    if (path === 'source-manifest.json') return 'sources'
    if (path === 'provider-usage.json') return 'provider-usage'
    if (path === 'detail-pages.json' || path.startsWith('detail-pages/')) return 'detail-pages'
    return undefined
  }
  const previews: AgentPackageArtifactDescriptor[] = []
  const evidence: AgentPackageArtifactDescriptor[] = []
  for (const member of snapshot.entries) {
    const kind = kindForPath(member.name)
    if (!kind) continue
    const item = artifactDescriptor({ kind, path: member.name }, member)
    if (kind === 'contact-sheet') previews.push(item)
    else evidence.push(item)
  }
  if (previews.length !== 1 || previews[0]?.kind !== 'contact-sheet') {
    throw new Error('Complete packages require exactly one contact-sheet preview')
  }
  const requiredEvidence = new Set<AgentPackageArtifactDescriptor['kind']>(['copy', 'review', 'sources', 'provider-usage'])
  if (hasBoundDetailPlatform(state)) requiredEvidence.add('detail-pages')
  for (const item of evidence) requiredEvidence.delete(item.kind)
  if (requiredEvidence.size > 0) throw new Error('Complete package evidence is incomplete')
  return Object.freeze({
    directory: Object.freeze({ path: snapshot.path, treeHash: snapshot.treeHash, fileCount: snapshot.entries.length }),
    previews: Object.freeze(previews),
    evidence: Object.freeze(evidence),
    contentsHash: getAgentPackageContentsHash(snapshot.entries),
  })
}

function assertAgentPackageArtifactsFromSnapshot(
  state: AgentTaskState,
  artifacts: AgentPackageArtifacts,
  snapshot: AgentPackageDirectorySnapshot,
): void {
  if (!samePackagePath(snapshot.path, resolve(artifacts.directory.path.trim()))
    || snapshot.treeHash !== artifacts.directory.treeHash || snapshot.memberNames.length !== artifacts.directory.fileCount) {
    throw new Error('Agent package directory artifact does not match the verified package')
  }
  const contentsHash = getAgentPackageContentsHash(snapshot.entries)
  if (contentsHash !== artifacts.contentsHash) throw new Error('Agent package contents hash does not match the verified directory')
  const previewEntry = snapshot.entries.find((entry) => entry.name === COMPLETE_PREVIEW_NAME)
  if (!previewEntry) throw new Error('Agent package contact sheet artifact is missing')
  assertArtifactDescriptorList(artifacts.previews, [artifactDescriptor({ kind: 'contact-sheet', path: COMPLETE_PREVIEW_NAME }, previewEntry)], 'preview')
  assertArtifactDescriptorList(artifacts.evidence, completeEvidenceDescriptors(state), 'evidence')
}

export function verifyAgentPackageArtifactsFromSnapshotSync(
  state: AgentTaskState,
  artifacts: AgentPackageArtifacts,
  snapshot: AgentPackageDirectorySnapshot,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  contentsSchemaVersion?: number,
): void {
  assertArtifactsShape(artifacts)
  verifyAgentPackageDirectorySnapshotSync(state, snapshot, createdAt, binding, true, contentsSchemaVersion)
  assertAgentPackageArtifactsFromSnapshot(state, artifacts, snapshot)
}

export async function verifyAgentPackageArtifactsFromSnapshotAsync(
  state: AgentTaskState,
  artifacts: AgentPackageArtifacts,
  snapshot: AgentPackageDirectorySnapshot,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  contentsSchemaVersion?: number,
): Promise<void> {
  assertArtifactsShape(artifacts)
  await verifyAgentPackageDirectorySnapshotAsync(state, snapshot, createdAt, binding, true, contentsSchemaVersion)
  assertAgentPackageArtifactsFromSnapshot(state, artifacts, snapshot)
}

export function verifyAgentPackageArtifactsSync(
  state: AgentTaskState,
  artifacts: AgentPackageArtifacts,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  contentsSchemaVersion?: number,
): void {
  assertArtifactsShape(artifacts)
  const snapshot = readDirectorySnapshotSync(artifacts.directory.path)
  verifyAgentPackageArtifactsFromSnapshotSync(state, artifacts, snapshot, createdAt, binding, contentsSchemaVersion)
}

export async function verifyAgentPackageArtifacts(
  state: AgentTaskState,
  artifacts: AgentPackageArtifacts,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  contentsSchemaVersion?: number,
): Promise<void> {
  assertArtifactsShape(artifacts)
  const snapshot = await readAgentPackageDirectorySnapshot(artifacts.directory.path)
  await verifyAgentPackageArtifactsFromSnapshotAsync(state, artifacts, snapshot, createdAt, binding, contentsSchemaVersion)
}

export function verifyAgentPackagePathSync(
  state: AgentTaskState,
  packagePath: string,
  createdAt: string,
  binding?: { revision: number; stateHash: string },
  complete = false,
  contentsSchemaVersion?: number,
): VerifiedAgentPackagePath {
  const requestedPath = resolve(packagePath.trim())
  const requestedRoot = lstatSync(requestedPath)
  if (requestedRoot.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  const normalizedPath = realpathSync.native(requestedPath)
  assertPackagePathNotLinked(requestedPath, normalizedPath)
  const root = lstatSync(normalizedPath)
  if (root.isSymbolicLink()) throw new Error('Agent package path must not be a symbolic link')
  if (root.isFile()) {
    const bytes = readFileSync(normalizedPath)
    const entries = parseStoredZip(bytes)
    verifyAgentPackageBytes(state, bytes, createdAt, binding, complete, contentsSchemaVersion)
    return { kind: 'zip', hash: sha256(bytes), memberNames: entries.map((entry) => entry.name) }
  }
  if (!root.isDirectory()) throw new Error('Agent package path must be a regular file or directory')
  const snapshot = readDirectorySnapshotSync(requestedPath)
  return verifyAgentPackageDirectorySnapshotSync(state, snapshot, createdAt, binding, complete, contentsSchemaVersion)
}
