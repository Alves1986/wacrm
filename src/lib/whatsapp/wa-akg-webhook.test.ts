import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  gatewayMediaPath,
  parseWaAkgEvent,
  phoneFromJid,
  verifyWaAkgSignature,
  type WaAkgEnvelope,
} from './wa-akg-webhook'

function envelope(event: string, data: Record<string, unknown>): WaAkgEnvelope {
  return { event, sessionId: 'Testewacrm', timestamp: '2026-12-23T12:00:00.000Z', data }
}

describe('verifyWaAkgSignature', () => {
  const body = JSON.stringify({ event: 'message.received', sessionId: 'Testewacrm' })
  const secret = 'segredo-do-webhook'
  const sign = (b: string, s: string) =>
    `sha256=${createHmac('sha256', s).update(b).digest('hex')}`

  it('accepts a valid sha256= HMAC over the raw body', () => {
    expect(verifyWaAkgSignature(body, sign(body, secret), secret)).toBe(true)
  })

  it('rejects wrong secret, tampered body and malformed headers', () => {
    expect(verifyWaAkgSignature(body, sign(body, 'outro'), secret)).toBe(false)
    expect(verifyWaAkgSignature(body + ' ', sign(body, secret), secret)).toBe(false)
    expect(verifyWaAkgSignature(body, 'sha256=xyz', secret)).toBe(false)
    expect(verifyWaAkgSignature(body, sign(body, secret).slice(7), secret)).toBe(false)
  })

  it('fails closed on missing header or empty secret', () => {
    expect(verifyWaAkgSignature(body, null, secret)).toBe(false)
    expect(verifyWaAkgSignature(body, sign(body, secret), '')).toBe(false)
  })
})

describe('phoneFromJid', () => {
  it('extracts digits from personal JIDs, with or without device suffix', () => {
    expect(phoneFromJid('5511999998888@s.whatsapp.net')).toBe('5511999998888')
    expect(phoneFromJid('5511999998888:47@s.whatsapp.net')).toBe('5511999998888')
  })

  it('returns null for groups, LIDs, status and junk', () => {
    expect(phoneFromJid('120363000000000000@g.us')).toBeNull()
    expect(phoneFromJid('123456789012345@lid')).toBeNull()
    expect(phoneFromJid('status@broadcast')).toBeNull()
    expect(phoneFromJid(undefined)).toBeNull()
    expect(phoneFromJid('')).toBeNull()
  })
})

describe('parseWaAkgEvent message.received', () => {
  it('maps a text DM with pushName and quoted reply', () => {
    const ev = parseWaAkgEvent(
      envelope('message.received', {
        key: { id: 'ABC123', remoteJid: '5511999998888@s.whatsapp.net', fromMe: false },
        pushName: 'Ana',
        messageTimestamp: 1798000000,
        from: '5511999998888@s.whatsapp.net',
        receiver: '5511888887777@s.whatsapp.net',
        sender: '5511999998888@s.whatsapp.net',
        isGroup: false,
        chatType: 'PERSONAL',
        type: 'TEXT',
        content: 'oi, tudo bem?',
        fileUrl: null,
        quoted: { key: { id: 'PARENT1' }, type: 'TEXT', content: 'oi' },
      })
    )
    expect(ev.kind).toBe('inbound')
    if (ev.kind !== 'inbound') return
    expect(ev.message).toMatchObject({
      messageId: 'ABC123',
      senderPhone: '5511999998888',
      senderName: 'Ana',
      rawType: 'text',
      contentText: 'oi, tudo bem?',
      mediaUrl: null,
      replyToMessageId: 'PARENT1',
    })
    expect(ev.message.timestampIso).toBe(new Date(1798000000 * 1000).toISOString())
    expect(ev.mediaPath).toBeNull()
  })

  it('maps media with caption and keeps the validated relative fileUrl', () => {
    const ev = parseWaAkgEvent(
      envelope('message.received', {
        key: { id: 'IMG1', remoteJid: '5511999998888@s.whatsapp.net', fromMe: false },
        pushName: 'Ana',
        messageTimestamp: '1798000000',
        from: '5511999998888@s.whatsapp.net',
        isGroup: false,
        chatType: 'PERSONAL',
        type: 'IMAGE',
        content: 'olha isso',
        caption: 'olha isso',
        fileUrl: '/api/media/Testewacrm-IMG1.jpg',
        quoted: null,
      })
    )
    expect(ev.kind).toBe('inbound')
    if (ev.kind !== 'inbound') return
    expect(ev.message.rawType).toBe('image')
    expect(ev.message.contentText).toBe('olha isso')
    expect(ev.mediaPath).toBe('/api/media/Testewacrm-IMG1.jpg')
  })

  it('ignores group messages (out of the MVP)', () => {
    const ev = parseWaAkgEvent(
      envelope('message.received', {
        key: { id: 'G1', remoteJid: '120363000000000000@g.us', fromMe: false },
        from: '120363000000000000@g.us',
        isGroup: true,
        chatType: 'GROUP',
        type: 'TEXT',
        content: 'oi grupo',
      })
    )
    expect(ev.kind).toBe('ignored')
  })

  it('ignores unresolved LID senders and empty unknown content', () => {
    const lid = parseWaAkgEvent(
      envelope('message.received', {
        key: { id: 'L1', remoteJid: '123456789012345@lid', fromMe: false },
        from: '123456789012345@lid',
        isGroup: false,
        chatType: 'PERSONAL',
        type: 'TEXT',
        content: 'oi',
      })
    )
    expect(lid.kind).toBe('ignored')

    const empty = parseWaAkgEvent(
      envelope('message.received', {
        key: { id: 'U1', remoteJid: '5511999998888@s.whatsapp.net', fromMe: false },
        from: '5511999998888@s.whatsapp.net',
        isGroup: false,
        chatType: 'PERSONAL',
        type: 'UNKNOWN',
        content: '',
        fileUrl: null,
      })
    )
    expect(empty.kind).toBe('ignored')
  })

  it('maps button/list replies to interactive with the selected id', () => {
    const ev = parseWaAkgEvent(
      envelope('message.received', {
        key: { id: 'B1', remoteJid: '5511999998888@s.whatsapp.net', fromMe: false },
        from: '5511999998888@s.whatsapp.net',
        isGroup: false,
        chatType: 'PERSONAL',
        type: 'BUTTON_RESPONSE',
        content: 'opt_sim',
      })
    )
    expect(ev.kind).toBe('inbound')
    if (ev.kind !== 'inbound') return
    expect(ev.message.rawType).toBe('interactive')
    expect(ev.message.interactiveReplyId).toBe('opt_sim')
  })
})

