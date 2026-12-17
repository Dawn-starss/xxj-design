import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Minimal `/object_info` payload for tests: every node class used by the bundled
 * fidelity and scene workflows exists, while model choices stay unconstrained.
 * It exercises the D3 preflight path without embedding a real ComfyUI install.
 */
export function permissiveObjectInfo() {
  const paths = [
    '../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json',
    '../../dsh-xxj-design/workflows/comfyui/product-scene-variants-v2.json',
    '../../dsh-xxj-design/workflows/comfyui/qwen-image-2.1-direct-v1.json',
  ]
  const classes = new Set()
  for (const path of paths) {
    const workflow = JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
    for (const node of Object.values(workflow.prompt ?? {})) classes.add(node.class_type)
  }
  return Object.fromEntries([...classes].map((classType) => [classType, { input: { required: {} } }]))
}
