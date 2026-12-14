import { getNextAgentTaskAction } from 'dsh-xxj-design'
import { HostToolError } from './errors.js'
import { loadNativeImageReference } from './native-attachment-intake.js'

function taskId(value) {
  if (typeof value !== 'string' || !/^agent_task_[a-f0-9]{24}$/.test(value)) {
    throw new HostToolError('INVALID_INPUT', 'A valid taskId is required')
  }
  return value
}

/**
 * Expose verified task images to the outer DSH model using durable native
 * attachment references. This never calls saveImage/readImage and never
 * exposes local source paths to model-facing content.
 */
export function createNativeSessionSourceImageTools({ store, stateDirectory, attachments }) {
  const getAgentSourceImages = {
    name: 'get_agent_source_images',
    description: 'Load verified product images for the current task into the DSH conversation as native image blocks',
    sideEffects: 'local-read',
    output: {
      schema: {
        type: 'object', additionalProperties: true,
        properties: {
          taskId: { type: 'string' }, revision: { type: 'integer' },
          phase: { type: 'string' }, nextAction: { type: 'string' },
          images: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' }, attachment: { type: 'object', additionalProperties: true } }, required: ['id', 'attachment'] } },
        },
        required: ['taskId', 'revision', 'phase', 'nextAction'],
      },
      render: (_args, value) => [
        { type: 'text', text: JSON.stringify({ taskId: value.taskId, revision: value.revision, phase: value.phase, nextAction: value.nextAction, imageCount: value.images.length, sourceImageIds: value.images.map((image) => image.id) }) },
        ...value.images.map((image) => ({ type: 'image', attachment: image.attachment })),
      ],
    },
    execute: async ({ taskId: rawTaskId, expectedRevision }, exec = {}) => {
      const id = taskId(rawTaskId)
      if (typeof attachments?.imageHostPath !== 'function') throw new HostToolError('SERVICE_UNAVAILABLE', 'DSH imageHostPath is unavailable')
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new HostToolError('INVALID_INPUT', 'expectedRevision must be a non-negative integer')
      const state = await store.load(id)
      if (state.revision !== expectedRevision) throw new HostToolError('REVISION_CONFLICT', 'Agent task revision conflict: expected ' + expectedRevision + ', found ' + state.revision)
      const sessionId = exec.agent?.sessionId ?? exec.agent?.session?.id ?? exec.agent?.session?.sessionId
      if (typeof sessionId !== 'string' || !sessionId) throw new HostToolError('INVALID_INPUT', 'Native source images require the current DSH session identity')
      const images = []
      for (const source of state.sourceImages) {
        const ref = await loadNativeImageReference({ stateDirectory, taskId: id, sourceHash: source.hash, sessionId, signal: exec.signal })
        if (ref.mediaType === 'image/gif') throw new HostToolError('UNSUPPORTED', 'Animated native attachments are not supported for product understanding')
        const attachment = {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
        }
        // Resolve again through the public Sharp-free API so unavailable or
        // replaced attachments fail closed before the model sees the tool.
        await attachments.imageHostPath(ref)
        images.push({ id: source.id, attachment })
      }
      return Object.freeze({
        taskId: id,
        revision: state.revision,
        phase: state.phase,
        nextAction: getNextAgentTaskAction(state, true),
        images: Object.freeze(images),
      })
    },
  }
  return Object.freeze({ getAgentSourceImages })
}
