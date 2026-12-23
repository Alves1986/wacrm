import { createHmac, timingSafeEqual } from 'node:crypto'
import type {
  NormalizedInboundMessage,
  NormalizedOutboundMessage,
} from '@/lib/whatsapp/inbound'

/**
 * WA-AKG gateway webhook contract (fork, reaplicado sobre o upstream).
 *
 * Confirmed against the WA-AKG source (src/lib/webhook.ts,
 * src/modules/whatsapp/store/index.ts), not invented:
 *
 *   Envelope: { event, sessionId, timestamp, data }
 *   Signature: header `X-Webhook-Signature: sha256=<hex>` —
 *     HMAC-SHA256(secret, rawBody), only sent when the webhook
 *     has a secret configured in the WA-AKG panel.
 *   message.received data: { key: { id, remoteJid, fromMe,
 *     participant }, pushName, messageTimestamp, from, receiver,
 *     sender, isGroup, chatType, type, content, fileUrl, caption,
 *     quoted } — JIDs normalised to @s.whatsapp.net (LID resolved
 *     gateway-side when possible); `from` = the other party in a
 *     DM, `receiver` = the gateway's own number. `fileUrl` is a
 *     RELATIVE path (/api/media/<file>) served by the gateway.
 *     `quoted` is null or { key: { id, ... }, type, content,
 *     caption, fileUrl }.
 *   message.sent data: same shape; `from` = own number,
 *     `receiver` = the other party, `sender` = "ME", and
 *     `timestamp` is epoch MILLISECONDS (message.received uses
 *     Baileys `messageTimestamp`, epoch seconds).
 *   message.status data: { keyId, remoteJid, status } with status
 *     in PENDING | SENT | DELIVERED | READ (Baileys 0–4, played
 *     collapses into READ).
 *   connection.update data: { status, qr } — NOTE: the current
 *     WA-AKG build defines onConnectionUpdate but never calls it,
 *     so this event does not actually fire today. Handled anyway
 *     so it starts working the day the gateway wires it up.
 *   type values: TEXT | IMAGE | VIDEO | AUDIO | DOCUMENT |
 *     STICKER | LOCATION | CONTACT | INTERACTIVE_RESPONSE |
 *     BUTTON_RESPONSE | LIST_RESPONSE | UNKNOWN. For media,
 *     `content` already carries the caption (or filename for
 *     documents); `caption` repeats it.
 */

export interface WaAkgEnvelope {
  event: string
  sessionId: string
  timestamp?: string
  data?: Record<string, unknown>
}

export type WaAkgEvent =
  | { kind: 'inbound'; message: NormalizedInboundMessage; mediaPath: string | null }
  | { kind: 'outbound'; message: NormalizedOutboundMessage; mediaPath: string | null }
  | { kind: 'status'; providerMessageId: string; status: string; statusAtIso: string | null }
  | { kind: 'connection'; status: string }
  | { kind: 'ignored'; reason: string }
  | { kind: 'invalid'; reason: string }

/**
 * Verify `X-Webhook-Signature: sha256=<hex>` over the raw body.
 * Constant-time compare; any malformed/missing header or empty
 * secret fails closed.
 */
export function verifyWaAkgSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) return false
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(signatureHeader.trim())
  if (!match) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const provided = Buffer.from(match[1], 'hex')
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/**
 * Phone digits from a personal JID. Returns null for anything
 * that isn't @s.whatsapp.net — groups (@g.us), status broadcast,
 * newsletters, and unresolved LIDs (@lid) have no usable phone.
 */
export function phoneFromJid(jid: unknown): string | null {
  if (typeof jid !== 'string') return null
  const m = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(jid.trim())
  return m ? m[1] : null
}

/** Baileys timestamps arrive as seconds (number, numeric string,
 *  or a Long-shaped { low, high }); message.sent uses ms. */
