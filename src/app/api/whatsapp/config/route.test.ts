import { beforeEach, describe, expect, it, vi } from 'vitest'

let callerRole = 'admin'
let signedIn = true

const configInserts: Record<string, unknown>[] = []
const configUpdates: Record<string, unknown>[] = []
const serviceRoleConfigScopes: [string, unknown][] = []
let userClientConfigWrites = 0
let configDeletes = 0

const STORED_CONFIG = {
  id: 'cfg-1',
  phone_number_id: '111222333',
  waba_id: '444555666',
  access_token: 'enc-token',
  status: 'connected',
  registered_at: null,
  verify_token: null,
}

let storedConfig: (Omit<typeof STORED_CONFIG, 'registered_at' | 'verify_token' | 'phone_number_id' | 'access_token'> & {
  registered_at: string | null
  verify_token: string | null
  phone_number_id: string | null
  access_token: string | null
  [key: string]: unknown
}) | null = null

function makeSupabaseMock() {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'whatsapp_config':
          return { data: storedConfig, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'neq']) b[m] = vi.fn(chain)
    b.insert = vi.fn(() => {
      if (table === 'whatsapp_config') userClientConfigWrites += 1
      return b
    })
    b.update = vi.fn(() => {
      if (table === 'whatsapp_config') userClientConfigWrites += 1
      return b
    })
    b.delete = vi.fn(() => {
      if (table === 'whatsapp_config') configDeletes += 1
      return b
    })
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    b.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () =>
        signedIn
          ? { data: { user: { id: 'user-1' } }, error: null }
          : { data: { user: null }, error: { message: 'no session' } },
      ),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

const serviceRole = vi.hoisted(() => ({ lookups: 0 }))

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      serviceRole.lookups += 1
      const b: Record<string, unknown> = {}
      let sawNeq = false
      b.select = vi.fn(() => b)
      b.neq = vi.fn(() => {
        sawNeq = true
        return b
      })
      b.eq = vi.fn((column: string, value: unknown) => {
        if (table === 'whatsapp_config') serviceRoleConfigScopes.push([column, value])
        return b
      })
      b.insert = vi.fn((row: Record<string, unknown>) => {
        if (table === 'whatsapp_config') configInserts.push(row)
        return b
      })
      b.update = vi.fn((patch: Record<string, unknown>) => {
        if (table === 'whatsapp_config') configUpdates.push(patch)
        return b
      })
      const read = () =>
        table === 'whatsapp_config' && !sawNeq
          ? { data: storedConfig, error: null }
          : { data: null, error: null }
      b.single = vi.fn(async () => read())
      b.maybeSingle = vi.fn(async () => read())
      b.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
      return b
    }),
  })),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
}))

const meta = vi.hoisted(() => ({
  verifyPhoneNumber: vi.fn(async () => ({ id: '111222333', display_phone_number: '+1 555 0100' })),
  listWabaPhoneNumbers: vi.fn(async () => [{ id: '111222333' }]),
  registerPhoneNumber: vi.fn(async () => ({ success: true })),
  subscribeWabaToApp: vi.fn(async () => ({ success: true })),
  getSubscribedApps: vi.fn(async () => []),
}))
vi.mock('@/lib/whatsapp/meta-api', () => meta)

const gateway = vi.hoisted(() => ({
  testGatewayConnection: vi.fn(async () => ({
    ok: true as const,
    connected: true,
    session: { sessionId: 'sess-1', name: 'Loja', status: 'CONNECTED' },
    message: 'Session "sess-1" is CONNECTED on the gateway.',
  })),
  ensureGatewayWebhook: vi.fn(async () => ({
    registered: true as const,
    action: 'created' as const,
    message: 'Webhook registered on the gateway automatically.',
  })),
  generateWebhookSecret: vi.fn(() => 'generated-secret'),
  resolveWacrmWebhookUrl: vi.fn(() => 'https://crm.example.com/api/whatsapp/wa-akg/webhook'),
  validateGatewayConfig: vi.fn(
    (body: Record<string, unknown>, opts: { hasSavedApiKey?: boolean } = {}) => {
      const url = typeof body.gateway_url === 'string' ? body.gateway_url.trim() : ''
      const sessionId =
        typeof body.gateway_session_id === 'string' ? body.gateway_session_id.trim() : ''
      const apiKey =
        typeof body.gateway_api_key === 'string' && body.gateway_api_key.trim()
          ? body.gateway_api_key.trim()
          : null
      if (!url) return { ok: false as const, error: 'gateway_url is required' }
      if (!sessionId) return { ok: false as const, error: 'gateway_session_id is required.' }
      if (!apiKey && !opts.hasSavedApiKey)
        return { ok: false as const, error: 'gateway_api_key is required.' }
      return {
        ok: true as const,
        value: { gatewayUrl: url, gatewaySessionId: sessionId, gatewayApiKey: apiKey },
      }
    },
  ),
}))
vi.mock('@/lib/whatsapp/gateway', () => gateway)

