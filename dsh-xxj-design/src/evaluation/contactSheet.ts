import { buildFidelityContactSheet as runBuildFidelityContactSheet } from '../image-runtime/index.ts'

export interface FidelityContactItem {
  label: string
  path: string
}

export interface FidelityContactSheetInput {
  items: FidelityContactItem[]
  outputPath: string
  cellWidth?: number
  cellHeight?: number
}

export async function buildFidelityContactSheet(input: FidelityContactSheetInput): Promise<void> {
  await runBuildFidelityContactSheet(input)
}
