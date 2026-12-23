import { createHmac } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  afterCallbacks: [] as (() => Promise<void> | void)[],
  configs: [] as Record<string, unknown>[],
  ingestInboundMessage: vi.fn(async () => ({ outcome: 'inserted' })),
  ingestOutboundMessage: vi.fn(async () => ({ outcome: 'inserted' })),
  transferGatewayMedia: vi.fn(async () => null),
  applyMessageStatus: vi.fn(async () => [] as { id: string; conversation_id: string }[]),
  applyBroadcastRecipientStatus: vi.fn(async () => 'skipped'),
  dispatchWebhookEvent: vi.fn(async () => {}),
  configUpdates: [] as Record<string, unknown>[],
}))

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => {
    h.afterCallbacks.push(cb)
  },
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) =>
      new Response(JSON.stringify(body), {
        status: init?.status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  },
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    storage: {},
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          eq: async () => ({ data: h.configs, error: null }),
        }),
      }),
      update: (patch: Record<string, unknown>) => ({
        eq: async () => {
          if (table === 'whatsapp_config') h.configUpdates.push(patch)
          return { error: null }
        },
      }),
    }),
  }),
}))

// Stored ciphertexts decrypt to themselves in tests.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (value: string) => value,
}))

vi.mock('@/lib/whatsapp/inbound', () => ({
  ingestInboundMessage: h.ingestInboundMessage,
  ingestOutboundMessage: h.ingestOutboundMessage,
}))
vi.mock('@/lib/whatsapp/wa-akg-media', () => ({
  transferGatewayMedia: h.transferGatewayMedia,
}))
vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyMessageStatus: h.applyMessageStatus,
}))
vi.mock('@/lib/whatsapp/broadcast-recipient-webhook', () => ({
  applyBroadcastRecipientStatus: h.applyBroadcastRecipientStatus,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))

import { POST } from './route'

const SECRET = 'segredo-do-webhook'
const configRow = {
  id: 'cfg-1',
  account_id: 'acc-1',
  user_id: 'user-1',
  gateway_url: 'https://gw.example.com',
  gateway_session_id: 'Testewacrm',
  gateway_api_key: 'chave-do-gateway',
  gateway_webhook_secret: SECRET,
}

function request(body: unknown, secret: string | null = SECRET) {
  const raw = JSON.stringify(body)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (secret !== null) {
    headers['x-webhook-signature'] =
      `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`
  }
  return new Request('https://wacrm.example.com/api/whatsapp/wa-akg/webhook', {
    method: 'POST',
    headers,
    body: raw,
  })
}

async function drainAfter() {
  for (const cb of h.afterCallbacks) await cb()
  h.afterCallbacks = []
}

const inboundEnvelope = {
  event: 'message.received',
  sessionId: 'Testewacrm',
  timestamp: '2026-12-23T12:00:00.000Z',
  data: {
    key: { id: 'ABC123', remoteJid: '5511999998888@s.whatsapp.net', fromMe: false },
    pushName: 'Ana',
    messageTimestamp: 1798000000,
    from: '5511999998888@s.whatsapp.net',
    isGroup: false,
    chatType: 'PERSONAL',
    type: 'TEXT',
    content: 'oi',
  },
}

beforeEach(() => {
  vi.clearAllMocks()
  h.afterCallbacks = []
  h.configs = [configRow]
  h.configUpdates = []
  h.applyMessageStatus.mockResolvedValue([])
  h.transferGatewayMedia.mockResolvedValue(null)
})

describe('POST /api/whatsapp/wa-akg/webhook auth', () => {
  it('accepts a valid HMAC and ingests in after()', async () => {
    const res = await POST(request(inboundEnvelope))
    expect(res.status).toBe(200)
    // Heavy work is deferred, not done before the ack.
    expect(h.ingestInboundMessage).not.toHaveBeenCalled()

    await drainAfter()
    expect(h.ingestInboundMessage).toHaveBeenCalledTimes(1)
    const [, ctx, message] = h.ingestInboundMessage.mock.calls[0] as unknown as [
      unknown,
      { accountId: string; configOwnerUserId: string },
      { messageId: string; senderPhone: string; mediaUrl: string | null },
    ]
    expect(ctx).toEqual({ accountId: 'acc-1', configOwnerUserId: 'user-1' })
    expect(message).toMatchObject({
      messageId: 'ABC123',
      senderPhone: '5511999998888',
      mediaUrl: null,
    })
  })

  it('rejects a bad signature with the generic 401', async () => {
    const res = await POST(request(inboundEnvelope, 'segredo-errado'))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Unauthorized' })
    expect(h.afterCallbacks).toHaveLength(0)
  })

  it('rejects a missing signature header', async () => {
    const res = await POST(request(inboundEnvelope, null))
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'Unauthorized' })
  })

  it('unknown session and missing secret are indistinguishable from bad signature', async () => {
    h.configs = []
    const unknown = await POST(request(inboundEnvelope))
    expect(unknown.status).toBe(401)
    expect(await unknown.json()).toEqual({ error: 'Unauthorized' })

    h.configs = [{ ...configRow, gateway_webhook_secret: null }]
    const noSecret = await POST(request(inboundEnvelope))
    expect(noSecret.status).toBe(401)
    expect(await noSecret.json()).toEqual({ error: 'Unauthorized' })
  })

  it('rejects malformed JSON / envelope shape', async () => {
    const bad = new Request('https://wacrm.example.com/api/whatsapp/wa-akg/webhook', {
      method: 'POST',
      body: 'not json',
    })
    expect((await POST(bad)).status).toBe(400)
    expect((await POST(request({ event: 'message.received' }))).status).toBe(400)
  })
})

