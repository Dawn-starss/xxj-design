import { composeDetailPage as runComposeDetailPage } from '../image-runtime/index.ts'
import type {
  ComposeDetailPageInput,
  ComposeDetailPageResult,
  DetailPageSection,
} from '../image-runtime/operations/detailPageComposer.ts'

export type { ComposeDetailPageInput, ComposeDetailPageResult, DetailPageSection }

/** Runs the long-page composition in the isolated image runtime subprocess. */
export async function composeDetailPage(input: ComposeDetailPageInput): Promise<ComposeDetailPageResult> {
  return await runComposeDetailPage<ComposeDetailPageResult>(input)
}
