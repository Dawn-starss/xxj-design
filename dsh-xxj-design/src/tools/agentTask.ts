import { z } from 'zod'
import { canonicalJson } from '../agent/stateSigning.ts'
import { agentUserInputSchema } from '../agent/taskInputs.ts'
import { defaultUserRequirements, userRequirementsSchema } from '../agent/understanding.ts'
import { normalizeProductGroups, semanticProductGroupInputSchema } from '../agent/intake.ts'
import { createAgentTaskStateFromVerifiedSourceImages, transitionAgentTask, verifySourceImages, type AgentTaskState } from '../agent/interaction.ts'
import { FileAgentTaskStateStore } from '../agent/taskStateStore.ts'

export const updateAgentTaskInputSchema = z.object({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  requirements: userRequirementsSchema.omit({ authorization: true }).partial().optional(),
  userInput: agentUserInputSchema.partial().optional(),
  groups: z.array(semanticProductGroupInputSchema).min(1).optional(),
}).strict().refine((value) => value.requirements !== undefined || value.userInput !== undefined || value.groups !== undefined, 'Supply requirements, userInput or groups')

/** Revision management and invalidation stay inside the backend. */
export async function updateAgentTaskInputs(
  store: FileAgentTaskStateStore,
  input: z.infer<typeof updateAgentTaskInputSchema>,
  storageKey: Uint8Array | string,
): Promise<{ state: AgentTaskState; invalidated: readonly string[]; predecessorTaskId?: string }> {
  const parsed = updateAgentTaskInputSchema.parse(input)
  let state = await store.load(parsed.taskId)
  const requirements = parsed.requirements ? userRequirementsSchema.parse({ ...(state.requirements ?? defaultUserRequirements()), ...parsed.requirements }) : state.requirements
  const userInput = parsed.userInput ? agentUserInputSchema.parse({ notes: [], facts: [], ...state.userInput, ...parsed.userInput }) : state.userInput
  const groups = parsed.groups ? normalizeProductGroups(parsed.groups, state.sourceImages) : state.groups
  if (canonicalJson({ requirements, userInput, groups }) === canonicalJson({ requirements: state.requirements, userInput: state.userInput, groups: state.groups })) return { state, invalidated: [] }
  let predecessorTaskId: string | undefined
  if (state.phase === 'completed') {
    predecessorTaskId = state.taskId
    state = createAgentTaskStateFromVerifiedSourceImages({ sourceImages: await verifySourceImages(state.sourceImages), storageKey })
  }
  const next = transitionAgentTask(state, {
    type: 'task-inputs-updated', invalidate: 'analysis', reason: 'Conversation inputs updated',
    ...(requirements ? { requirements } : {}), ...(userInput ? { userInput } : {}), groups,
    ...(predecessorTaskId ? { predecessorTaskId } : {}),
  }, undefined, { storageKey })
  if (predecessorTaskId) await store.save(state)
  await store.save(next)
  return { state: next, invalidated: ['understanding', 'skuPlans', 'directions', 'delivery', 'assets', 'review', 'publishReadiness'], ...(predecessorTaskId ? { predecessorTaskId } : {}) }
}