import { DELETE, GET, POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function saveConfig(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone_number_id: '111222333',
        waba_id: '444555666',
        access_token: 'caller-supplied-token',
        pin: '123456',
        ...overrides,
      }),
    }),
  )
}

function metaCallCount() {
  return (
    meta.verifyPhoneNumber.mock.calls.length +
    meta.listWabaPhoneNumbers.mock.calls.length +
    meta.registerPhoneNumber.mock.calls.length +
    meta.subscribeWabaToApp.mock.calls.length +
    meta.getSubscribedApps.mock.calls.length
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  callerRole = 'admin'
  signedIn = true
  storedConfig = null
  configInserts.length = 0
  configUpdates.length = 0
  configDeletes = 0
  serviceRoleConfigScopes.length = 0
  userClientConfigWrites = 0
  serviceRole.lookups = 0
  supabaseMock = makeSupabaseMock()
  for (const fn of Object.values(meta)) fn.mockClear()
  gateway.testGatewayConnection.mockClear()
  gateway.ensureGatewayWebhook.mockClear()
  gateway.ensureGatewayWebhook.mockResolvedValue({
    registered: true,
    action: 'created',
    message: 'Webhook registered on the gateway automatically.',
  })
  gateway.testGatewayConnection.mockResolvedValue({
    ok: true,
    connected: true,
    session: { sessionId: 'sess-1', name: 'Loja', status: 'CONNECTED' },
    message: 'Session "sess-1" is CONNECTED on the gateway.',
  })
})

describe('POST /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])('refuses the %s role before any Meta call', async (role) => {
    callerRole = role

    const res = await saveConfig()

    expect(res.status).toBe(403)
    expect(metaCallCount()).toBe(0)
    expect(serviceRole.lookups).toBe(0)
    expect(configInserts).toHaveLength(0)
    expect(configUpdates).toHaveLength(0)
  })

  it('answers 401 without a session and calls nothing', async () => {
    signedIn = false

    const res = await saveConfig()

    expect(res.status).toBe(401)
    expect(metaCallCount()).toBe(0)
    expect(serviceRole.lookups).toBe(0)
  })

  it.each(['admin', 'owner'])('lets the %s role verify, register, subscribe and save', async (role) => {
    callerRole = role

    const res = await saveConfig()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ success: true, saved: true, registered: true })
    expect(meta.verifyPhoneNumber).toHaveBeenCalledTimes(1)
    expect(meta.listWabaPhoneNumbers).toHaveBeenCalledTimes(1)
    expect(meta.registerPhoneNumber).toHaveBeenCalledTimes(1)
    expect(meta.subscribeWabaToApp).toHaveBeenCalledTimes(1)
    expect(configInserts).toHaveLength(1)
    expect(configInserts[0]).toMatchObject({ account_id: 'acct-1', user_id: 'user-1' })
  })
})

describe('POST /api/whatsapp/config write path', () => {
  it('inserts a new config through the service role, never the caller session', async () => {
    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(configInserts).toHaveLength(1)
    expect(userClientConfigWrites).toBe(0)
  })

  it('updates an existing config through the service role, scoped to the caller account', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: null }

    const res = await saveConfig()

    expect(res.status).toBe(200)
    expect(configUpdates).toHaveLength(1)
    expect(userClientConfigWrites).toBe(0)
    expect(serviceRoleConfigScopes).toContainEqual(['account_id', 'acct-1'])
  })
})

describe('POST /api/whatsapp/config registration state', () => {
  const REGISTERED_AT = '2026-01-01T00:00:00.000Z'

  it('clears registered_at when the phone number changes and no PIN is given', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: REGISTERED_AT }
    meta.verifyPhoneNumber.mockResolvedValueOnce({
      id: '999888777',
      display_phone_number: '+1 555 0199',
    })
    meta.listWabaPhoneNumbers.mockResolvedValueOnce([{ id: '999888777' }])

    const res = await saveConfig({ phone_number_id: '999888777', pin: undefined })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({
      success: true,
      saved: true,
      registered: false,
      registration_skipped: true,
    })
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({
      phone_number_id: '999888777',
      registered_at: null,
    })
  })

  it('keeps registered_at when the same registered number is saved without a PIN', async () => {
    storedConfig = { ...STORED_CONFIG, registered_at: REGISTERED_AT }

    const res = await saveConfig({ pin: undefined })
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ success: true, registered: true, registration_skipped: false })
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(configUpdates[0]).toMatchObject({ registered_at: REGISTERED_AT })
  })
})

describe('DELETE /api/whatsapp/config', () => {
  it.each(['viewer', 'agent'])('refuses the %s role and deletes nothing', async (role) => {
    callerRole = role
    storedConfig = STORED_CONFIG

    const res = await DELETE()

    expect(res.status).toBe(403)
    expect(configDeletes).toBe(0)
  })

  it('lets an admin reset the configuration', async () => {
    storedConfig = STORED_CONFIG

    const res = await DELETE()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(configDeletes).toBe(1)
  })
})

