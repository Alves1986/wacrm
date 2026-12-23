import { describe, expect, it, vi } from 'vitest'

let configRow: Record<string, unknown> | null = null

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.eq = () => b
      b.single = async () => ({ data: configRow, error: configRow ? null : { message: 'none' } })
      return b
    },
  }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => {
    if (!v) throw new Error('decrypt(null)')
    return 'plain-token'
  },
}))

import { loadWabaCredentials } from './template-route-helpers'

describe('loadWabaCredentials', () => {
  it('refuses a QR (wa_akg) config with a clear error', async () => {
    configRow = { provider: 'wa_akg', waba_id: null, access_token: null }
    const result = await loadWabaCredentials({} as never, 'acct-1')
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.response.status).toBe(400)
      expect((await result.response.json()).error).toMatch(/QR code/)
    }
  })

  it('still returns Meta credentials for a Meta config', async () => {
    configRow = { provider: 'meta', waba_id: 'WABA-1', access_token: 'enc' }
    const result = await loadWabaCredentials({} as never, 'acct-1')
    expect(result).toEqual({ ok: true, wabaId: 'WABA-1', accessToken: 'plain-token' })
  })
})
