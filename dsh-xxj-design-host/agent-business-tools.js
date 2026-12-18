import {
  defaultUserRequirements, getNextAgentTaskAction, productUnderstandingCandidateSchema,
  productUnderstandingCandidateSchemaDescription, transitionAgentTask, tools,
} from 'dsh-xxj-design'
import { HostToolError, finalizeToolContent, renderToolOutput } from './errors.js'
import { readVerifiedImage } from './vision-understanding.js'
import { isAbsolute, relative, resolve, sep } from 'node:path'

const taskId = { type: 'string' }
const object = (properties, required = ['taskId']) => ({ type: 'object', additionalProperties: false, properties, required })

function publicParameters(operation, extra = {}) {
  const { expectedRevision: _revision, confirmationRevision: _confirmation, ...properties } = operation.parameters.properties
  return object({ ...properties, ...extra }, operation.parameters.required.filter((key) => !['expectedRevision', 'confirmationRevision'].includes(key)))
}

export function summarizeAgentTask(state) {
  return {
    taskId: state.taskId, revision: state.revision, phase: state.phase,
    nextAction: getNextAgentTaskAction(state, true), sourceImages: state.sourceImages,
    sourceImageIds: state.sourceImages.map((image) => image.id), groups: state.groups,
    requirements: state.requirements, userInput: state.userInput,
    productAnalyses: state.productAnalyses, categoryProfile: state.categoryProfile,
    understanding: state.understanding, skuPlans: state.skuPlans,
    selectedDirections: state.selectedDirections, delivery: state.delivery,
    assets: state.assets, review: state.review, publishReadiness: state.publishReadiness,
    packagePath: state.packagePath, packageManifest: state.packageManifest, failure: state.failure,
    suggestedQuestions: [...(state.pendingNativeQuestions ?? []), ...(state.understanding?.questions ?? [])],
    predecessorTaskId: state.predecessorTaskId,
  }
}

