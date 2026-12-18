import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { createProductPageSkillProvider, registerProductPageSkill } from '../product-page-skill.js'

const expectedNames = ['standard', 'ptc', 'cordis', 'minimal']

test('global skill provider returns the canonical skill in every mode', async () => {
  const provider = createProductPageSkillProvider()
  assert.equal(provider.name, 'xxj-design')
  for (const mode of expectedNames) {
    const scope = { mode }
    const candidates = await provider.list({ cwd: 'D:/work', signal: new AbortController().signal })
    assert.equal(candidates.length, 1)
    const loaded = await provider.get(candidates[0], { cwd: 'D:/work', signal: new AbortController().signal, scope })
    assert.equal(loaded.name, 'product-page-designer')
    assert.equal(loaded.provider, 'xxj-design')
    assert.equal(loaded.invocation.modelInvocable, true)
    assert.equal(loaded.invocation.userInvocable, true)
    assert.doesNotMatch(loaded.content, /^---\n/)
    assert.match(loaded.content, /# 商品页设计师工作流/)
    assert.match(loaded.content, /`intake_agent_images`/)
    assert.match(loaded.content, /`package:done` 只能在 `package_agent_assets` 成功/)
    assert.match(loaded.content, /delete_agent_task/)
  }
})

test('provider and prompt registrations dispose in reverse order and are idempotent', async () => {
  const events = []
  const ctx = {
    skills: {
      registerProvider: () => () => events.push('provider'),
    },
    systemPrompt: {
      section: () => () => events.push('prompt'),
    },
  }
  const dispose = await registerProductPageSkill(ctx)
  await dispose()
  assert.deepEqual(events, ['prompt', 'provider'])
  await dispose()
  assert.deepEqual(events, ['prompt', 'provider'])
})

test('failed skill prompt registration cleans up the provider', async () => {
  const events = []
  const ctx = {
    skills: { registerProvider: () => () => events.push('provider') },
    systemPrompt: { section: () => { throw new Error('injected skill prompt failure') } },
  }
  await assert.rejects(() => registerProductPageSkill(ctx), /injected skill prompt failure/)
  assert.deepEqual(events, ['provider'])
})

test('packaged skill reference remains available beside the canonical body', async () => {
  const content = await readFile(new URL('../skills/product-page-designer/references/current-capabilities.md', import.meta.url), 'utf8')
  assert.match(content, /商品理解/)
  assert.match(content, /Qwen-Image-2\.1 整图参考直出/)
  assert.match(content, /十个模型可见业务工具/)
  assert.match(content, /原生提问与原生技能入口/)
})

test('skill teaches bounded direction resampling from nextAction instead of declaring blocked unrecoverable', async () => {
  const skill = await readFile(new URL('../skills/product-page-designer/SKILL.md', import.meta.url), 'utf8')
  const reference = await readFile(new URL('../skills/product-page-designer/references/current-capabilities.md', import.meta.url), 'utf8')
  assert.match(skill, /resample-direction-samples/)
  assert.match(skill, /resolve-blocked-directions/)
  assert.match(skill, /direction-samples-exhausted/)
  assert.match(skill, /failure\.code=direction-blocked/)
  assert.match(skill, /最多 3 轮/)
  assert.match(skill, /失败维度/)
  assert.match(skill, /商品保真 ≥ 80/)
  assert.match(skill, /公开工具参数只允许/)
  assert.match(skill, /Host 会自动调用方向规划适配器/)
  assert.match(skill, /上一轮已验证的 `scores`、`issues` 与失败维度/)
  assert.doesNotMatch(skill, /directionPlan/)
  assert.doesNotMatch(skill, /无法重采|只能新建任务|不能重采/)
  assert.match(reference, /有限重采/)
  assert.match(reference, /Host 方向规划适配器/)
  assert.match(reference, /direction-blocked/)
  assert.doesNotMatch(reference, /无法重采|只能新建任务|不能重采/)
})