describe('parseWaAkgEvent message.sent / status / connection', () => {
  it('maps the outbound echo using receiver as the other party', () => {
    const ev = parseWaAkgEvent(
      envelope('message.sent', {
        key: { id: 'OUT1', remoteJid: '5511999998888@s.whatsapp.net', fromMe: true },
        from: '5511888887777@s.whatsapp.net',
        receiver: '5511999998888@s.whatsapp.net',
        sender: 'ME',
        isGroup: false,
        chatType: 'PERSONAL',
        type: 'TEXT',
        content: 'resposta do celular',
        timestamp: 1798000000000,
      })
    )
    expect(ev.kind).toBe('outbound')
    if (ev.kind !== 'outbound') return
    expect(ev.message).toMatchObject({
      messageId: 'OUT1',
      receiverPhone: '5511999998888',
      rawType: 'text',
      contentText: 'resposta do celular',
    })
    expect(ev.message.timestampIso).toBe(new Date(1798000000000).toISOString())
  })

  it('maps message.status values onto messages.status', () => {
    for (const [gw, local] of [
      ['PENDING', 'sending'],
      ['SENT', 'sent'],
      ['DELIVERED', 'delivered'],
      ['READ', 'read'],
    ] as const) {
      const ev = parseWaAkgEvent(
        envelope('message.status', { keyId: 'OUT1', remoteJid: 'x', status: gw })
      )
      expect(ev).toEqual({ kind: 'status', providerMessageId: 'OUT1', status: local, statusAtIso: '2026-12-23T12:00:00.000Z' })
    }
  })

  it('maps connection.update and ignores test/unknown events', () => {
    expect(
      parseWaAkgEvent(envelope('connection.update', { status: 'CONNECTED', qr: null })),
    ).toEqual({ kind: 'connection', status: 'CONNECTED' })
    expect(parseWaAkgEvent(envelope('test', { message: 'hi' })).kind).toBe('ignored')
    expect(parseWaAkgEvent(envelope('group.update', {})).kind).toBe('ignored')
  })
})

describe('gatewayMediaPath', () => {
  it('accepts only relative /api/media/ paths (SSRF / key-leak guard)', () => {
    expect(gatewayMediaPath('/api/media/a.jpg')).toBe('/api/media/a.jpg')
    expect(gatewayMediaPath('https://evil.example.com/api/media/a.jpg')).toBeNull()
    expect(gatewayMediaPath('//evil.example.com/api/media/a.jpg')).toBeNull()
    expect(gatewayMediaPath('/api/sessions')).toBeNull()
    expect(gatewayMediaPath('/api/media/../sessions')).toBeNull()
    expect(gatewayMediaPath('/api/media/%2e%2e/sessions')).toBeNull()
    expect(gatewayMediaPath(null)).toBeNull()
  })

  it('drops an absolute fileUrl from the event instead of fetching it', () => {
    const ev = parseWaAkgEvent(
      envelope('message.received', {
        key: { id: 'IMG2', remoteJid: '5511999998888@s.whatsapp.net', fromMe: false },
        from: '5511999998888@s.whatsapp.net',
        isGroup: false,
        chatType: 'PERSONAL',
        type: 'IMAGE',
        content: '',
        fileUrl: 'https://169.254.169.254/latest/meta-data/',
      }),
    )
    expect(ev.kind).toBe('inbound')
    if (ev.kind !== 'inbound') return
    expect(ev.mediaPath).toBeNull()
  })
})

describe('parseWaAkgEvent senderName', () => {
  it('is null without pushName so ingestion never clobbers a saved name with the phone', () => {
    const ev = parseWaAkgEvent(
      envelope('message.received', {
        key: { id: 'T9', remoteJid: '5511999998888@s.whatsapp.net', fromMe: false },
        from: '5511999998888@s.whatsapp.net',
        isGroup: false,
        chatType: 'PERSONAL',
        type: 'TEXT',
        content: 'oi',
      }),
    )
    expect(ev.kind).toBe('inbound')
    if (ev.kind !== 'inbound') return
    expect(ev.message.senderName).toBeNull()
  })
})
