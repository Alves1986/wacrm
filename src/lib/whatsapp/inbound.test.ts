import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const h = vi.hoisted(() => ({
  dispatchInboundToFlows: vi.fn(async () => ({ consumed: false })),
  resumeAwaitingReply: vi.fn(async () => false),
  runAutomationsForTrigger: vi.fn(async () => {}),
  dispatchInboundToAiReply: vi.fn(async () => {}),
  dispatchWebhookEvent: vi.fn(async () => {}),
}))

vi.mock('@/lib/flows/engine', () => ({
  dispatchInboundToFlows: h.dispatchInboundToFlows,
}))
vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
  resumeAwaitingReply: h.resumeAwaitingReply,
}))
vi.mock('@/lib/ai/auto-reply', () => ({
  dispatchInboundToAiReply: h.dispatchInboundToAiReply,
}))
vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: h.dispatchWebhookEvent,
}))

import {
  ingestInboundMessage,
  ingestOutboundMessage,
  mapContentType,
  type NormalizedInboundMessage,
} from './inbound'

beforeEach(() => {
  vi.clearAllMocks()
  h.dispatchInboundToFlows.mockResolvedValue({ consumed: false })
  h.resumeAwaitingReply.mockResolvedValue(false)
})

describe('mapContentType', () => {
  it('passes allowed types through and maps sticker/unknown', () => {
    expect(mapContentType('text')).toBe('text')
    expect(mapContentType('interactive')).toBe('interactive')
    expect(mapContentType('sticker')).toBe('image')
    expect(mapContentType('whatever')).toBe('text')
  })
})

/**
 * Minimal chainable Supabase fake. `handler(table, op, filters, row)`
 * returns the { data, error } the query resolves to. Records writes
 * and rpc calls so tests can assert idempotency (no bump/dispatch
 * on redelivery).
 */
