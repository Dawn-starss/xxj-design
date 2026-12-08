import { readFile, writeFile } from 'node:fs/promises'
import sharp from 'sharp'

export interface PostProcessComfyOutputInput {
  readonly inputPath: string
  readonly outputPath: string
  readonly width: number
  readonly height: number
  readonly overlaySvg: string
}

export async function postProcessComfyOutput(input: PostProcessComfyOutputInput): Promise<void> {
  await sharp(input.inputPath)
    .resize(input.width, input.height, { fit: 'cover', position: 'attention' })
    .composite([{ input: Buffer.from(input.overlaySvg, 'utf8') }])
    .png()
    .toFile(input.outputPath)
}

export interface NormalizeSeedreamOutputInput {
  readonly dataBase64: string
  readonly width: number
  readonly height: number
  readonly extension: '.png' | '.jpg' | '.webp'
}

export async function normalizeSeedreamOutput(input: NormalizeSeedreamOutputInput): Promise<{ dataBase64: string; resized: boolean }> {
  const generated = Buffer.from(input.dataBase64, 'base64')
  const metadata = await sharp(generated).metadata()
  const resized = metadata.width !== input.width || metadata.height !== input.height
  const outputBytes = resized
    ? await sharp(generated)
      .resize(input.width, input.height, { fit: 'fill' })
      .toFormat(input.extension === '.png' ? 'png' : input.extension === '.jpg' ? 'jpeg' : 'webp')
      .toBuffer()
    : generated
  return { dataBase64: outputBytes.toString('base64'), resized }
}

export async function removeAlphaAndWrite(options: { inputPath: string; outputPath: string }): Promise<{ removed: boolean; outputPath: string }> {
  const bytes = await readFile(options.inputPath)
  const metadata = await sharp(bytes).metadata()
  if (!metadata.hasAlpha) return { removed: false, outputPath: options.outputPath }
  const opaque = await sharp(bytes).removeAlpha().png().toBuffer()
  await writeFile(options.outputPath, opaque)
  return { removed: true, outputPath: options.outputPath }
}
