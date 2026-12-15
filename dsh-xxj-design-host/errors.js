const MAX_ERROR_MESSAGE_CHARS = 1_000
const MAX_RENDERED_OUTPUT_CHARS = 65_536

export class HostToolError extends Error {
  constructor(code, message, options = {}) {
    super(sanitizeText(message), options)
    this.name = 'HostToolError'
    this.code = /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : 'INTERNAL_ERROR'
    this.retryable = options.retryable ?? false
  }
}

function sanitizeText(value) {
  let text = String(value)
  text = text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
  text = text.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
  text = text.replace(/\b(api[_-]?key|token|secret|password|authorization|cookie)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]')
  text = text.replace(/\b[A-Za-z]:\\[^\s"']+/g, '[path]')
  text = text.replace(/\\\\[^\s"']+/g, '[path]')
  text = text.replace(/(^|[\s("'=])\/(?:[^\s/"']+\/)+[^\s"']*/g, '$1[path]')
  text = text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
  if (text.length > MAX_ERROR_MESSAGE_CHARS) text = text.slice(0, MAX_ERROR_MESSAGE_CHARS) + '…'
  return text
}

const agentTaskDeletionCodeMap = Object.freeze({
  'task-busy': 'CONFLICT',
  'task-deleted': 'NOT_FOUND',
  'revision-conflict': 'REVISION_CONFLICT',
  'task-not-found': 'NOT_FOUND',
  'invalid-intent': 'INVALID_INPUT',
  'legacy-schema': 'UNSUPPORTED',
  'unsupported-anchor': 'UNSUPPORTED',
  'state-unreadable': 'STATE_UNREADABLE',
  'unverifiable-state': 'UNVERIFIABLE_STATE',
  'tombstone-unreadable': 'TOMBSTONE_UNREADABLE',
  'anchor-repair-failed': 'ANCHOR_REPAIR_FAILED',
  'cleanup-failed': 'CLEANUP_FAILED',
})

export function classifyToolError(error) {
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return 'ABORTED'
  if (error?.name === 'ZodError' || error?.code === 'INVALID_ARGS') return 'INVALID_INPUT'
  if (error && typeof error === 'object' && typeof error.code === 'string' && Object.hasOwn(agentTaskDeletionCodeMap, error.code)) {
    return agentTaskDeletionCodeMap[error.code]
  }
  const argumentMessage = String(error?.message ?? error)
  if (/^(?:Error:\s*)?invalid arguments?:|expected (?:array|object|string|number|boolean), received|Invalid input:/i.test(argumentMessage)) return 'INVALID_INPUT'
  const message = argumentMessage
  if (/currently in use by another operation|agent task is busy/i.test(message)) return 'CONFLICT'
  if (/has been permanently deleted|agent task was deleted/i.test(message)) return 'NOT_FOUND'
  if (/AUTHORIZATION_REQUIRED|authorization required|requires explicit .*authorization|requires.*privacy|acknowledged .*processing|processing authorization|cloud processing/i.test(message)) return 'AUTHORIZATION_REQUIRED'
  if (/revision conflict|expectedRevision|stale.*revision/i.test(message)) return 'REVISION_CONFLICT'
  if (/not found|does not exist|ENOENT/i.test(message)) return 'NOT_FOUND'
  if (/pending production publication|pending.*receipt/i.test(message)) return 'PENDING_PUBLICATION'
  if (/symbolic link|junction|hard.link|unsafe|outside|must remain inside|path.*refused|rollback was refused/i.test(message)) return 'PATH_REFUSED'
  if (/ProviderGenerationError|provider|ComfyUI|generation failed|cloud/i.test(error?.name ?? '') || /provider|ComfyUI|generation failed/i.test(message)) return 'PROVIDER_ERROR'
  if (/permission|unauthorized|forbidden|EACCES|EPERM/i.test(message)) return 'PERMISSION_DENIED'
  return 'INTERNAL_ERROR'
}

export function toHostToolError(error) {
  if (error instanceof HostToolError) return error
  const code = classifyToolError(error)
  const message = sanitizeText(error?.message ?? (typeof error === 'string' ? error : 'Tool execution failed'))
  return new HostToolError(code, message, { retryable: false })
}

export function renderToolOutput(value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = JSON.stringify({ error: { code: 'OUTPUT_SERIALIZATION', message: 'Tool result is not lossless JSON' } })
  }
  if (text === undefined) text = 'null'
  if (text.length <= MAX_RENDERED_OUTPUT_CHARS) return [{ type: 'text', text }]
  return [{ type: 'text', text: JSON.stringify({ truncated: true, originalChars: text.length, preview: text.slice(0, MAX_RENDERED_OUTPUT_CHARS - 128) }) }]
}

export function finalizeToolContent(_exec, result) {
  if (!result.isError) return undefined
  const parsed = parseErrorContent(result.content)
  const fallbackMessage = result.error?.message ?? parsed?.error?.message ?? parsed?.message ?? result.content?.find((block) => block?.type === 'text')?.text ?? 'Tool execution failed'
  const fallbackCode = classifyToolError({ message: fallbackMessage, name: result.error?.info?.name ?? result.error?.name, code: result.error?.info?.code ?? result.error?.code })
  const rawCode = result.error?.info?.code ?? parsed?.error?.code ?? parsed?.code ?? fallbackCode
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode) ? rawCode : fallbackCode
  const message = fallbackCode === 'INVALID_INPUT' ? fallbackMessage : result.error?.message ?? parsed?.error?.message ?? parsed?.message ?? 'Tool execution failed'
  return [{ type: 'text', text: JSON.stringify({ ok: false, error: { code, message: sanitizeText(message), retryable: false } }) }]
}

function parseErrorContent(content) {
  try {
    const text = content?.find((block) => block?.type === 'text')?.text
    return text ? JSON.parse(text) : undefined
  } catch {
    return undefined
  }
}
