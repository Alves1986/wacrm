import { NextResponse, after } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { decrypt } from '@/lib/whatsapp/encryption'
import { readCappedBody } from '@/lib/whatsapp/webhook-body'
import {
  ingestInboundMessage,
  ingestOutboundMessage,
  type IngestContext,
} from '@/lib/whatsapp/inbound'
import {
  parseWaAkgEvent,
  verifyWaAkgSignature,
  type WaAkgEnvelope,
  type WaAkgEvent,
} from '@/lib/whatsapp/wa-akg-webhook'
import { transferGatewayMedia } from '@/lib/whatsapp/wa-akg-media'
import { applyMessageStatus } from '@/lib/whatsapp/message-status-sync'
import { applyBroadcastRecipientStatus } from '@/lib/whatsapp/broadcast-recipient-webhook'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'

/**
 * POST /api/whatsapp/wa-akg/webhook
 *
 * Receives WA-AKG gateway events (QR/Baileys) and feeds the QR
 * ingestion pipeline (`src/lib/whatsapp/inbound.ts`), which mirrors
 * the Meta webhook's semantics on the upstream's shared helpers.
 * Envelope/signature contract: `src/lib/whatsapp/wa-akg-webhook.ts`.
 *
 * Account resolution: envelope.sessionId → whatsapp_config rows with
 * provider='wa_akg' and that gateway_session_id. The HMAC signature
 * (X-Webhook-Signature: sha256=<hex>, secret stored encrypted in
 * gateway_webhook_secret, migration 028) both authenticates the
 * delivery and disambiguates if two accounts ever claim the same
 * sessionId.
 *
 * Failure posture: unknown session, missing/undecryptable secret and
 * bad signature all return the same generic 401 — the endpoint must
 * not become an oracle for which sessionIds exist. A config without
 * a webhook secret rejects everything (never accept unsigned
 * deliveries).
 *
 * Timing: signature check is synchronous; everything heavy (media
 * transfer, ingestion, flow/automation/AI dispatch) runs in
 * `after()`, the upstream Meta webhook's pattern, so the gateway
 * gets its ack fast while the runtime still guarantees completion.
 */

// The `after()` callback runs within this route's max duration;
// media transfer + dispatch fan-out need headroom (same as the Meta
// webhook route).
export const maxDuration = 60

interface GatewayConfigRow {
  id: string
  account_id: string
  user_id: string
  gateway_url: string | null
  gateway_session_id: string | null
  gateway_api_key: string | null
  gateway_webhook_secret: string | null
}