/** Model-facing business operations. Internal revisions never come from the model. */
export function createAgentBusinessTools({ operations, store, storageKey, ctx, stateDirectory, loadTask }) {
  const internal = new Map(operations.map((operation) => [operation.name, operation]))
  const running = new Set()
  const operation = (name) => {
    const value = internal.get(name)
    if (!value) throw new HostToolError('SERVICE_UNAVAILABLE', 'Internal operation unavailable: ' + name)
    return value
  }
  const execute = async (name, args, exec) => {
    exec.signal?.throwIfAborted()
    const state = args.taskId ? await loadTask(args.taskId) : undefined
    return operation(name).execute({ ...args, ...(state ? { expectedRevision: state.revision } : {}) }, exec)
  }
  const resume = async (id) => {
    let state = await loadTask(id)
    if (state.phase === 'awaiting-user') {
      state = transitionAgentTask(state, { type: 'native-questions-resumed' }, undefined, { storageKey })
      await store.save(state)
    }
    return state
  }
  const invalidate = async (state, scope, reason) => {
    const next = transitionAgentTask(state, { type: 'task-inputs-updated', invalidate: scope, reason }, undefined, { storageKey })
    await store.save(next)
    return next
  }
  const authorizeImageProcessing = async (state, exec) => {
    if (state.requirements?.authorization.privacyAcknowledged) return state
    if (typeof ctx.userQuestions?.ask !== 'function') throw new HostToolError('AUTHORIZATION_REQUIRED', 'Current-session image processing requires native user authorization')
    const answer = await ctx.userQuestions.ask({
      questions: [{ id: 'image-processing', header: '图片处理', question: '允许当前 DSH 会话处理任务 ' + state.taskId + ' 的商品图吗？这不授权云端生图或付费。', options: [{ label: '允许当前会话处理' }, { label: '暂不处理' }], multiSelect: false }],
      ...(exec.agent !== undefined ? { agent: exec.agent } : {}), signal: exec.signal,
    })
    exec.signal?.throwIfAborted()
    const response = answer?.answers?.find((item) => item.id === 'image-processing')
    if (!response || response.custom?.trim() || response.selected?.length !== 1 || response.selected[0] !== '允许当前会话处理') throw new HostToolError('AUTHORIZATION_REQUIRED', 'Image processing was not authorized')
    state = await loadTask(state.taskId)
    const requirements = { ...(state.requirements ?? defaultUserRequirements()), authorization: { ...(state.requirements ?? defaultUserRequirements()).authorization, privacyAcknowledged: true } }
    const next = transitionAgentTask(state, { type: 'task-inputs-updated', requirements, invalidate: 'analysis', reason: 'Native image-processing authorization granted' }, undefined, { storageKey })
    await store.save(next)
    return next
  }
  const images = async (state, exec) => {
    const verified = []
    for (const source of state.sourceImages) verified.push(await readVerifiedImage({ ...source, mimeType: 'image/png' }, exec.signal))
    const sourceRoot = resolve(stateDirectory, 'session-source')
    const imported = state.sourceImages.every((source) => {
      const path = relative(sourceRoot, source.path)
      return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
    })
    if (imported) {
      const sourceOperation = operation('get_agent_source_images')
      const ownerTask = state.predecessorTaskId ? await loadTask(state.predecessorTaskId) : state
      return sourceOperation.execute({ taskId: ownerTask.taskId, expectedRevision: ownerTask.revision }, exec).then((value) => ({ images: value.images }))
    }
    if (typeof ctx.attachments?.saveImage !== 'function') return { imageDisplayWarning: 'The host has no local image attachment service', images: [] }
    const output = []
    for (const image of verified) output.push({ id: image.id, attachment: await ctx.attachments.saveImage({ data: image.data, mediaType: image.mediaType, name: image.id }) })
    return { images: output }
  }
  const make = (name, description, parameters, run, { readOnly = false, imageOutput = false, timeoutMs = 180_000 } = {}) => ({
    name, description, parameters, timeoutMs, isConcurrencySafe: () => readOnly,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: imageOutput ? (_args, value) => [
        ...renderToolOutput({ ...value, images: undefined }),
        ...(value.images ?? []).map((image) => ({ type: 'image', attachment: image.attachment })),
      ] : (_args, value) => renderToolOutput(value),
    },
    finalizeContent: finalizeToolContent,
    async execute(args, exec = {}) {
      exec.signal?.throwIfAborted()
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new HostToolError('INVALID_INPUT', 'Expected an argument object')
      for (const key of Object.keys(args)) if (!Object.hasOwn(parameters.properties, key)) throw new HostToolError('INVALID_INPUT', 'Unknown argument: ' + key)
      for (const key of parameters.required) if (args[key] === undefined) throw new HostToolError('INVALID_INPUT', 'Missing argument: ' + key)
      if (args.taskId !== undefined && !/^agent_task_[a-f0-9]{24}$/.test(args.taskId)) throw new HostToolError('INVALID_INPUT', 'Invalid taskId')
      if (!readOnly && args.taskId && running.has(args.taskId)) throw new HostToolError('CONFLICT', 'A task operation is already running')
      if (!readOnly && args.taskId) running.add(args.taskId)
      try { return await run(args, exec) } finally { if (!readOnly && args.taskId) running.delete(args.taskId) }
    },
  })
  const inputFields = {
    requirements: { ...operation('update_agent_requirements').parameters.properties.requirements, required: [] },
    userInput: object({
      notes: { type: 'array', items: { type: 'string' }, description: 'Relevant original user wording, preserved including punctuation and newlines. Replaces notes when supplied.' },
      facts: { type: 'array', items: object({ productId: { type: 'string' }, key: { type: 'string' }, value: { type: 'string' } }, ['productId', 'key', 'value']), description: 'Explicit user facts, scoped to each product. Replaces saved facts when supplied.' },
    }, []),
    groups: operation('group_agent_images').parameters.properties.groups,
  }
  inputFields.requirements = structuredClone(inputFields.requirements)
  delete inputFields.requirements.properties.authorization

  return [
    make('intake_agent_images', '导入商品图并直接返回已验证图片、sourceImageIds 和 taskId。', operation('intake_agent_images').parameters, async (args, exec) => {
      const value = await execute('intake_agent_images', args, exec)
      const state = await loadTask(value.taskId)
      return { ...value, ...(await images(state, exec)) }
    }, { imageOutput: true }),
    make('get_agent_task', '读取任务、已保存需求、建议问题与真实结果。includeImages 可重新查看已验证商品图。', object({ taskId, includeImages: { type: 'boolean' } }), async (args, exec) => {
      const state = await loadTask(args.taskId)
      return { ...summarizeAgentTask(state), ...(args.includeImages ? await images(state, exec) : {}) }
    }, { readOnly: true, imageOutput: true }),
    make('update_agent_task', '保存或修正普通需求、用户补充原文、按商品归属的事实与分组。返回保存结果和失效内容。授权由宿主管理。已完成任务自动创建后续任务。', object({ taskId, ...inputFields }), async (args, exec) => {
      await resume(args.taskId)
      const updated = await tools.updateAgentTaskInputs(store, args, storageKey)
      exec.signal?.throwIfAborted()
      return { ...summarizeAgentTask(updated.state), invalidated: updated.invalidated }
    }),
    make('analyze_agent_products', '逐图理解商品并提交 candidate，一次调用完成分析。questions 仅供原生问答参考。用户事实直接来自当前会话，无需问答凭据。', publicParameters(operation('analyze_agent_products')), async (args, exec) => {
      let state = await resume(args.taskId)
      if (args.candidate) productUnderstandingCandidateSchema.parse(args.candidate)
      if (!['intake', 'analysis'].includes(state.phase)) {
        if (!args.candidate || JSON.stringify(args.candidate) === JSON.stringify(Object.fromEntries(Object.keys(args.candidate).map((key) => [key, state.understanding?.[key]])))) return summarizeAgentTask(state)
        state = await invalidate(state, 'analysis', 'Product understanding corrected')
      }
      state = await authorizeImageProcessing(state, exec)
      if (state.phase === 'intake' && args.candidate?.grouping) {
        await tools.updateAgentTaskInputs(store, { taskId: state.taskId, groups: args.candidate.grouping }, storageKey)
        state = await loadTask(state.taskId)
      } else if (state.phase === 'intake') {
        await execute('group_agent_images', { taskId: state.taskId }, exec)
        state = await loadTask(state.taskId)
      }
      return execute('analyze_agent_products', args, exec)
    }),
    make('plan_agent_skus', '查看 SKU 候选，或用 decisions 一次保存真实 SKU 决定。按逐图证据区分同款视角与不同款式。无需手填确认序号。', object({ taskId, productId: { type: 'string' }, decisions: operation('confirm_agent_skus').parameters.properties.decisions, preview: { type: 'boolean' } }, ['taskId', 'productId']), async (args, exec) => {
      let state = await resume(args.taskId)
      const current = state.skuPlans[args.productId]
      if (current?.status === 'confirmed' && !args.decisions) return { ...summarizeAgentTask(state), plan: current }
      if (args.decisions && current?.status === 'confirmed') {
        const replay = operation('confirm_agent_skus')
        try { return await replay.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: args.productId, confirmationRevision: current.confirmationRevision, decisions: args.decisions }, exec) } catch (error) {
          if (!String(error.message).includes('replay')) throw error
        }
        state = await invalidate(state, 'skus', 'SKU decisions updated')
      }
      if (!state.skuPlans[args.productId]) {
        const proposed = await execute('propose_agent_skus', { taskId: state.taskId, productId: args.productId }, exec)
        if (!args.decisions || args.preview) return proposed
      }
      if (!args.decisions || args.preview) return { ...summarizeAgentTask(state), plan: state.skuPlans[args.productId] }
      state = await loadTask(state.taskId)
      return execute('confirm_agent_skus', { taskId: state.taskId, productId: args.productId, decisions: args.decisions, confirmationRevision: (state.skuPlans[args.productId]?.confirmationRevision ?? 0) + 1 }, exec)
    }),
    make('sample_agent_directions', '生成三张 Qwen 整图参考方向样张并评分选优。每商品最多三轮，失败不降低门槛。默认使用已理解的主视图。', publicParameters(operation('sample_agent_directions')), async (args, exec) => {
      const state = await resume(args.taskId)
      if (state.selectedDirections[args.productId]?.status === 'selected') return { ...summarizeAgentTask(state), selectedDirection: state.selectedDirections[args.productId], reviews: state.directionReviews[args.productId] }
      return execute('sample_agent_directions', { ...args, sourceImageId: args.sourceImageId ?? state.groups.find((group) => group.productId === args.productId)?.primaryImageId }, exec)
    }, { timeoutMs: 1_800_000 }),
    make('plan_agent_delivery', '规划或更新商品页交付。可选 preview 比较候选。发布字段缺失保留为未决项，最终打包仍须通过就绪检查。', publicParameters(operation('plan_agent_delivery')), async (args, exec) => {
      await resume(args.taskId)
      return execute('plan_agent_delivery', { ...args, acceptUnresolvedChecks: args.acceptUnresolvedChecks ?? true }, exec)
    }, { timeoutMs: 600_000 }),
    make('generate_agent_assets', '自动启动生产、生成素材、组合详情页并审查。已生成素材可继续审查，已成功结果直接返回。regenerate 明确要求新生产尝试。', object({ taskId, regenerate: { type: 'boolean' } }), async (args, exec) => {
      let state = await resume(args.taskId)
      if (['completed', 'packaging'].includes(state.phase) && !args.regenerate) return summarizeAgentTask(state)
      if (state.phase === 'completed') throw new HostToolError('INVALID_INPUT', 'Use update_agent_task to create a successor of a completed task')
      if (args.regenerate && state.productionRun && !(state.phase === 'failed' && state.failure?.code === 'review-failed')) {
        state = await invalidate(state, 'assets', 'Regeneration requested')
      }
      if (state.phase === 'direction-selection' || (state.phase === 'failed' && state.failure?.code === 'review-failed' && args.regenerate)) await execute('start_agent_production', { taskId: state.taskId }, exec)
      state = await loadTask(state.taskId)
      if (state.phase === 'production') await execute('complete_agent_production', { taskId: state.taskId }, exec)
      state = await loadTask(state.taskId)
      if (state.phase === 'review') return execute('review_agent_assets', { taskId: state.taskId }, exec)
      return summarizeAgentTask(state)
    }, { timeoutMs: 3_600_000 }),
    make('package_agent_assets', '自动评估交付就绪条件并导出完整素材包。未过审查、发布检查或文件校验时报告真实阻断。重复成功调用返回现有包。', object({ taskId }), async (args, exec) => {
      const state = await resume(args.taskId)
      if (state.phase === 'packaging') await execute('evaluate_agent_publish_readiness', args, exec)
      return execute('package_agent_assets', args, exec)
    }, { timeoutMs: 600_000 }),
    make('delete_agent_task', '仅在用户明确要求删除指定任务时调用。工具通过原生提问确认实际任务，保留外部原图及无法验证归属的文件。', object({ taskId }), (args, exec) => execute('delete_agent_task', args, exec)),
  ]
}
