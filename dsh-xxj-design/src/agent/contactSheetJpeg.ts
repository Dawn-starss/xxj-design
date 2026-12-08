import type { AgentAssetReference } from './interaction.ts'

export interface AgentPackagePreviewAssetMetadata {
  readonly assetId: string
  readonly productId: string
  readonly role: string
  readonly hash: string
  readonly width: number
  readonly height: number
}

export interface AgentPackagePreviewMetadata {
  readonly packageFormat: 'complete-v1'
  readonly kind: 'contact-sheet'
  readonly sheet: {
    readonly width: number
    readonly height: number
    readonly columns: number
  }
  readonly assets: readonly AgentPackagePreviewAssetMetadata[]
}

export const CONTACT_SHEET_TILE_WIDTH = 480
export const CONTACT_SHEET_IMAGE_HEIGHT = 360
export const CONTACT_SHEET_TILE_HEIGHT = 448
export const CONTACT_SHEET_COLUMNS = 3
const MAX_COMMENT_PAYLOAD = 60_000

export function contactSheetDimensions(assetCount: number): { width: number; height: number } {
  if (!Number.isSafeInteger(assetCount) || assetCount <= 0) throw new Error('A complete package contact sheet requires at least one asset')
  return {
    width: CONTACT_SHEET_COLUMNS * CONTACT_SHEET_TILE_WIDTH,
    height: Math.ceil(assetCount / CONTACT_SHEET_COLUMNS) * CONTACT_SHEET_TILE_HEIGHT,
  }
}

export function insertJpegComments(jpeg: Buffer, metadata: AgentPackagePreviewMetadata): Buffer {
  if (jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) {
    throw new Error('Contact sheet encoder did not produce a valid JPEG')
  }
  const json = Buffer.from(JSON.stringify(metadata), 'utf8')
  const markers: Buffer[] = []
  for (let offset = 0, index = 0; offset < json.length; offset += MAX_COMMENT_PAYLOAD, index += 1) {
    const payload = json.subarray(offset, Math.min(offset + MAX_COMMENT_PAYLOAD, json.length))
    const body = Buffer.allocUnsafe(4 + payload.length)
    body.writeUInt32BE(index, 0)
    payload.copy(body, 4)
    const comment = Buffer.allocUnsafe(4 + body.length)
    comment.writeUInt16BE(0xfffe, 0)
    comment.writeUInt16BE(body.length + 2, 2)
    body.copy(comment, 4)
    markers.push(comment)
  }
  return Buffer.concat([jpeg.subarray(0, 2), ...markers, jpeg.subarray(2)])
}

function parseJpeg(bytes: Buffer): { comments: Buffer[]; width: number; height: number } {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
    throw new Error('Contact sheet is not a complete JPEG')
  }
  const comments: Buffer[] = []
  let width = 0
  let height = 0
  let offset = 2
  while (offset < bytes.length - 2) {
    if (bytes[offset] !== 0xff) throw new Error('Contact sheet JPEG marker structure is invalid')
    while (bytes[offset] === 0xff) offset += 1
    const marker = bytes[offset]
    offset += 1
    if (marker === undefined) throw new Error('Contact sheet JPEG is truncated')
    if (marker === 0xda || marker === 0xd9) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length - 2) throw new Error('Contact sheet JPEG segment is truncated')
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length - 2) throw new Error('Contact sheet JPEG segment length is invalid')
    const payload = bytes.subarray(offset + 2, offset + length)
    if (marker === 0xfe && payload.length >= 4) {
      if (payload.readUInt32BE(0) !== comments.length) throw new Error('Contact sheet JPEG metadata chunks are out of order')
      comments.push(payload.subarray(4))
    }
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (payload.length < 5) throw new Error('Contact sheet JPEG frame is invalid')
      height = payload.readUInt16BE(1)
      width = payload.readUInt16BE(3)
    }
    offset += length
  }
  if (!width || !height) throw new Error('Contact sheet JPEG frame dimensions are missing')
  return { comments, width, height }
}

export function readAgentPackageContactSheetMetadata(bytes: Buffer): AgentPackagePreviewMetadata {
  const parsed = parseJpeg(bytes)
  if (!parsed.comments.length) throw new Error('Contact sheet JPEG coverage metadata is missing')
  const json = Buffer.concat(parsed.comments).toString('utf8')
  let metadata: unknown
  try { metadata = JSON.parse(json) as unknown } catch {
    throw new Error('Contact sheet JPEG coverage metadata is not valid JSON')
  }
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('Contact sheet JPEG coverage metadata is invalid')
  }
  const value = metadata as Partial<AgentPackagePreviewMetadata>
  if (value.packageFormat !== 'complete-v1' || value.kind !== 'contact-sheet'
    || !value.sheet || value.sheet.width !== parsed.width || value.sheet.height !== parsed.height
    || !Number.isSafeInteger(value.sheet.columns) || value.sheet.columns <= 0
    || !Array.isArray(value.assets) || value.assets.length === 0) {
    throw new Error('Contact sheet JPEG coverage metadata is invalid')
  }
  for (const asset of value.assets) {
    if (!asset || typeof asset !== 'object' || typeof asset.assetId !== 'string' || typeof asset.productId !== 'string'
      || typeof asset.role !== 'string' || typeof asset.hash !== 'string' || !Number.isSafeInteger(asset.width)
      || !Number.isSafeInteger(asset.height) || !asset.width || !asset.height) {
      throw new Error('Contact sheet JPEG asset coverage metadata is invalid')
    }
  }
  return metadata as AgentPackagePreviewMetadata
}

export function assertAgentPackageContactSheetMetadata(assets: readonly AgentAssetReference[], bytes: Buffer): AgentPackagePreviewMetadata {
  const metadata = readAgentPackageContactSheetMetadata(bytes)
  if (assets.length === 0) throw new Error('A complete package contact sheet requires at least one asset')
  const expected: AgentPackagePreviewMetadata = {
    packageFormat: 'complete-v1',
    kind: 'contact-sheet',
    sheet: { ...contactSheetDimensions(assets.length), columns: CONTACT_SHEET_COLUMNS },
    assets: assets.map((asset) => ({
      assetId: asset.assetId,
      productId: asset.productId,
      role: asset.role,
      hash: asset.hash,
      width: asset.width,
      height: asset.height,
    })),
  }
  if (JSON.stringify(metadata) !== JSON.stringify(expected)) {
    throw new Error('Contact sheet JPEG coverage does not match every agent asset')
  }
  return metadata
}
