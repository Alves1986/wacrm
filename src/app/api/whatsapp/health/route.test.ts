import { beforeEach, describe, expect, it, vi } from 'vitest'

let storedConfig: Record<string, unknown> | null = null
const getPhoneNumberHealth = vi.fn()
const testGatewayConnection = vi.fn()
const configUpdates: Record<string, unknown>[] = []

vi.mock('@/lib/auth/account', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/account')>('@/lib/auth/account')
  return {
    ...actual,
    getCurrentAccount: vi.fn(async () => ({
      userId: 'user-1',
      accountId: 'acct-1',
      role: 'viewer',
      account: { id: 'acct-1', name: 'Acme' },
      supabase: {
        from: () => {
          const b: Record<string, unknown> = {}
          b.select = () => b
          b.eq = () => b
          b.maybeSingle = async () => ({ data: storedConfig, error: null })
          return b
        },
      },
    })),
  }
})

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => `plain:${v}` }))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.eq = () => b
      b.update = (patch: Record<string, unknown>) => {
        configUpdates.push(patch)
        return b
      }
      b.maybeSingle = async () => ({ data: storedConfig, error: null })
      b.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
      return b
    },
  }),
}))

vi.mock('@/lib/whatsapp/meta-api', () => ({
  getPhoneNumberHealth: (args: unknown) => getPhoneNumberHealth(args),
}))

vi.mock('@/lib/whatsapp/gateway', () => ({
  testGatewayConnection: (args: unknown) => testGatewayConnection(args),
}))

import { GET } from './route'

beforeEach(() => {
  storedConfig = null
  configUpdates.length = 0
  getPhoneNumberHealth.mockReset()
  testGatewayConnection.mockReset()
})

describe('GET /api/whatsapp/health', () => {
  it('reports disconnected without calling Meta when no number is connected', async () => {
    const res = await GET()
    expect(await res.json()).toMatchObject({ state: 'disconnected', quality: 'UNKNOWN', limit: null })
    expect(getPhoneNumberHealth).not.toHaveBeenCalled()
  })

  it('returns the quality rating and messaging limit from Meta', async () => {
    storedConfig = { phone_number_id: 'pn-1', access_token: 'enc', status: 'connected' }
    getPhoneNumberHealth.mockResolvedValue({
      id: 'pn-1',
      display_phone_number: '+44 7700 900123',
      quality_rating: 'GREEN',
      whatsapp_business_manager_messaging_limit: 'TIER_2K',
    })
    const res = await GET()
    expect(getPhoneNumberHealth).toHaveBeenCalledWith({ phoneNumberId: 'pn-1', accessToken: 'plain:enc' })
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=300')
    expect(await res.json()).toEqual({
      state: 'connected',
      provider: 'meta',
      displayPhoneNumber: '+44 7700 900123',
      quality: 'GREEN',
      limit: { kind: 'tier', perDay: 2000 },
    })
  })

  it('degrades to unavailable when Meta rejects the lookup', async () => {
    storedConfig = { phone_number_id: 'pn-1', access_token: 'enc', status: 'connected' }
    getPhoneNumberHealth.mockRejectedValue(new Error('expired token'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET()
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ state: 'unavailable' })
  })
  it('probes the gateway for a QR account and refreshes the stored status', async () => {
    storedConfig = {
      provider: 'wa_akg',
      phone_number_id: null,
      access_token: null,
      gateway_url: 'https://gateway.example.com',
      gateway_session_id: 'sess-1',
      gateway_api_key: 'enc-key',
      status: 'disconnected',
      connected_at: null,
    }
    testGatewayConnection.mockResolvedValue({
      ok: true,
      connected: true,
      session: { sessionId: 'sess-1', name: 'Loja', status: 'CONNECTED' },
      message: 'connected',
    })
    const res = await GET()
    expect(await res.json()).toMatchObject({ state: 'connected', provider: 'wa_akg' })
    expect(testGatewayConnection).toHaveBeenCalledWith({
      gatewayUrl: 'https://gateway.example.com',
      gatewaySessionId: 'sess-1',
      gatewayApiKey: 'plain:enc-key',
    })
    expect(getPhoneNumberHealth).not.toHaveBeenCalled()
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({ status: 'connected' })
  })

  it('reports disconnected (no decrypt crash) when the QR session is down', async () => {
    storedConfig = {
      provider: 'wa_akg',
      phone_number_id: null,
      access_token: null,
      gateway_url: 'https://gateway.example.com',
      gateway_session_id: 'sess-1',
      gateway_api_key: 'enc-key',
      status: 'connected',
      connected_at: '2026-01-01T00:00:00Z',
    }
    testGatewayConnection.mockResolvedValue({ ok: false, connected: false, message: 'down' })
    const res = await GET()
    expect(await res.json()).toMatchObject({ state: 'disconnected', provider: 'wa_akg' })
    expect(configUpdates[0]).toMatchObject({ status: 'disconnected', connected_at: null })
  })
})