function toIsoTimestamp(raw: unknown, fallbackIso?: string): string {
  let seconds: number | null = null
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    seconds = raw > 1e12 ? raw / 1000 : raw
  } else if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const n = Number(raw)
    seconds = n > 1e12 ? n / 1000 : n
  } else if (raw && typeof raw === 'object') {
    const low = (raw as { low?: unknown }).low
    if (typeof low === 'number' && low > 0) seconds = low
  }
  if (seconds) return new Date(seconds * 1000).toISOString()
  if (fallbackIso && !Number.isNaN(Date.parse(fallbackIso))) {
    return new Date(fallbackIso).toISOString()
  }
  return new Date().toISOString()
}

const TYPE_MAP: Record<string, string> = {
  TEXT: 'text',
  IMAGE: 'image',
  VIDEO: 'video',
  AUDIO: 'audio',
  DOCUMENT: 'document',
  STICKER: 'sticker',
  LOCATION: 'location',
  CONTACT: 'text',
  INTERACTIVE_RESPONSE: 'interactive',
  BUTTON_RESPONSE: 'interactive',
  LIST_RESPONSE: 'interactive',
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker'])

/**
 * Map the shared message-shaped `data` of message.received /
 * message.sent onto content fields. Returns null when the event
 * carries nothing ingestible (UNKNOWN with no content/media —
 * protocol noise like receipts-as-messages).
 */
function mapContent(data: Record<string, unknown>): {
  rawType: string
  contentText: string | null
  interactiveReplyId: string | null
  fileUrl: string | null
} | null {
  const waType = asString(data.type).toUpperCase()
  const content = asString(data.content)
  const caption = asString(data.caption)
  const fileUrl = asString(data.fileUrl) || null
  const rawType = TYPE_MAP[waType]

  if (!rawType) {
    if (!content && !fileUrl) return null
    return {
      rawType: 'text',
      contentText: content || `[Unsupported message type: ${waType || 'UNKNOWN'}]`,
      interactiveReplyId: null,
      fileUrl,
    }
  }

  if (rawType === 'interactive') {
    // Gateway `content` is the selected option id (button/list/
    // native-flow), not a human title — store it as both, like
    // the Meta path falls back to the id when no title exists.
    return {
      rawType,
      contentText: content || null,
      interactiveReplyId: content || null,
      fileUrl: null,
    }
  }

  if (MEDIA_TYPES.has(rawType)) {
    return {
      rawType,
      contentText: caption || content || null,
      interactiveReplyId: null,
      fileUrl,
    }
  }

  return {
    rawType,
    contentText: content || caption || null,
    interactiveReplyId: null,
    fileUrl: null,
  }
}

function quotedMessageId(data: Record<string, unknown>): string | null {
  const quoted = asRecord(data.quoted)
  const key = asRecord(quoted.key)
  return asString(key.id) || null
}

/**
 * Validate the gateway-relative media `fileUrl`. Only a path under
 * `/api/media/` on the gateway itself is accepted — an absolute or
 * protocol-relative URL in the payload is rejected, so a forged or
 * compromised delivery can never make us fetch an arbitrary host
 * (SSRF) or leak the gateway API key to a third party. The route
 * resolves the returned path against the configured gateway origin.
 */
export function gatewayMediaPath(fileUrl: string | null): string | null {
  if (!fileUrl) return null
  if (!fileUrl.startsWith('/api/media/')) return null
  if (/[\\\u0000-\u001f\u007f]/.test(fileUrl)) return null // backslash / controls
  let decoded: string
  try {
    decoded = decodeURIComponent(fileUrl)
  } catch {
    return null
  }
  if (decoded.split('/').some((seg) => seg === '..' || seg === '.')) return null
  return fileUrl
}

const STATUS_MAP: Record<string, string> = {
  PENDING: 'sending',
  SENT: 'sent',
  DELIVERED: 'delivered',
  READ: 'read',
}

/**
 * Normalise one WA-AKG envelope. Pure — no I/O. Media stays a
 * validated gateway-relative path; the route downloads it into the
 * private `chat-media` bucket, so the stored media_url never points
 * at the gateway disk (nor at any URL the payload chose).
 */
export function parseWaAkgEvent(envelope: WaAkgEnvelope): WaAkgEvent {
  const data = asRecord(envelope.data)

  switch (envelope.event) {
    case 'message.received': {
      // Groups are out of the MVP: never create contact/conversation.
      if (data.isGroup === true || (data.chatType && data.chatType !== 'PERSONAL')) {
        return { kind: 'ignored', reason: `non-personal chat (${String(data.chatType ?? 'group')})` }
      }
      const key = asRecord(data.key)
      const messageId = asString(key.id)
      if (!messageId) return { kind: 'invalid', reason: 'message.received without key.id' }
      const senderPhone = phoneFromJid(data.from) ?? phoneFromJid(key.remoteJid)
      if (!senderPhone) {
        return { kind: 'ignored', reason: 'sender JID has no phone (unresolved LID or non-personal)' }
      }
      const mapped = mapContent(data)
      if (!mapped) return { kind: 'ignored', reason: 'empty/unknown message content' }
      return {
        kind: 'inbound',
        mediaPath: gatewayMediaPath(mapped.fileUrl),
        message: {
          messageId,
          senderPhone,
          // Null when the gateway sent no pushName: ingestion must
          // not treat the phone number as a profile name (it would
          // clobber a saved contact name — keep-saved-contact-names).
          senderName: asString(data.pushName) || null,
          rawType: mapped.rawType,
          contentText: mapped.contentText,
          // Filled in by the route after the Storage transfer;
          // null until then so a failed download still ingests.
          mediaUrl: null,
          mediaType: null,
          interactiveReplyId: mapped.interactiveReplyId,
          replyToMessageId: quotedMessageId(data),
          timestampIso: toIsoTimestamp(data.messageTimestamp, envelope.timestamp),
        },
      }
    }

    case 'message.sent': {
      if (data.isGroup === true || (data.chatType && data.chatType !== 'PERSONAL')) {
        return { kind: 'ignored', reason: `non-personal chat (${String(data.chatType ?? 'group')})` }
      }
      const key = asRecord(data.key)
      const messageId = asString(key.id)
      if (!messageId) return { kind: 'invalid', reason: 'message.sent without key.id' }
      const receiverPhone = phoneFromJid(data.receiver) ?? phoneFromJid(key.remoteJid)
      if (!receiverPhone) {
        return { kind: 'ignored', reason: 'receiver JID has no phone (unresolved LID or non-personal)' }
      }
      const mapped = mapContent(data)
      if (!mapped) return { kind: 'ignored', reason: 'empty/unknown message content' }
      return {
        kind: 'outbound',
        mediaPath: gatewayMediaPath(mapped.fileUrl),
        message: {
          messageId,
          receiverPhone,
          rawType: mapped.rawType,
          contentText: mapped.contentText,
          mediaUrl: null,
          mediaType: null,
          replyToMessageId: quotedMessageId(data),
          timestampIso: toIsoTimestamp(data.timestamp, envelope.timestamp),
        },
      }
    }

    case 'message.status': {
      const providerMessageId = asString(data.keyId)
      const status = STATUS_MAP[asString(data.status).toUpperCase()]
      if (!providerMessageId || !status) {
        return { kind: 'invalid', reason: 'message.status without keyId/known status' }
      }
      return {
        kind: 'status',
        providerMessageId,
        status,
        statusAtIso:
          envelope.timestamp && !Number.isNaN(Date.parse(envelope.timestamp))
            ? new Date(envelope.timestamp).toISOString()
            : null,
      }
    }

    case 'connection.update': {
      const status = asString(data.status)
      if (!status) return { kind: 'invalid', reason: 'connection.update without status' }
      return { kind: 'connection', status }
    }

    case 'test':
      return { kind: 'ignored', reason: 'gateway test event' }

    default:
      return { kind: 'ignored', reason: `unhandled event ${envelope.event}` }
  }
}
