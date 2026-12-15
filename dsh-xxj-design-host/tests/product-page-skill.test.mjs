import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { createProductPageSkillLoaderTool, createProductPageSkillProvider, registerProductPageSkill } from '../product-page-skill.js'
import { createSkillContext } from './test-skill-context.mjs'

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
    assert.match(loaded.content, /get_agent_source_images/)
    assert.match(loaded.content, /`package:done` 只能在 `package_agent_assets` 成功/)
    assert.match(loaded.content, /delete_agent_task/)
  }
})

test('fallback loader uses the current agent scope and renders full skill content', async () => {
  const ctx = createSkillContext()
  const lookupCalls = []
  ctx.skills.get = async (name, lookup) => {
    lookupCalls.push({ name, lookup })
    return createProductPageSkillProvider().get({ name }, lookup)
  }
  const tool = createProductPageSkillLoaderTool(ctx)
  assert.equal(tool.name, 'load_product_page_designer')
  assert.notEqual(tool.name, 'skill')
  assert.equal(tool.isConcurrencySafe(), false)
  assert.equal(tool.timeoutMs, 120_000)
  const agent = { mode: 'minimal', cwd: 'D:/work' }
  const value = await tool.execute({}, { agent, signal: new AbortController().signal })
  assert.equal(value.name, 'product-page-designer')
  assert.equal(value.provider, 'xxj-design')
  assert.equal(value.resourceBase.kind, 'directory')
  assert.match(value.resourceBase.path, /skills[\\/]product-page-designer$/)
  assert.equal(lookupCalls[0].lookup.scope, agent)
  assert.equal(lookupCalls[0].lookup.cwd, 'D:/work')
  const rendered = tool.output.render({}, value)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /<skill_content name="product-page-designer">/)
  assert.match(rendered[0].text, /Base directory for this skill:/)
  assert.match(rendered[0].text, /get_agent_source_images/)
})

test('fallback loader fails closed when missing or cancelled', async () => {
  const missing = createProductPageSkillLoaderTool(createSkillContext({ missing: true }))
  await assert.rejects(() => missing.execute({}, { signal: new AbortController().signal }), /unknown or no longer available/)
  const controller = new AbortController()
  controller.abort()
  const tool = createProductPageSkillLoaderTool(createSkillContext())
  await assert.rejects(() => tool.execute({}, { signal: controller.signal }), (error) => error.name === 'AbortError')
})

test('provider, prompt and fallback tool dispose in reverse order and are idempotent', async () => {
  const events = []
  const registered = []
  const ctx = {
    skills: {
      registerProvider: () => () => events.push('provider'),
    },
    systemPrompt: {
      section: () => () => events.push('prompt'),
    },
    tools: {
      register: (definition) => {
        registered.push(definition)
        return () => events.push('tool')
      },
    },
  }
  const dispose = await registerProductPageSkill(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'load_product_page_designer')
  assert.equal(registered[0].name === 'skill', false)
  assert.deepEqual(events, [])
  await dispose()
  assert.deepEqual(events, ['tool', 'prompt', 'provider'])
  await dispose()
  assert.deepEqual(events, ['tool', 'prompt', 'provider'])
})

test('failed skill tool registration cleans up the provider and prompt', async () => {
  const events = []
  const ctx = {
    skills: { registerProvider: () => () => events.push('provider') },
    systemPrompt: { section: () => () => events.push('prompt') },
    tools: { register: () => { throw new Error('injected skill registration failure') } },
  }
  await assert.rejects(() => registerProductPageSkill(ctx), /injected skill registration failure/)
  assert.deepEqual(events, ['prompt', 'provider'])
})

test('packaged skill reference remains available beside the canonical body', async () => {
  const content = await readFile(new URL('../skills/product-page-designer/references/current-capabilities.md', import.meta.url), 'utf8')
  assert.match(content, /AI 商品理解/)
  assert.match(content, /受控自适应工作流/)
})
