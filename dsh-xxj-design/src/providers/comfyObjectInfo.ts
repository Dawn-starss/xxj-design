import type { ComfyWorkflowDefinition } from './comfyWorkflow.ts'

/**
 * D3 pre-submit validation.
 *
 * ComfyUI exposes installed node classes and model files through `/object_info`.
 * Checking the bound workflow before queueing turns "job failed 30 seconds later"
 * into an explicit, actionable error, and prevents silently swapping a checkpoint.
 */

export interface ComfyObjectInfoNode {
  readonly input?: {
    readonly required?: Readonly<Record<string, unknown>>
  }
}

export type ComfyObjectInfo = Readonly<Record<string, ComfyObjectInfoNode>>

function requiredChoices(node: ComfyObjectInfoNode | undefined, input: string, position: number): string[] | undefined {
  const value = node?.input?.required?.[input]
  if (!Array.isArray(value)) return undefined
  const choices = value[position]
  return Array.isArray(choices) ? choices.filter((item): item is string => typeof item === 'string') : undefined
}

/** Throws when a workflow node class or its checkpoint is not installed. */
export function verifyWorkflowAgainstObjectInfo(workflow: ComfyWorkflowDefinition, objectInfo: ComfyObjectInfo): void {
  const missingClasses = [...new Set(Object.values(workflow.prompt)
    .map((node) => node.class_type)
    .filter((classType) => objectInfo[classType] === undefined))]
  if (missingClasses.length > 0) {
    throw new Error('ComfyUI is missing workflow node classes: ' + missingClasses.join(', '))
  }
  for (const node of Object.values(workflow.prompt)) {
    if (node.class_type !== 'CheckpointLoaderSimple') continue
    const checkpoint = node.inputs.ckpt_name
    if (typeof checkpoint !== 'string' || checkpoint.length === 0) {
      throw new Error('ComfyUI workflow checkpoint binding is empty')
    }
    const installed = requiredChoices(objectInfo[node.class_type], 'ckpt_name', 0)
    if (installed && !installed.includes(checkpoint)) {
      throw new Error('ComfyUI checkpoint is not installed: ' + checkpoint)
    }
  }
}
