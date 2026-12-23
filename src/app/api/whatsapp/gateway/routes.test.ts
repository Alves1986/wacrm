import { beforeEach, describe, expect, it, vi } from 'vitest'

let callerRole = 'admin'
let savedConfig: Record<string, unknown> | null = null

function builder(table: string) {
  const b: Record<string, unknown> = {}
  b.select = () => b
  b.eq = () => b
  b.maybeSingle = async () => {
    if (table === 'profiles')
      return { data: { account_id: 'acct-1', account_role: callerRole }, error: null }
    if (table === 'accounts') return { data: { id: 'acct-1', name: 'Acme' }, error: null }
    return { data: savedConfig, error: null }
  }
  b.single = b.maybeSingle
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
  decrypt: (v: string) => `plain:${v}`,
  encrypt: (v: string) => `enc:${v}`,
}))

const gw = vi.hoisted(() => ({
  testGatewayConnection: vi.fn(async () => ({
    ok: true as const,
    connected: true,
    session: { sessionId: 'sess-1', name: 'Loja', status: 'CONNECTED' },
    message: 'connected',
  })),
  checkGatewayWebhook: vi.fn(async () => ({ registered: true, message: 'Webhook registered.' })),
  createGatewaySession: vi.fn(async () => ({
    ok: true as const,
    sessionId: 'loja-abc123',
    name: 'Loja',
    message: 'created',
  })),
  getGatewaySessionQr: vi.fn(async () => ({
    status: 'qr' as const,
    qrBase64: 'data:image/png;base64,QR',
    message: 'scan',
  })),
  setGatewaySessionRunning: vi.fn(async () => ({ ok: true, message: 'stopped' })),
}))
vi.mock('@/lib/whatsapp/gateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/gateway')>()
  return { ...actual, ...gw }
})

import { POST as testConnection } from './test/route'
import { POST as createSession } from './sessions/route'
import { POST as sessionQr } from './sessions/[sessionId]/qr/route'
import { POST as sessionAction } from './sessions/[sessionId]/action/route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function post(body: Record<string, unknown>) {
  return new Request('https://crm.example.com/api/whatsapp/gateway/x', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}
const params = Promise.resolve({ sessionId: 'loja-abc123' })

beforeEach(() => {
  __resetRateLimitForTests()
  callerRole = 'admin'
  savedConfig = {
    gateway_url: 'https://gateway.example.com',
    gateway_session_id: 'sess-1',
    gateway_api_key: 'enc-saved-key',
    gateway_webhook_secret: 'enc-secret',
  }
  for (const fn of Object.values(gw)) fn.mockClear()
})

describe('gateway routes', () => {
  it('test falls back to the saved URL/session/key and never returns the key', async () => {
    const res = await testConnection(post({}))
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ ok: true, connected: true, webhook_registered: true })
    expect(JSON.stringify(body)).not.toContain('plain:enc-saved-key')
    expect(gw.testGatewayConnection).toHaveBeenCalledWith({
      gatewayUrl: 'https://gateway.example.com',
      gatewaySessionId: 'sess-1',
      gatewayApiKey: 'plain:enc-saved-key',
    })
  })

  it('creates a session with form credentials', async () => {
    savedConfig = null
    const res = await createSession(
      post({ name: 'Loja', gateway_url: 'https://gw.example.com', gateway_api_key: 'k' }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ session_id: 'loja-abc123' })
    expect(gw.createGatewaySession).toHaveBeenCalledWith({
      gatewayUrl: 'https://gw.example.com',
      gatewayApiKey: 'k',
      name: 'Loja',
    })
  })

  it('requires a session name', async () => {
    const res = await createSession(post({ name: '  ' }))
    expect(res.status).toBe(400)
    expect(gw.createGatewaySession).not.toHaveBeenCalled()
  })

  it('polls QR state', async () => {
    const res = await sessionQr(post({}), { params })
    expect(await res.json()).toMatchObject({ status: 'qr', qr_base64: 'data:image/png;base64,QR' })
  })

  it('whitelists start/stop actions', async () => {
    const bad = await sessionAction(post({ action: 'delete' }), { params })
    expect(bad.status).toBe(400)
    expect(gw.setGatewaySessionRunning).not.toHaveBeenCalled()

    const ok = await sessionAction(post({ action: 'stop' }), { params })
    expect(ok.status).toBe(200)
    expect(gw.setGatewaySessionRunning).toHaveBeenCalledWith(
      expect.objectContaining({ gatewaySessionId: 'loja-abc123', running: false }),
    )
  })

  it.each(['viewer', 'agent'])('refuses the %s role on every route', async (role) => {
    callerRole = role
    expect((await testConnection(post({}))).status).toBe(403)
    expect((await createSession(post({ name: 'Loja' }))).status).toBe(403)
    expect((await sessionQr(post({}), { params })).status).toBe(403)
    expect((await sessionAction(post({ action: 'stop' }), { params })).status).toBe(403)
    expect(gw.testGatewayConnection).not.toHaveBeenCalled()
    expect(gw.createGatewaySession).not.toHaveBeenCalled()
  })
})
