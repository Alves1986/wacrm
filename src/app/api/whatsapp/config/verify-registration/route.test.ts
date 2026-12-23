import { beforeEach, describe, expect, it, vi } from 'vitest'

let configRow: Record<string, unknown> | null = null
const verifyPhoneNumber = vi.fn()

function builder(table: string) {
  const b: Record<string, unknown> = {}
  b.select = () => b
  b.eq = () => b
  b.maybeSingle = async () =>
    table === 'profiles'
      ? { data: { account_id: 'acct-1' }, error: null }
      : { data: configRow, error: null }
  return b
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } }, error: null })) },
    from: (table: string) => builder(table),
  })),
}))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({ from: (table: string) => builder(table) }),
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => {
    if (!v) throw new Error('decrypt(null)')
    return 'plain'
  },
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  verifyPhoneNumber: (args: unknown) => verifyPhoneNumber(args),
  getSubscribedApps: vi.fn(async () => []),
}))

import { GET } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

beforeEach(() => {
  __resetRateLimitForTests()
  configRow = null
  verifyPhoneNumber.mockReset()
})

describe('GET /api/whatsapp/config/verify-registration', () => {
  it('answers plainly for a QR account instead of decrypting a NULL token', async () => {
    configRow = { provider: 'wa_akg', phone_number_id: null, waba_id: null, access_token: null }
    const res = await GET()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      live: false,
      provider: 'wa_akg',
      checks: { config_exists: true, meta_registration_applicable: false },
    })
    expect(body.message).toMatch(/QR code/)
    expect(verifyPhoneNumber).not.toHaveBeenCalled()
  })
})
