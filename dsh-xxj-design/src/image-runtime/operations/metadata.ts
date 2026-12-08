import sharp, { type Metadata } from 'sharp'
import {
  decodeBase64,
  encodeBase64,
  requireString,
  type ImageMetadata,
  type InspectImageResult,
  type JsonObject,
  type SharpMetadataResult,
} from '../protocol.ts'

export type { ImageMetadata, InspectImageResult, SharpMetadataResult } from '../protocol.ts'

export function toImageMetadata(metadata: Metadata): ImageMetadata {
  const width = metadata.width
  const height = metadata.height
  if (!width || !height || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)) {
    throw new Error('Image has no decodable dimensions')
  }
  return {
    format: metadata.format ?? 'unknown',
    width,
    height,
    hasAlpha: metadata.hasAlpha === true,
  }
}

function optionalString(value: string | Buffer | undefined): string | undefined {
  const text = typeof value === 'string' ? value : value?.toString('utf8')
  return text && text.length > 0 ? text : undefined
}

function detailedMetadata(metadata: Metadata): SharpMetadataResult {
  const basic = toImageMetadata(metadata)
  const result: SharpMetadataResult = { ...basic }
  if (metadata.space) result.space = metadata.space
  if (typeof metadata.channels === 'number') result.channels = metadata.channels
  if (optionalString(metadata.depth)) result.depth = optionalString(metadata.depth)!
  if (typeof metadata.orientation === 'number') result.orientation = metadata.orientation
  if (typeof metadata.pages === 'number') result.pages = metadata.pages
  if (typeof metadata.pageHeight === 'number') result.pageHeight = metadata.pageHeight
  if (typeof metadata.isProgressive === 'boolean') result.isProgressive = metadata.isProgressive
  if (optionalString(metadata.compression)) result.compression = optionalString(metadata.compression)!
  if (optionalString(metadata.resolutionUnit)) result.resolutionUnit = optionalString(metadata.resolutionUnit)!
  if (typeof metadata.density === 'number') result.density = metadata.density
  if (typeof metadata.hasProfile === 'boolean') result.hasProfile = metadata.hasProfile
  if (optionalString(metadata.exif)) result.exif = optionalString(metadata.exif)!
  if (optionalString(metadata.iptc)) result.iptc = optionalString(metadata.iptc)!
  if (optionalString(metadata.xmp)) result.xmp = optionalString(metadata.xmp)!
  return result
}

export async function inspectImageBytes(params: JsonObject): Promise<InspectImageResult> {
  const bytes = decodeBase64(requireString(params, 'dataBase64'))
  return toImageMetadata(await sharp(bytes, { failOn: 'error' }).metadata())
}

export async function inspectImageFile(params: JsonObject): Promise<InspectImageResult> {
  const path = requireString(params, 'path')
  return toImageMetadata(await sharp(path, { failOn: 'error' }).metadata())
}

export async function metadata(params: JsonObject): Promise<SharpMetadataResult> {
  const source = params['path'] ?? params['dataBase64']
  if (typeof source !== 'string') throw new TypeError('metadata requires path or dataBase64')
  const image = source === params['dataBase64']
    ? sharp(decodeBase64(source), { failOn: 'error' })
    : sharp(requireString(params, 'path'), { failOn: 'error' })
  return detailedMetadata(await image.metadata())
}

export async function removeAlphaBytes(params: JsonObject): Promise<{ dataBase64: string }> {
  const bytes = decodeBase64(requireString(params, 'dataBase64'))
  const output = await sharp(bytes, { failOn: 'error' }).removeAlpha().png().toBuffer()
  return { dataBase64: encodeBase64(output) }
}

export async function removeAlphaImage(params: JsonObject): Promise<{ removed: boolean; outputPath: string }> {
  const inputPath = requireString(params, 'inputPath')
  const outputPath = requireString(params, 'outputPath')
  const input = await import('node:fs/promises').then(({ readFile }) => readFile(inputPath))
  const imageMetadata = await sharp(input, { failOn: 'error' }).metadata()
  if (!imageMetadata.hasAlpha) return { removed: false, outputPath }
  const output = await sharp(input, { failOn: 'error' }).removeAlpha().png().toBuffer()
  await import('node:fs/promises').then(({ writeFile }) => writeFile(outputPath, output))
  return { removed: true, outputPath }
}

export async function ping(): Promise<{ pong: true }> {
  return { pong: true }
}