describe('POST /api/whatsapp/wa-akg/webhook events', () => {
  it('transfers media before ingest and stores the private proxy URL', async () => {
    h.transferGatewayMedia.mockResolvedValue({
      mediaUrl: '/api/media/chat-media/account-acc-1/wa-akg/IMG1.jpg',
      mediaType: 'image/jpeg',
    } as never)
    const envelope = {
      ...inboundEnvelope,
      data: {
        ...inboundEnvelope.data,
        key: { id: 'IMG1', remoteJid: '5511999998888@s.whatsapp.net', fromMe: false },
        type: 'IMAGE',
        content: 'olha',
        caption: 'olha',
        fileUrl: '/api/media/Testewacrm-IMG1.jpg',
      },
    }

    const res = await POST(request(envelope))
    expect(res.status).toBe(200)
    await drainAfter()

    expect(h.transferGatewayMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acc-1',
        gatewayUrl: 'https://gw.example.com',
        gatewayApiKey: 'chave-do-gateway',
        mediaPath: '/api/media/Testewacrm-IMG1.jpg',
        providerMessageId: 'IMG1',
      }),
    )
    const message = (
      h.ingestInboundMessage.mock.calls[0] as unknown as [
        unknown,
        unknown,
        { mediaUrl: string; mediaType: string },
      ]
    )[2]
    expect(message.mediaUrl).toBe('/api/media/chat-media/account-acc-1/wa-akg/IMG1.jpg')
    expect(message.mediaType).toBe('image/jpeg')
  })

  it('media transfer failure still ingests the message without media', async () => {
    h.transferGatewayMedia.mockResolvedValue(null)
    const envelope = {
      ...inboundEnvelope,
      data: { ...inboundEnvelope.data, type: 'IMAGE', fileUrl: '/api/media/x.jpg' },
    }
    await POST(request(envelope))
    await drainAfter()
    expect(h.ingestInboundMessage).toHaveBeenCalledTimes(1)
  })

  it('ignores group messages with a 200 and no ingest', async () => {
    const envelope = {
      ...inboundEnvelope,
      data: {
        ...inboundEnvelope.data,
        key: { id: 'G1', remoteJid: '120363000000000000@g.us', fromMe: false },
        from: '120363000000000000@g.us',
        isGroup: true,
        chatType: 'GROUP',
      },
    }
    const res = await POST(request(envelope))
    expect(res.status).toBe(200)
    await drainAfter()
    expect(h.ingestInboundMessage).not.toHaveBeenCalled()
  })

  it('applies message.status account-scoped and fans out status_updated', async () => {
    h.applyMessageStatus.mockResolvedValue([{ id: 'msg-1', conversation_id: 'conv-1' }])
    const envelope = {
      event: 'message.status',
      sessionId: 'Testewacrm',
      timestamp: '2026-12-23T12:00:00.000Z',
      data: { keyId: 'OUT1', remoteJid: '5511999998888@s.whatsapp.net', status: 'READ' },
    }
    const res = await POST(request(envelope))
    expect(res.status).toBe(200)
    await drainAfter()

    expect(h.applyMessageStatus).toHaveBeenCalledWith(expect.anything(), 'acc-1', {
      wamid: 'OUT1',
      status: 'read',
      failure: null,
      statusAt: '2026-12-23T12:00:00.000Z',
    })
    expect(h.dispatchWebhookEvent).toHaveBeenCalledWith(
      expect.anything(),
      'acc-1',
      'message.status_updated',
      expect.objectContaining({ whatsapp_message_id: 'OUT1', status: 'read' }),
    )
  })

  it('connection.update flips the config status', async () => {
    const envelope = {
      event: 'connection.update',
      sessionId: 'Testewacrm',
      timestamp: '2026-12-23T12:00:00.000Z',
      data: { status: 'CONNECTED', qr: null },
    }
    await POST(request(envelope))
    await drainAfter()
    expect(h.configUpdates).toHaveLength(1)
    expect(h.configUpdates[0]).toMatchObject({ status: 'connected' })
  })
})
