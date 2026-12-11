import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyWorkflowAgainstObjectInfo, type ComfyObjectInfo } from '../src/providers/comfyObjectInfo.ts'
import type { ComfyWorkflowDefinition } from '../src/providers/comfyWorkflow.ts'

function workflow(checkpoint = 'juggernautXL_v9_rpd2.safetensors'): ComfyWorkflowDefinition {
  return {
    meta: { id: 'test-workflow', version: 1, steps: 20, cfg: 7, sampler: 'dpmpp_2m', denoise: 0.35, maxGenerationPixels: 1024 * 1024, dimensionAlignment: 8 },
    prompt: {
      '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: 'x' } },
    },
  } as unknown as ComfyWorkflowDefinition
}

function objectInfo(classes: string[], checkpoints: string[] | undefined): ComfyObjectInfo {
  return Object.fromEntries(classes.map((classType) => [classType, {
    input: { required: checkpoints === undefined ? {} : { ckpt_name: [checkpoints] } },
  }]))
}

test('a fully installed workflow passes preflight', () => {
  assert.doesNotThrow(() => verifyWorkflowAgainstObjectInfo(
    workflow(),
    objectInfo(['CheckpointLoaderSimple', 'CLIPTextEncode'], ['juggernautXL_v9_rpd2.safetensors', 'other.safetensors']),
  ))
})

test('missing node classes and missing checkpoints fail closed', () => {
  assert.throws(
    () => verifyWorkflowAgainstObjectInfo(workflow(), objectInfo(['CheckpointLoaderSimple'], ['juggernautXL_v9_rpd2.safetensors'])),
    /missing workflow node classes: CLIPTextEncode/,
  )
  assert.throws(
    () => verifyWorkflowAgainstObjectInfo(workflow(), objectInfo(['CheckpointLoaderSimple', 'CLIPTextEncode'], ['other.safetensors'])),
    /checkpoint is not installed: juggernautXL_v9_rpd2\.safetensors/,
  )
  assert.throws(
    () => verifyWorkflowAgainstObjectInfo(workflow(''), objectInfo(['CheckpointLoaderSimple', 'CLIPTextEncode'], ['x'])),
    /checkpoint binding is empty/,
  )
})

test('object_info without an enumerated checkpoint list keeps the binding unchecked', () => {
  assert.doesNotThrow(() => verifyWorkflowAgainstObjectInfo(
    workflow('anything.safetensors'),
    objectInfo(['CheckpointLoaderSimple', 'CLIPTextEncode'], undefined),
  ))
})
