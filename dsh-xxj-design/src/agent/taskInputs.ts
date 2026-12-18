import { z } from 'zod'

const text = z.string().min(1).refine((value) => value.trim().length > 0, 'Text must not be blank')

/** Ordinary conversation data. It grants no execution or upload permissions. */
export const agentUserInputSchema = z.object({
  notes: z.array(text),
  facts: z.array(z.object({
    productId: z.string().trim().min(1),
    key: z.string().trim().min(1),
    value: text,
  }).strict()),
}).strict().superRefine((input, context) => {
  const keys = input.facts.map((fact) => JSON.stringify([fact.productId, fact.key]))
  if (new Set(keys).size !== keys.length) context.addIssue({ code: 'custom', path: ['facts'], message: 'User fact keys must be unique within each product' })
})

export type AgentUserInput = z.infer<typeof agentUserInputSchema>

export function agentUserFactReference(fact: AgentUserInput['facts'][number]): string {
  return 'user:' + encodeURIComponent(fact.productId) + ':' + encodeURIComponent(fact.key)
}