function fakeAdmin(
  handler: (
    table: string,
    op: string,
    filters: Record<string, unknown>,
    row?: unknown,
  ) => { data?: unknown; error?: unknown },
) {
  const writes: { table: string; op: string; row?: unknown; options?: unknown }[] = []
  const rpcCalls: { name: string; args: unknown }[] = []
  const from = (table: string) => {
    const state = {
      op: 'select',
      filters: {} as Record<string, unknown>,
      row: undefined as unknown,
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const builder: any = {
      select: () => builder,
      insert: (row: unknown) => {
        state.op = 'insert'
        state.row = row
        writes.push({ table, op: 'insert', row })
        return builder
      },
      update: (row: unknown) => {
        state.op = 'update'
        state.row = row
        writes.push({ table, op: 'update', row })
        return builder
      },
      upsert: (row: unknown, options?: unknown) => {
        state.op = 'upsert'
        state.row = row
        writes.push({ table, op: 'upsert', row, options })
        return builder
      },
      delete: () => {
        state.op = 'delete'
        return builder
      },
      eq: (col: string, val: unknown) => {
        state.filters[col] = val
        return builder
      },
      in: (col: string, val: unknown) => {
        state.filters[col] = val
        return builder
      },
      is: (col: string, val: unknown) => {
        state.filters[col] = val
        return builder
      },
      order: () => builder,
      limit: () => builder,
      single: async () => handler(table, state.op, state.filters, state.row),
      maybeSingle: async () => handler(table, state.op, state.filters, state.row),
      then: (resolve: (v: unknown) => void) =>
        resolve(handler(table, state.op, state.filters, state.row)),
    }
    return builder
  }
  const rpc = async (name: string, args: unknown) => {
    rpcCalls.push({ name, args })
    return { data: null, error: null }
  }
  return { admin: { from, rpc } as unknown as SupabaseClient, writes, rpcCalls }
}

const ctx = { accountId: 'acct-1', configOwnerUserId: 'user-1' }
const conversation = {
  id: 'conv-1',
  unread_count: 0,
  status: 'open',
  first_inbound_at: '2026-01-01T00:00:00.000Z',
}

function inboundMsg(over: Partial<NormalizedInboundMessage> = {}): NormalizedInboundMessage {
  return {
    messageId: 'ABC123',
    senderPhone: '5511999998888',
    senderName: 'Ana',
    rawType: 'text',
    contentText: 'oi',
    mediaUrl: null,
    mediaType: null,
    timestampIso: '2026-12-23T12:00:00.000Z',
    ...over,
  }
}

describe('ingestInboundMessage idempotency (migration 039 upsert)', () => {
  it('redelivery (upsert conflicts, no row back) does not bump or dispatch again', async () => {
    const contact = { id: 'contact-1', phone: '5511999998888', name: 'Ana' }
    const { admin, writes, rpcCalls } = fakeAdmin((table, op) => {
      if (table === 'contacts') return { data: [contact], error: null }
      if (table === 'conversations') return { data: [conversation], error: null }
      if (table === 'messages' && op === 'upsert') return { data: [], error: null }
      return { data: null, error: null }
    })

    const result = await ingestInboundMessage(admin, ctx, inboundMsg())

    expect(result.outcome).toBe('duplicate')
    expect(rpcCalls).toHaveLength(0)
    expect(h.dispatchInboundToFlows).not.toHaveBeenCalled()
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    expect(h.dispatchWebhookEvent).not.toHaveBeenCalled()
    const upserts = writes.filter((w) => w.table === 'messages')
    expect(upserts).toHaveLength(1)
    expect(upserts[0].options).toEqual({
      onConflict: 'conversation_id,message_id',
      ignoreDuplicates: true,
    })
  })

  it('first delivery inserts, bumps atomically and dispatches', async () => {
    const contact = { id: 'contact-1', phone: '5511999998888', name: 'Ana' }
    const { admin, writes, rpcCalls } = fakeAdmin((table, op) => {
      if (table === 'contacts') return { data: [contact], error: null }
      if (table === 'conversations' && op === 'select')
        return { data: [conversation], error: null }
      if (table === 'messages' && op === 'upsert')
        return { data: [{ id: 'msg-2' }], error: null }
      if (table === 'broadcast_recipients') return { data: [], error: null }
      return { data: null, error: null }
    })

    const result = await ingestInboundMessage(
      admin,
      ctx,
      inboundMsg({ messageId: 'ABC124', contentText: 'oi de novo' }),
    )

    expect(result.outcome).toBe('inserted')
    expect(result.messageRowId).toBe('msg-2')
    const upserts = writes.filter((w) => w.table === 'messages' && w.op === 'upsert')
    expect(upserts).toHaveLength(1)
    expect(upserts[0].row).toMatchObject({
      conversation_id: 'conv-1',
      sender_type: 'customer',
      message_id: 'ABC124',
      status: 'delivered',
    })
    expect(rpcCalls).toEqual([
      {
        name: 'bump_conversation_on_inbound',
        args: { p_conversation_id: 'conv-1', p_last_message_text: 'oi de novo' },
      },
    ])
    expect(h.dispatchInboundToFlows).toHaveBeenCalledTimes(1)
    const triggers = (
      h.runAutomationsForTrigger.mock.calls as unknown as [{ triggerType: string }][]
    ).map((c) => c[0].triggerType)
    expect(triggers).toEqual(['new_message_received', 'keyword_match'])
    expect(h.dispatchWebhookEvent).toHaveBeenCalledWith(
      admin,
      'acct-1',
      'message.received',
      expect.objectContaining({ whatsapp_message_id: 'ABC124' }),
    )
  })
})

describe('ingestInboundMessage keep-saved-contact-names', () => {
  it('pushName never overwrites a saved name', async () => {
    const contact = { id: 'contact-1', phone: '5511999998888', name: 'Ana (cliente VIP)' }
    const { admin, writes } = fakeAdmin((table, op) => {
      if (table === 'contacts') return { data: [contact], error: null }
      if (table === 'conversations') return { data: [conversation], error: null }
      if (table === 'messages' && op === 'upsert')
        return { data: [{ id: 'msg-3' }], error: null }
      if (table === 'broadcast_recipients') return { data: [], error: null }
      return { data: null, error: null }
    })

    await ingestInboundMessage(admin, ctx, inboundMsg({ senderName: 'Ana Silva' }))

    expect(writes.filter((w) => w.table === 'contacts')).toHaveLength(0)
  })

  it('pushName replaces a placeholder (phone-number) name', async () => {
    const contact = { id: 'contact-1', phone: '5511999998888', name: '5511999998888' }
    const { admin, writes } = fakeAdmin((table, op) => {
      if (table === 'contacts' && op === 'select') return { data: [contact], error: null }
      if (table === 'contacts' && op === 'update')
        return { data: { ...contact, name: 'Ana' }, error: null }
      if (table === 'conversations') return { data: [conversation], error: null }
      if (table === 'messages' && op === 'upsert')
        return { data: [{ id: 'msg-4' }], error: null }
      if (table === 'broadcast_recipients') return { data: [], error: null }
      return { data: null, error: null }
    })

    await ingestInboundMessage(admin, ctx, inboundMsg({ senderName: 'Ana' }))

    const updates = writes.filter((w) => w.table === 'contacts' && w.op === 'update')
    expect(updates).toHaveLength(1)
    expect(updates[0].row).toMatchObject({ name: 'Ana' })
  })

  it('missing pushName (null) leaves the contact untouched', async () => {
    const contact = { id: 'contact-1', phone: '5511999998888', name: '5511999998888' }
    const { admin, writes } = fakeAdmin((table, op) => {
      if (table === 'contacts') return { data: [contact], error: null }
      if (table === 'conversations') return { data: [conversation], error: null }
      if (table === 'messages' && op === 'upsert')
        return { data: [{ id: 'msg-5' }], error: null }
      if (table === 'broadcast_recipients') return { data: [], error: null }
      return { data: null, error: null }
    })

    await ingestInboundMessage(admin, ctx, inboundMsg({ senderName: null }))

    expect(writes.filter((w) => w.table === 'contacts')).toHaveLength(0)
  })
})

describe('ingestOutboundMessage echo dedupe', () => {
  const outbound = {
    messageId: 'OUT1',
    receiverPhone: '5511999998888',
    rawType: 'text',
    contentText: 'já gravada',
    mediaUrl: null,
    mediaType: null,
    timestampIso: '2026-12-23T12:00:00.000Z',
  }

  it('echo of an already-stored message does not double-insert or bump', async () => {
    const contact = { id: 'contact-1', phone: '5511999998888', name: 'Ana' }
    const { admin, writes } = fakeAdmin((table, op) => {
      if (table === 'contacts') return { data: [contact], error: null }
      if (table === 'conversations') return { data: [conversation], error: null }
      if (table === 'messages' && op === 'upsert') return { data: [], error: null }
      return { data: null, error: null }
    })

    const result = await ingestOutboundMessage(admin, ctx, outbound)

    expect(result.outcome).toBe('duplicate')
    expect(writes.filter((w) => w.table === 'conversations')).toHaveLength(0)
  })

  it('new echo inserts as agent/sent and applies parked statuses', async () => {
    const contact = { id: 'contact-1', phone: '5511999998888', name: 'Ana' }
    const { admin, writes } = fakeAdmin((table, op) => {
      if (table === 'contacts') return { data: [contact], error: null }
      if (table === 'conversations' && op === 'select')
        return { data: [conversation], error: null }
      if (table === 'messages' && op === 'upsert')
        return { data: [{ id: 'msg-9' }], error: null }
      // applyPendingMessageStatuses: no parked rows
      if (table === 'pending_message_statuses') return { data: [], error: null }
      return { data: null, error: null }
    })

    const result = await ingestOutboundMessage(admin, ctx, outbound)

    expect(result.outcome).toBe('inserted')
    const upserts = writes.filter((w) => w.table === 'messages' && w.op === 'upsert')
    expect(upserts[0].row).toMatchObject({
      sender_type: 'agent',
      sender_id: 'user-1',
      status: 'sent',
      message_id: 'OUT1',
    })
  })
})
