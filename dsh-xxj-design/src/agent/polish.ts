import { z } from 'zod'

/**
 * D4 visual polish evidence.
 *
 * The session vision model reviews each generated asset, names at most the three
 * most damaging issues, and the host regenerates only those assets. The record is
 * additive evidence: deterministic pixel/review gates still decide the final verdict.
 */

const nonEmpty = z.string().trim().min(1)

export const agentPolishFindingSchema = z.object({
  round: z.number().int().min(1).max(2),
  assetId: nonEmpty,
  issue: nonEmpty,
  instruction: nonEmpty,
}).strict()

export const agentPolishRecordSchema = z.object({
  polishRounds: z.number().int().min(0).max(2),
  polishFindings: z.array(agentPolishFindingSchema).max(24),
  polishAccepted: z.boolean(),
}).strict().superRefine((value, context) => {
  if (value.polishRounds === 0 && value.polishFindings.length > 0) {
    context.addIssue({ code: 'custom', message: 'Zero polish rounds cannot contain findings' })
  }
  if (value.polishFindings.some((finding) => finding.round > value.polishRounds)) {
    context.addIssue({ code: 'custom', message: 'Polish finding round exceeds polishRounds' })
  }
  if (!value.polishAccepted && value.polishFindings.length === 0) {
    context.addIssue({ code: 'custom', message: 'Unaccepted polish requires at least one finding' })
  }
})

export type AgentPolishFinding = z.infer<typeof agentPolishFindingSchema>
export type AgentPolishRecord = z.infer<typeof agentPolishRecordSchema>

export function emptyAgentPolishRecord(): AgentPolishRecord {
  return { polishRounds: 0, polishFindings: [], polishAccepted: true }
}

/** A failed polish is a human-review signal, never a silent pass. */
export function requiresHumanAfterPolish(record: AgentPolishRecord | undefined): boolean {
  return record !== undefined && !record.polishAccepted
}
