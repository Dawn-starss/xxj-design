import { createProductPageSkillProvider, PRODUCT_PAGE_SKILL_NAME, PRODUCT_PAGE_SKILL_PROVIDER } from '../product-page-skill.js'

export function createSkillContext({ missing = false } = {}) {
  const events = []
  const candidates = []
  const provider = missing ? undefined : createProductPageSkillProvider()
  const ctx = {
    events,
    candidates,
    skills: {
      registerProvider(factory) {
        const control = { signal: new AbortController().signal, invalidate: () => events.push('invalidate') }
        const registered = factory(control)
        candidates.push(registered)
        return () => events.push('provider-disposed')
      },
      async get(name, lookup) {
        if (!provider) return undefined
        lookup.signal?.throwIfAborted()
        return provider.get({ name }, lookup)
      },
    },
    workingDirectory: {
      async ensure(agent, signal) {
        signal?.throwIfAborted()
        return agent?.cwd
      },
    },
    systemPrompt: {
      section(section) {
        events.push('prompt:' + section.name)
        return () => events.push('prompt-disposed')
      },
    },
    tools: {
      register(definition) {
        events.push('tool:' + definition.name)
        return () => events.push('tool-disposed')
      },
    },
  }
  return ctx
}

export function assertSkillContext(ctx) {
  const listed = ctx.candidates[0]
  return Promise.all(['standard', 'ptc', 'cordis', 'minimal'].map(async (mode) => {
    const scope = { mode }
    const summaries = await listed.list({ cwd: 'D:/work', signal: new AbortController().signal })
    assertCandidate(summaries[0])
    const loaded = await listed.get(summaries[0], { cwd: 'D:/work', signal: new AbortController().signal })
    return { mode, scope, name: loaded.name, provider: loaded.provider }
  }))
}

function assertCandidate(candidate) {
  if (candidate.name !== PRODUCT_PAGE_SKILL_NAME || candidate.provider !== PRODUCT_PAGE_SKILL_PROVIDER) {
    throw new Error('unexpected skill candidate')
  }
  if (!candidate.invocation.modelInvocable || !candidate.invocation.userInvocable) throw new Error('skill invocation is not enabled')
}
