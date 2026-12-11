import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compilePromptForProfile,
  getModelProfile,
  listModelProfiles,
  resolveModelProfileForCheckpoint,
} from '../src/providers/modelProfiles.ts'
import type { StructuredPrompt } from '../src/core/types.ts'

function prompt(overrides: Partial<StructuredPrompt> = {}): StructuredPrompt {
  return {
    positivePrompt: 'clean studio backdrop, soft window light',
    negativePrompt: 'blurry, extra product',
    subjectLocks: [],
    sceneBrief: 'studio',
    lightingBrief: 'soft',
    compositionBrief: 'centered',
    colorBrief: 'neutral',
    controlHints: [],
    textExclusion: [],
    uncertaintyFlags: [],
    workflowRoute: 'comfyui-img2img',
    confidence: 0.9,
    reasoningSummary: 'test',
    ...overrides,
  }
}

test('checkpoint names resolve to the SDXL first family contract', () => {
  assert.equal(resolveModelProfileForCheckpoint('juggernautXL_v9_rpd2.safetensors').family, 'sdxl')
  assert.equal(resolveModelProfileForCheckpoint('sd_xl_base_1.0.safetensors').family, 'sdxl')
  assert.equal(resolveModelProfileForCheckpoint('realisticVisionV60B1_v51VAE.safetensors').family, 'sd15')
  assert.equal(resolveModelProfileForCheckpoint(undefined).family, 'generic')
  assert.equal(resolveModelProfileForCheckpoint('unknown-model.safetensors').family, 'generic')
  assert.equal(getModelProfile('sdxl')?.defaultCfg, 7)
  assert.deepEqual(listModelProfiles().map((profile) => profile.family), ['sdxl', 'sd15', 'generic'])
})

test('compilation appends required negative tags exactly once and keeps authored text', () => {
  const sdxl = getModelProfile('sdxl')!
  const compiled = compilePromptForProfile(prompt(), sdxl)
  assert.equal(compiled.positive, prompt().positivePrompt)
  assert.match(compiled.negative, /blurry/)
  assert.match(compiled.negative, /watermark/)
  assert.equal(compiled.negative.split('watermark').length - 1, 1, 'required tags must not duplicate')
  assert.match(compiled.negative, /logo/)
  const again = compilePromptForProfile(prompt({ negativePrompt: compiled.negative }), sdxl)
  assert.equal(again.negative, compiled.negative)
})

test('the generic profile does not invent negative tags', () => {
  const generic = getModelProfile('generic')!
  const compiled = compilePromptForProfile(prompt({ negativePrompt: 'only-this' }), generic)
  assert.equal(compiled.negative, 'only-this')
  assert.equal(compiled.family, 'generic')
})
