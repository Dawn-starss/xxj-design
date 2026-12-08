import sharp, { type Sharp } from 'sharp'
import {
  CONTACT_SHEET_COLUMNS,
  CONTACT_SHEET_IMAGE_HEIGHT,
  CONTACT_SHEET_TILE_HEIGHT,
  CONTACT_SHEET_TILE_WIDTH,
  assertAgentPackageContactSheetMetadata,
  contactSheetDimensions,
  insertJpegComments,
  type AgentPackagePreviewAssetMetadata,
  type AgentPackagePreviewMetadata,
} from '../../agent/contactSheetJpeg.ts'
import { sha256 } from '../../core/hash.ts'
import type { AgentAssetReference } from '../../agent/interaction.ts'

const MAX_INPUT_PIXELS = 268_402_689

export interface PackageContactSheetRpcAsset {
  readonly asset: AgentAssetReference
  readonly dataBase64: string
}

function xmlText(value: string): string {
  return value.replace(/[<>&"']/g, (character) => {
    if (character === '<') return '&lt;'
    if (character === '>') return '&gt;'
    if (character === '&') return '&amp;'
    if (character === '"') return '&quot;'
    return '&apos;'
  })
}

function svgLabel(value: string, x: number, y: number, size: number, weight: number): string {
  const maxCharacters = Math.floor((CONTACT_SHEET_TILE_WIDTH - 32) / (size * 0.62))
  const spacing = value.length > maxCharacters
    ? ` textLength="${CONTACT_SHEET_TILE_WIDTH - 32}" lengthAdjust="spacingAndGlyphs"`
    : ''
  return `<text x="${x}" y="${y}" font-family="DejaVu Sans,Arial,sans-serif" font-size="${size}" font-weight="${weight}" fill="#20201e"${spacing}>${xmlText(value)}</text>`
}

/** Runs only inside the image child; the parent validates hashes again before publication. */
export async function buildPackageContactSheet(input: { assets: readonly PackageContactSheetRpcAsset[] }): Promise<{ dataBase64: string }> {
  if (!input.assets.length) throw new Error('A complete package contact sheet requires at least one asset')
  const ids = new Set<string>()
  const decoded: Array<{ input: Buffer; left: number; top: number }> = []
  const metadataAssets: AgentPackagePreviewAssetMetadata[] = []
  for (const item of input.assets) {
    const { asset } = item
    const data = Buffer.from(item.dataBase64, 'base64')
    if (!asset.assetId || !asset.productId || !asset.role) throw new Error('Contact sheet asset identity is incomplete')
    if (ids.has(asset.assetId)) throw new Error('Contact sheet asset IDs must be unique')
    ids.add(asset.assetId)
    if (sha256(data) !== asset.hash) throw new Error('Contact sheet asset bytes do not match the verified asset: ' + asset.assetId)
    let image: Sharp
    try {
      image = sharp(data, { failOn: 'error', limitInputPixels: MAX_INPUT_PIXELS })
      const metadata = await image.metadata()
      if (!metadata.width || !metadata.height || metadata.width <= 0 || metadata.height <= 0) {
        throw new Error('Contact sheet asset has no decodable dimensions: ' + asset.assetId)
      }
      metadataAssets.push({
        assetId: asset.assetId,
        productId: asset.productId,
        role: asset.role,
        hash: asset.hash,
        width: asset.width,
        height: asset.height,
      })
      const resized = await image.clone().rotate().ensureAlpha().resize({
        width: CONTACT_SHEET_TILE_WIDTH,
        height: CONTACT_SHEET_IMAGE_HEIGHT,
        fit: 'inside',
        withoutEnlargement: true,
      }).png().toBuffer({ resolveWithObject: true })
      const index = decoded.length
      const left = (index % CONTACT_SHEET_COLUMNS) * CONTACT_SHEET_TILE_WIDTH + Math.floor((CONTACT_SHEET_TILE_WIDTH - resized.info.width) / 2)
      const top = Math.floor(index / CONTACT_SHEET_COLUMNS) * CONTACT_SHEET_TILE_HEIGHT + Math.floor((CONTACT_SHEET_IMAGE_HEIGHT - resized.info.height) / 2)
      decoded.push({ input: resized.data, left, top })
    } catch (error) {
      throw new Error('Contact sheet could not decode asset ' + asset.assetId + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const dimensions = contactSheetDimensions(input.assets.length)
  const labels: string[] = []
  for (const [index, asset] of metadataAssets.entries()) {
    const x = (index % CONTACT_SHEET_COLUMNS) * CONTACT_SHEET_TILE_WIDTH + 16
    const y = Math.floor(index / CONTACT_SHEET_COLUMNS) * CONTACT_SHEET_TILE_HEIGHT
    labels.push(svgLabel(asset.productId, x, y + 388, 16, 700))
    labels.push(svgLabel(asset.role, x, y + 414, 13, 400))
    labels.push(svgLabel(asset.assetId, x, y + 438, 12, 400))
  }
  const overlay = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${dimensions.width}" height="${dimensions.height}" viewBox="0 0 ${dimensions.width} ${dimensions.height}">${labels.join('')}</svg>`, 'utf8')
  try {
    const jpeg = await sharp({ create: { width: dimensions.width, height: dimensions.height, channels: 3, background: '#ebe7e1' } })
      .composite([...decoded, { input: overlay, top: 0, left: 0 }])
      .jpeg({ quality: 90, progressive: false, chromaSubsampling: '4:4:4', mozjpeg: true })
      .toBuffer()
    const metadata: AgentPackagePreviewMetadata = {
      packageFormat: 'complete-v1',
      kind: 'contact-sheet',
      sheet: { ...dimensions, columns: CONTACT_SHEET_COLUMNS },
      assets: metadataAssets,
    }
    const result = insertJpegComments(jpeg, metadata)
    assertAgentPackageContactSheetMetadata(input.assets.map((item) => item.asset), result)
    return { dataBase64: result.toString('base64') }
  } catch (error) {
    throw new Error('Contact sheet generation failed: ' + (error instanceof Error ? error.message : String(error)))
  }
}