export async function POST(request: Request) {
  // Read the raw body (size-capped, upstream webhook-body) so the
  // HMAC verifies the exact bytes the gateway signed.
  const rawBody = await readCappedBody(request)
  if (rawBody === null) {
    console.warn('[wa-akg webhook] rejected oversized payload')
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
  }

  let envelope: WaAkgEnvelope
  try {
    envelope = JSON.parse(rawBody) as WaAkgEnvelope
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  if (
    !envelope ||
    typeof envelope.event !== 'string' ||
    typeof envelope.sessionId !== 'string'
  ) {
    return NextResponse.json({ error: 'Invalid payload' }, { status: 400 })
  }

  const admin = supabaseAdmin()
  const { data: configs, error: configError } = await admin
    .from('whatsapp_config')
    .select(
      'id, account_id, user_id, gateway_url, gateway_session_id, gateway_api_key, gateway_webhook_secret',
    )
    .eq('provider', 'wa_akg')
    .eq('gateway_session_id', envelope.sessionId)

  if (configError) {
    console.error('[wa-akg webhook] config lookup failed:', configError.message)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }

  const signature = request.headers.get('x-webhook-signature')
  let config: GatewayConfigRow | null = null
  for (const row of (configs ?? []) as GatewayConfigRow[]) {
    if (!row.gateway_webhook_secret) continue
    let secret: string
    try {
      secret = decrypt(row.gateway_webhook_secret)
    } catch {
      console.error(
        '[wa-akg webhook] stored webhook secret cannot be decrypted for config',
        row.id,
      )
      continue
    }
    if (verifyWaAkgSignature(rawBody, signature, secret)) {
      config = row
      break
    }
  }

  if (!config) {
    // Unknown session, no secret configured, or bad signature —
    // indistinguishable on purpose.
    console.warn(
      '[wa-akg webhook] rejected delivery (unknown session, missing secret, or invalid signature) event=',
      envelope.event,
    )
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const event = parseWaAkgEvent(envelope)
  const matchedConfig = config

  after(async () => {
    try {
      await processEvent(admin, matchedConfig, envelope.event, event)
    } catch (err) {
      // The ack already went out; the gateway does not retry. Log
      // with the event name for diagnosis.
      console.error(`[wa-akg webhook] processing ${envelope.event} failed:`, err)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

async function processEvent(
  admin: SupabaseClient,
  config: GatewayConfigRow,
  eventName: string,
  event: WaAkgEvent,
) {
  const ctx: IngestContext = {
    accountId: config.account_id,
    configOwnerUserId: config.user_id,
  }

  switch (event.kind) {
    case 'inbound': {
      // Media first (best-effort): the message row is inserted with
      // its final private media_url, and a failed transfer simply
      // ingests without media — it never drops the message.
      const media = event.mediaPath
        ? await transferMedia(admin, config, event.mediaPath, event.message.messageId)
        : null
      await ingestInboundMessage(admin, ctx, {
        ...event.message,
        mediaUrl: media?.mediaUrl ?? null,
        mediaType: media?.mediaType ?? null,
      })
      break
    }

    case 'outbound': {
      const media = event.mediaPath
        ? await transferMedia(admin, config, event.mediaPath, event.message.messageId)
        : null
      await ingestOutboundMessage(admin, ctx, {
        ...event.message,
        mediaUrl: media?.mediaUrl ?? null,
        mediaType: media?.mediaType ?? null,
      })
      break
    }

    case 'status': {
      // Forward-only and account-scoped (upstream message-status-sync);
      // a status that beats its message row is parked and applied
      // when the echo lands (ingestOutboundMessage).
      const advanced = await applyMessageStatus(admin, config.account_id, {
        wamid: event.providerMessageId,
        status: event.status,
        failure: null,
        statusAt: event.statusAtIso,
      })

      // Mirror onto broadcast_recipients for parity with the Meta
      // route (a contact may sit on a recipient row from a Meta era;
      // QR accounts themselves never broadcast).
      await applyBroadcastRecipientStatus(admin, config.account_id, {
        whatsappMessageId: event.providerMessageId,
        status: event.status,
        occurredAt: event.statusAtIso ?? new Date().toISOString(),
        failure: null,
      })

      for (const row of advanced) {
        await dispatchWebhookEvent(
          admin,
          config.account_id,
          'message.status_updated',
          {
            whatsapp_message_id: event.providerMessageId,
            conversation_id: row.conversation_id,
            status: event.status,
          },
        )
      }
      break
    }

    case 'connection': {
      const connected = event.status === 'CONNECTED'
      const { error } = await admin
        .from('whatsapp_config')
        .update({
          status: connected ? 'connected' : 'disconnected',
          connected_at: connected ? new Date().toISOString() : null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', config.id)
      if (error) {
        console.error(
          '[wa-akg webhook] connection status update failed:',
          error.message,
        )
      }
      break
    }

    case 'ignored':
      // Groups, status/newsletter, unresolved LIDs, test events:
      // acknowledged, never ingested.
      console.info(`[wa-akg webhook] ignored ${eventName}: ${event.reason}`)
      break

    case 'invalid':
      console.warn(`[wa-akg webhook] invalid ${eventName}: ${event.reason}`)
      break
  }
}

async function transferMedia(
  admin: SupabaseClient,
  config: GatewayConfigRow,
  mediaPath: string,
  providerMessageId: string,
) {
  let apiKey: string | null = null
  if (config.gateway_api_key) {
    try {
      apiKey = decrypt(config.gateway_api_key)
    } catch {
      console.warn(
        '[wa-akg webhook] gateway API key undecryptable; media download will likely 401',
      )
    }
  }
  return transferGatewayMedia({
    storage: admin.storage,
    accountId: config.account_id,
    gatewayUrl: config.gateway_url,
    gatewayApiKey: apiKey,
    mediaPath,
    providerMessageId,
  })
}
