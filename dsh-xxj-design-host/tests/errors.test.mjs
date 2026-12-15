import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HostToolError,
  classifyToolError,
  finalizeToolContent,
  renderToolOutput,
  toHostToolError,
} from '../errors.js'

test('tool errors use stable codes and redact credentials and paths', () => {
  assert.equal(classifyToolError(new Error('Agent task revision conflict: expected 1, found 2')), 'REVISION_CONFLICT')
  assert.equal(classifyToolError(new Error('Plugin-initiated AI product understanding requires explicit cloud processing authorization')), 'AUTHORIZATION_REQUIRED')
  assert.equal(classifyToolError(new Error('AUTHORIZATION_REQUIRED')), 'AUTHORIZATION_REQUIRED')
  assert.equal(classifyToolError(new Error('Package path does not exist')), 'NOT_FOUND')
  assert.equal(classifyToolError(new Error('symbolic link or junction')), 'PATH_REFUSED')
  assert.equal(classifyToolError(Object.assign(new Error('failed'), { name: 'ZodError' })), 'INVALID_INPUT')
  assert.equal(classifyToolError(Object.assign(new Error('stop'), { name: 'AbortError' })), 'ABORTED')
  const safe = toHostToolError(new Error('GET https://user:password@example.test/v1?token=secret failed at D:\\private\\source.png'))
  assert.equal(safe.code, 'INTERNAL_ERROR')
  assert.equal(safe.message.includes('password'), false)
  assert.equal(safe.message.includes('secret'), false)
  assert.equal(safe.message.includes('D:\\'), false)
})

test('explicit host errors preserve their stable code', () => {
  const error = new HostToolError('PENDING_PUBLICATION', 'A pending publication must be resolved')
  assert.equal(toHostToolError(error), error)
  assert.equal(error.code, 'PENDING_PUBLICATION')
})

test('finalize content emits a compact serializable error without stack traces', () => {
  const content = finalizeToolContent({}, {
    isError: true,
    content: [{ type: 'text', text: 'Error: secret=abc at C:\\private\\file.ts' }],
  })
  const parsed = JSON.parse(content[0].text)
  assert.deepEqual(Object.keys(parsed).sort(), ['error', 'ok'])
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error.code, 'INTERNAL_ERROR')
  assert.equal(parsed.error.message.includes('secret=abc'), false)
  assert.equal(parsed.error.message.includes('C:\\'), false)
  assert.equal(parsed.error.message.includes('at '), false)
  assert.equal(content[0].text.includes('node:internal'), false)
})

test('finalize content preserves real DSH error identity and sanitizes it', () => {
  const content = finalizeToolContent({}, {
    isError: true,
    error: { message: 'approval required', info: { name: 'ApprovalError', code: 'APPROVAL_REQUIRED' } },
    content: [{ type: 'text', text: 'Error: approval required' }],
  })
  assert.deepEqual(JSON.parse(content[0].text), {
    ok: false,
    error: { code: 'APPROVAL_REQUIRED', message: 'approval required', retryable: false },
  })
  const invalidCode = finalizeToolContent({}, {
    isError: true,
    error: { message: 'failed', info: { name: 'Error', code: 'secret=abc' } },
    content: [{ type: 'text', text: 'Error: failed' }],
  })
  assert.equal(JSON.parse(invalidCode[0].text).error.code, 'INTERNAL_ERROR')
})

test('plain DSH argument errors retain the invalid-input identity', () => {
  const content = finalizeToolContent({}, {
    isError: true,
    error: { message: '[\n  {\n    "expected": "array",\n    "code": "invalid_type",\n    "path": ["images"],\n    "message": "Invalid input: expected array, received undefined"\n  }\n]' },
    content: [{ type: 'text', text: 'Error: [\n  {\n    "expected": "array",\n    "message": "Invalid input: expected array, received undefined"\n  }\n]' }],
  })
  const parsed = JSON.parse(content[0].text)
  assert.equal(parsed.error.code, 'INVALID_INPUT')
  assert.equal(parsed.error.retryable, false)
})

test('plain DSH ToolArgsError text retains invalid-input identity without structured error info', () => {
  const content = finalizeToolContent({}, {
    isError: true,
    error: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
    content: [{ type: 'text', text: 'Error: invalid arguments: missing required property "questions"' }],
  })
  assert.deepEqual(JSON.parse(content[0].text), {
    ok: false,
    error: { code: 'INVALID_INPUT', message: 'Error: invalid arguments: missing required property "questions"', retryable: false },
  })
})

test('redaction covers username-only URLs and UNC paths', () => {
  const safe = toHostToolError(new Error('https://token@example.test/v1 and \\\\server\\private\\file.png'))
  assert.equal(safe.message.includes('token@'), false)
  assert.equal(safe.message.includes('server'), false)
})

test('successful tool content is left to the normal renderer', () => {
  assert.equal(finalizeToolContent({}, { isError: false, content: [{ type: 'text', text: '{"ok":true}' }] }), undefined)
})

test('rendered output is bounded and declares truncation', () => {
  assert.deepEqual(renderToolOutput({ value: 'ok' }), [{ type: 'text', text: '{"value":"ok"}' }])
  const rendered = renderToolOutput({ value: 'x'.repeat(70_000) })
  const parsed = JSON.parse(rendered[0].text)
  assert.equal(parsed.truncated, true)
  assert.equal(parsed.originalChars > 65_536, true)
  assert.ok(rendered[0].text.length < 66_000)
})
test('agent task deletion codes map to stable host error codes in classification and finalization', () => {
  assert.equal(classifyToolError(new Error('Agent task is currently in use by another operation')), 'CONFLICT')
  assert.equal(classifyToolError(new Error('Agent task has been permanently deleted')), 'NOT_FOUND')
  const cases = [
    ['task-busy', 'Agent task is currently in use by another operation', 'CONFLICT'],
    ['task-deleted', 'Agent task has been permanently deleted', 'NOT_FOUND'],
    ['revision-conflict', 'Agent task revision conflict: expected 1, found 2', 'REVISION_CONFLICT'],
    ['task-not-found', 'Agent task does not exist', 'NOT_FOUND'],
    ['invalid-intent', 'Agent task deletion requires explicit intent', 'INVALID_INPUT'],
    ['unsupported-anchor', 'Anchor does not support deletion', 'UNSUPPORTED'],
    ['state-unreadable', 'Agent task state cannot be verified for deletion', 'STATE_UNREADABLE'],
    ['unverifiable-state', 'Agent task state cannot be verified without a trusted high-water anchor', 'UNVERIFIABLE_STATE'],
    ['tombstone-unreadable', 'Agent task deletion tombstone could not be read', 'TOMBSTONE_UNREADABLE'],
    ['anchor-repair-failed', 'Agent task deletion anchor repair failed', 'ANCHOR_REPAIR_FAILED'],
    ['cleanup-failed', 'Task artifact cleanup failed', 'CLEANUP_FAILED'],
  ]
  for (const [code, message, expected] of cases) {
    const error = Object.assign(new Error(message), { name: 'AgentTaskDeletionError', code })
    assert.equal(classifyToolError(error), expected, code)
    assert.equal(toHostToolError(error).code, expected, code)
    const content = finalizeToolContent({}, {
      isError: true,
      error: { message, info: { name: 'AgentTaskDeletionError', code } },
      content: [{ type: 'text', text: message }],
    })
    const parsed = JSON.parse(content[0].text)
    assert.equal(parsed.error.code, expected, code + ' finalize')
  }
})
