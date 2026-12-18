import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
    const bundledSkill = await createProductPageSkillProvider().get({ name: PRODUCT_PAGE_SKILL_NAME })
    registrations.push(resolveDisposer(skills.registerProvider(() => createProductPageSkillProvider())))
    registrations.push(resolveDisposer(systemPrompt.section({
      name: 'xxj-design:product-page-routing',
      order: 9000,
      text: 'For product-page tasks, use native skill product-page-designer when available. The following bundled instructions also support modes without a skill tool.\n\n'
        + bundledSkill.content,
    })))
    return dispose
  } catch (error) {
    try { await dispose() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Product page skill registration failed and cleanup failed')
    }
    throw error
  }
}