describe('GET /api/whatsapp/config', () => {
  it('stays readable for a viewer and never returns the token', async () => {
    callerRole = 'viewer'
    storedConfig = STORED_CONFIG

    const res = await GET()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.connected).toBe(true)
    expect(JSON.stringify(body)).not.toContain('plaintext-token')
    expect(JSON.stringify(body)).not.toContain('enc-token')
  })

  it.each([
    ['enc-verify', true],
    [null, false],
  ])('says whether a verify token is saved without returning it (%s)', async (saved, expected) => {
    storedConfig = { ...STORED_CONFIG, verify_token: saved }

    const body = await (await GET()).json()

    expect(body.has_verify_token).toBe(expected)
    expect(JSON.stringify(body)).not.toContain('enc-verify')
  })
})

describe('QR (wa_akg) provider config', () => {
  function saveGateway(overrides: Record<string, unknown> = {}) {
    return POST(
      new Request('https://crm.example.com/api/whatsapp/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'wa_akg',
          gateway_url: 'https://gateway.example.com',
          gateway_session_id: 'sess-1',
          gateway_api_key: 'plain-gateway-key',
          ...overrides,
        }),
      }),
    )
  }

  it('saves without Meta credentials, encrypts secrets, registers the webhook', async () => {
    const res = await saveGateway()
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({
      success: true,
      saved: true,
      provider: 'wa_akg',
      connected: true,
      webhook_registered: true,
      has_gateway_api_key: true,
      has_gateway_webhook_secret: true,
    })
    expect(JSON.stringify(body)).not.toContain('plain-gateway-key')
    expect(JSON.stringify(body)).not.toContain('generated-secret')
    expect(metaCallCount()).toBe(0)
    expect(configInserts).toHaveLength(1)
    expect(configInserts[0]).toMatchObject({
      provider: 'wa_akg',
      gateway_url: 'https://gateway.example.com',
      gateway_session_id: 'sess-1',
      gateway_api_key: 'enc-token',
      gateway_webhook_secret: 'enc-token',
      status: 'connected',
    })
    expect(configInserts[0]).not.toHaveProperty('phone_number_id')
    expect(gateway.ensureGatewayWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        webhookUrl: 'https://crm.example.com/api/whatsapp/wa-akg/webhook',
        webhookSecret: 'generated-secret',
      }),
    )
  })

  it('keeps the saved key/secret when the form omits them', async () => {
    storedConfig = {
      ...STORED_CONFIG,
      provider: 'wa_akg',
      gateway_api_key: 'enc-saved-key',
      gateway_webhook_secret: 'enc-saved-secret',
    }
    const res = await saveGateway({ gateway_api_key: undefined })
    expect(res.status).toBe(200)
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({ gateway_api_key: 'enc-saved-key' })
    // Saved secret decrypts (mock) and is re-registered as-is.
    expect(gateway.ensureGatewayWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ webhookSecret: 'plaintext-token' }),
    )
  })

  it('saves even when the gateway is down and reports the failed registration', async () => {
    gateway.testGatewayConnection.mockResolvedValueOnce({
      ok: false,
      connected: false,
      message: 'Could not reach the gateway.',
    } as never)
    gateway.ensureGatewayWebhook.mockResolvedValueOnce({
      registered: false,
      message: 'Could not reach the gateway to register the webhook.',
    } as never)
    const res = await saveGateway()
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ saved: true, connected: false, webhook_registered: false })
    expect(configInserts[0]).toMatchObject({ status: 'disconnected' })
  })

  it('refuses a viewer before touching the gateway', async () => {
    callerRole = 'viewer'
    const res = await saveGateway()
    expect(res.status).toBe(403)
    expect(gateway.testGatewayConnection).not.toHaveBeenCalled()
    expect(configInserts).toHaveLength(0)
  })

  it('rejects an unknown provider', async () => {
    const res = await saveGateway({ provider: 'carrier-pigeon' })
    expect(res.status).toBe(400)
  })

  it('GET probes the gateway, refreshes status and returns only has_* flags', async () => {
    storedConfig = {
      ...STORED_CONFIG,
      provider: 'wa_akg',
      phone_number_id: null,
      access_token: null,
      gateway_url: 'https://gateway.example.com',
      gateway_session_id: 'sess-1',
      gateway_api_key: 'enc-key',
      gateway_webhook_secret: 'enc-secret',
      status: 'disconnected',
      connected_at: null,
    }
    const res = await GET()
    const body = await res.json()
    expect(body).toMatchObject({
      connected: true,
      provider: 'wa_akg',
      has_gateway_api_key: true,
      has_gateway_webhook_secret: true,
      gateway: { session_id: 'sess-1', session_status: 'CONNECTED' },
    })
    expect(JSON.stringify(body)).not.toContain('enc-key')
    expect(JSON.stringify(body)).not.toContain('enc-secret')
    expect(configUpdates).toHaveLength(1)
    expect(configUpdates[0]).toMatchObject({ status: 'connected' })
    expect(metaCallCount()).toBe(0)
  })
})
