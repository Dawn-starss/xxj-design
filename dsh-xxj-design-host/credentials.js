export const CREDENTIAL_SCOPE = 'dsh-xxj-design-host'
export const CREDENTIAL_ID = 'cloud-api-key'
export const CREDENTIAL_KEY = CREDENTIAL_SCOPE + '/' + CREDENTIAL_ID

export function createCredentialRecordAdapter(credentials) {
  const available = typeof credentials?.readRecord === 'function'
    && typeof credentials?.modifyRecord === 'function'
    && typeof credentials?.deleteRecord === 'function'
    && typeof credentials?.describeRecord === 'function'

  return {
    available,
    async read() {
      if (!available) return undefined
      const record = await credentials.readRecord(CREDENTIAL_KEY)
      return record?.kind === 'api-key' ? record.key : undefined
    },
    async describe() {
      if (!available) return { configured: false, brokerAvailable: false }
      const info = await credentials.describeRecord(CREDENTIAL_KEY)
      return { configured: info?.configured === true, brokerAvailable: true, writable: info?.writable === true }
    },
    async set(value) {
      if (!available) throw Object.assign(new Error('Credential record broker is unavailable'), { status: 503, code: 'UNSUPPORTED' })
      await credentials.modifyRecord(CREDENTIAL_KEY, () => ({ kind: 'api-key', key: value }))
    },
    async migrate(value) {
      if (!available) throw Object.assign(new Error('Credential record broker is unavailable'), { status: 503, code: 'UNSUPPORTED' })
      await credentials.modifyRecord(CREDENTIAL_KEY, (current) => current ?? { kind: 'api-key', key: value })
    },
    async clear() {
      if (!available) throw Object.assign(new Error('Credential record broker is unavailable'), { status: 503, code: 'UNSUPPORTED' })
      await credentials.deleteRecord(CREDENTIAL_KEY)
    },
  }
}
