import { createHmac, timingSafeEqual } from 'node:crypto'

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return '{' + Object.keys(record).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

export function stateSigningKey(key: Uint8Array | string): Buffer {
  if (typeof key === 'string') {
    if (key.length < 32) throw new Error('Agent task state storage key must contain at least 32 characters')
    return Buffer.from(key, 'utf8')
  }
  if (key.byteLength < 32) throw new Error('Agent task state storage key must contain at least 32 bytes')
  return Buffer.from(key)
}

export function signCanonicalPayload(value: unknown, key: Uint8Array | string): string {
  return createHmac('sha256', stateSigningKey(key)).update(canonicalJson(value), 'utf8').digest('hex')
}

export function verifyCanonicalPayloadSignature(value: unknown, signature: string, key: Uint8Array | string): boolean {
  const expected = signCanonicalPayload(value, key)
  const provided = Buffer.from(signature, 'hex')
  const expectedBytes = Buffer.from(expected, 'hex')
  return provided.length === expectedBytes.length && timingSafeEqual(provided, expectedBytes)
}
