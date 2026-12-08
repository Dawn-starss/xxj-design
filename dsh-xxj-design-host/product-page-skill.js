import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { finalizeToolContent } from './errors.js'
import { invokeDisposer, invokeRegistration, resolveDisposer } from './lifecycle.js'

export const PRODUCT_PAGE_SKILL_NAME = 'product-page-designer'
export const PRODUCT_PAGE_SKILL_PROVIDER = 'xxj-design'

const skillDirectory = join(dirname(fileURLToPath(import.meta.url)), 'skills', PRODUCT_PAGE_SKILL_NAME)
const skillPath = join(skillDirectory, 'SKILL.md')
const description = '在 DSH 中根据商品图、用户需求和已确认事实自主完成商品页策划、方向探索、提示词与工作流适配、生产、审查、修订和目录交付。用户要求设计商品主图、详情图、SKU 矩阵、商品文案或完整商品页素材时使用。'

export function createProductPageSkillProvider() {
  const candidate = Object.freeze({
    name: PRODUCT_PAGE_SKILL_NAME,
    description,
    provider: PRODUCT_PAGE_SKILL_PROVIDER,
    source: 'bundled',
    rank: 600,
    locator: skillPath,
    path: skillPath,
    resourceBase: { kind: 'directory', path: skillDirectory },
    invocation: { modelInvocable: true, userInvocable: true },
  })
  return Object.freeze({
    name: PRODUCT_PAGE_SKILL_PROVIDER,
    async list(options = {}) {
      options.signal?.throwIfAborted()
      return [candidate]
    },
    async get(selected, options = {}) {
      if (selected?.name !== PRODUCT_PAGE_SKILL_NAME) return undefined
      options.signal?.throwIfAborted()
      const raw = await readFile(skillPath, { encoding: 'utf8', signal: options.signal })
      options.signal?.throwIfAborted()
      const frontmatter = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(raw)
      const content = frontmatter ? raw.slice(frontmatter[0].length) : raw
      return {
        name: PRODUCT_PAGE_SKILL_NAME,
        description,
        provider: PRODUCT_PAGE_SKILL_PROVIDER,
        source: 'bundled',
        resourceBase: { kind: 'directory', path: skillDirectory },
        invocation: { modelInvocable: true, userInvocable: true },
        content,
      }
    },
  })
}

export function createProductPageSkillLoaderTool(ctx, services = {}) {
  const skills = services.skills || ctx.skills
  const workingDirectory = services.workingDirectory || ctx.workingDirectory
  return Object.freeze({
    name: 'load_product_page_designer',
    description: 'Load the product-page-designer skill before product-page design, product image understanding, SKU planning, creative direction, production, review or delivery work. Use this when the current mode has no generic skill tool.',
    isConcurrencySafe: () => false,
    timeoutMs: 120_000,
    parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          provider: { type: 'string' },
          resourceBase: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', enum: ['directory'] },
              path: { type: 'string' },
            },
            required: ['kind', 'path'],
          },
          content: { type: 'string' },
        },
        required: ['name', 'provider', 'content'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `<skill_content name="${value.name}">`,
          '<skill_resources>',
          ...(value.resourceBase?.kind === 'directory' ? [
            `Base directory for this skill: ${value.resourceBase.path}`,
            'Resolve relative paths mentioned in this skill against the base directory before using them. Load referenced resources only as needed.',
          ] : [
            `Resources for this skill are managed by provider "${value.provider}".`,
            'Load referenced resources only as needed.',
          ]),
          '</skill_resources>',
          '',
          '<skill_instructions>',
          value.content,
          '</skill_instructions>',
          '</skill_content>',
        ].join('\n'),
      }],
    },
    finalizeContent: finalizeToolContent,
    async execute(_args, exec = {}) {
      if (exec.signal?.aborted) {
        const error = new Error('load_product_page_designer was cancelled before execution')
        error.name = 'AbortError'
        throw error
      }
      const lookup = {
        cwd: exec.agent === undefined ? undefined : await workingDirectory.ensure(exec.agent, exec.signal),
        signal: exec.signal,
        scope: exec.agent,
      }
      const skill = await skills.get(PRODUCT_PAGE_SKILL_NAME, lookup)
      if (!skill) throw new Error(`skill "${PRODUCT_PAGE_SKILL_NAME}" is unknown or no longer available`)
      if (!skill.invocation.modelInvocable) throw new Error(`skill "${PRODUCT_PAGE_SKILL_NAME}" is not available for model invocation`)
      return {
        name: skill.name,
        provider: skill.provider,
        ...(skill.resourceBase !== undefined ? { resourceBase: { ...skill.resourceBase } } : {}),
        content: skill.content,
      }
    },
  })
}

export async function registerProductPageSkill(ctx, services = {}) {
  const skills = services.skills || ctx.skills
  const systemPrompt = services.systemPrompt || ctx.systemPrompt
  const registrations = []
  let disposed = false
  let disposal
  const dispose = () => {
    if (disposal) return disposal
    disposal = (async () => {
      if (disposed) return
      const errors = []
      for (let index = registrations.length - 1; index >= 0; index -= 1) {
        try {
          await invokeRegistration(registrations[index])
          registrations.splice(index, 1)
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, 'Product page skill disposal failed')
      disposed = true
    })().catch((error) => {
      disposal = undefined
      throw error
    })
    return disposal
  }
  try {
    registrations.push(resolveDisposer(skills.registerProvider(() => createProductPageSkillProvider())))
    registrations.push(resolveDisposer(systemPrompt.section({
      name: 'xxj-design:product-page-routing',
      order: 9000,
      text: 'For product-page design, e-commerce product imagery, SKU planning, product understanding, creative direction, production, review or delivery tasks, use the xxj-design tools. If a `skill` tool is available, load `product-page-designer` first; otherwise call `load_product_page_designer` before acting.',
    })))
    const tool = createProductPageSkillLoaderTool(ctx, services)
    registrations.push(resolveDisposer(ctx.tools.register(tool)))
    return dispose
  } catch (error) {
    try { await dispose() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Product page skill registration failed and cleanup failed')
    }
    throw error
  }
}
