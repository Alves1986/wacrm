/**
 * WA-AKG gateway provider (QR/Baileys).
 *
 * Implements the WhatsAppProvider interface against a WA-AKG
 * instance (contract confirmed in the gateway source,
 * docs/API-QUICK-REFERENCE.md + src/app/api/messages/...):
 *
 *   POST {gateway}/api/messages/{sessionId}/{jid}/send
 *     JSON { message, quotedMessageId? }, header X-API-Key.
 *     200 { status: true, data: <Baileys WAMessage> } — the sent
 *     message id is data.key.id, the same id message.status and
 *     the message.sent echo carry, so inbound dedupe/status keep
 *     matching what we persist here.
 *   POST {gateway}/api/messages/{sessionId}/{jid}/media
 *     multipart file + type + caption (no URL form, no quoted
 *     support), same response envelope.
 *   POST {gateway}/api/messages/{sessionId}/{jid}/{messageId}/react
 *     JSON { emoji } ('' removes). Response carries NO new message
 *     id, so sendReaction returns the target id; call sites ignore
 *     the reaction result id today.
 *
 * Errors come back as { status: false, message, error } with
 * 401 (bad key), 403 (key can't access the session), 503
 * ("Session not ready", react route) or 500 ("WhatsApp session is
 * disconnected or not found", send/media). Every failure throws —
 * a send is only reported once the gateway confirmed it and
 * returned the message id. No false success.
 *
 * Templates and interactive buttons/lists have no QR equivalent
 * and throw a typed unsupported error instead of faking a send.
 *
 * Upstream adaptations (rebase onto ArnasDon/wacrm):
 *   - Media links may point at the now-PRIVATE storage buckets
 *     (migration 069): the link is resolved through
 *     `resolveMetaMediaLink` (account-ownership check + signed URL)
 *     exactly like the Meta path, never fetched raw.
 *   - The media download is SSRF-guarded (`isDeliverableUrl` +
 *     `pinnedFetch`, redirects not followed, 25 MB response cap),
 *     mirroring template-header-handle.ts — the link can be
 *     caller-supplied via the public API, and on QR *we* fetch it
 *     server-side where Meta used to.
 *   - Gateway JSON responses are size-capped before parsing
 *     (upstream response-size-limit hardening).
 */

import type { MediaKind, MetaSendResult } from '@/lib/whatsapp/meta-api';
import { resolveMetaMediaLink } from '@/lib/storage/media-access';
import { isDeliverableUrl } from '@/lib/webhooks/ssrf';
import {
  pinnedFetch,
  ResponseTooLargeError,
} from '@/lib/webhooks/pinned-fetch';
import { normalizeGatewayUrl } from '../gateway';
import { isValidE164, sanitizePhoneForMeta } from '../phone-utils';
import { isBusinessScopedUserId } from '../wa-identity';
import type {
  ProviderSendMediaArgs,
  ProviderSendReactionArgs,
  ProviderSendTextArgs,
  WhatsAppProvider,
} from '../provider';

export class UnsupportedOnQrProviderError extends Error {
  constructor(feature: string) {
    super(
      `${feature} is not supported on the QR (WA-AKG) provider. ` +
        'Use the official Meta API provider for this, or send plain text/media instead.'
    );
    this.name = 'UnsupportedOnQrProviderError';
  }
}

export interface DownloadedMedia {
  buffer: ArrayBuffer;
  mime: string;
  filename: string;
}

export interface WaAkgProviderConfig {
  gatewayUrl: string;
  gatewaySessionId: string;
  /** Plaintext gateway API key (decrypted by the resolver). */
  gatewayApiKey: string;
  /** Gateway calls; injectable for tests. */
  fetchFn?: typeof fetch;
  /**
   * Media download override; injectable for tests. The default
   * resolves private-bucket links to signed URLs and downloads
   * through the SSRF guard with the 25 MB cap.
   */
  downloadMediaFn?: (args: ProviderSendMediaArgs) => Promise<DownloadedMedia>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** Gateway materialises media with a 25 MB cap; mirror it here. */
export const MAX_QR_MEDIA_BYTES = 25 * 1024 * 1024;
/** Gateway envelopes are small; anything bigger is not our gateway. */
const MAX_GATEWAY_RESPONSE_BYTES = 1024 * 1024;

const MIME_FALLBACK: Record<MediaKind, string> = {
  image: 'image/jpeg',
  video: 'video/mp4',
  audio: 'audio/ogg',
  document: 'application/octet-stream',
};

function jidFor(to: string): string {
  // A business-scoped user ID (Meta username contacts, issue #519)
  // is not a phone number: sanitizing "US.1349…" to digits would
  // silently address a different WhatsApp account. QR sends need a
  // real phone number to form the JID.
  if (isBusinessScopedUserId(to)) {
    throw new Error(
      'This contact has no phone number (WhatsApp username only), so ' +
        'the QR (WA-AKG) provider cannot message them. Use the ' +
        'official Meta API provider for this contact.'
    );
  }
  const digits = sanitizePhoneForMeta(to);
  if (!isValidE164(digits)) {
    throw new Error(`Invalid recipient phone number: ${to}`);
  }
  return `${digits}@s.whatsapp.net`;
}

interface GatewayEnvelope {
  status?: boolean;
  success?: boolean;
  message?: string;
  error?: string;
  data?: { key?: { id?: string } };
}

async function downloadMediaDefault(
  args: ProviderSendMediaArgs,
  timeoutMs: number
): Promise<DownloadedMedia> {
  // Private buckets (migration 069): a stored `/api/media/...` proxy
  // path or legacy public URL becomes a short-lived signed URL after
  // the account-ownership check; external links pass through.
  const link = await resolveMetaMediaLink(args.link!, args.accountId);
  if (!(await isDeliverableUrl(link))) {
    throw new Error(
      'Could not download the media file to send via the gateway. Message was not sent.'
    );
  }

  let mediaRes: Response;
  try {
    mediaRes = await pinnedFetch(
      link,
      {
        // Do NOT follow redirects — a public URL could 3xx-bounce to
        // an internal address, defeating the guard above.
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      },
      { maxResponseBytes: MAX_QR_MEDIA_BYTES }
    );
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      throw new Error(
        'Media file is larger than 25 MB, the gateway limit. Message was not sent.'
      );
    }
    throw new Error(
      'Could not download the media file to send via the gateway. Message was not sent.'
    );
  }
  if (!mediaRes.ok) {
    throw new Error(
      `Could not download the media file to send via the gateway (HTTP ${mediaRes.status}). Message was not sent.`
    );
  }
  const declared = Number(mediaRes.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_QR_MEDIA_BYTES) {
    throw new Error(
      'Media file is larger than 25 MB, the gateway limit. Message was not sent.'
    );
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await mediaRes.arrayBuffer();
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      throw new Error(
        'Media file is larger than 25 MB, the gateway limit. Message was not sent.'
      );
    }
    throw new Error(
      'Could not download the media file to send via the gateway. Message was not sent.'
    );
  }
  if (buffer.byteLength > MAX_QR_MEDIA_BYTES) {
    throw new Error(
      'Media file is larger than 25 MB, the gateway limit. Message was not sent.'
    );
  }
  const mime =
    mediaRes.headers.get('content-type')?.split(';')[0].trim() ||
    MIME_FALLBACK[args.kind];
  const filename =
    args.filename ||
    decodeURIComponent(
      new URL(link).pathname.split('/').filter(Boolean).pop() || 'file'
    );
  return { buffer, mime, filename };
}

export function createWaAkgProvider(
  config: WaAkgProviderConfig
): WhatsAppProvider {
  const gatewayUrl = normalizeGatewayUrl(config.gatewayUrl);
  if (!gatewayUrl) {
    throw new Error(
      'QR provider is not configured: gateway_url is missing or invalid. ' +
        'Set it in Settings → WhatsApp.'
    );
  }
  if (!config.gatewaySessionId?.trim()) {
    throw new Error(
      'QR provider is not configured: gateway_session_id is missing. ' +
        'Set it in Settings → WhatsApp.'
    );
  }
  if (!config.gatewayApiKey) {
    throw new Error(
      'QR provider is not configured: gateway_api_key is missing. ' +
        'Set it in Settings → WhatsApp.'
    );
  }
  const sessionId = config.gatewaySessionId.trim();
  const fetchFn = config.fetchFn ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const downloadMedia =
    config.downloadMediaFn ??
    ((args: ProviderSendMediaArgs) => downloadMediaDefault(args, timeoutMs));

  async function gatewayPost(
    path: string,
    init: { json?: unknown; form?: FormData }
  ): Promise<GatewayEnvelope> {
    let res: Response;
    try {
      res = await fetchFn(`${gatewayUrl}${path}`, {
        method: 'POST',
        headers: {
          'X-API-Key': config.gatewayApiKey,
          ...(init.json !== undefined
            ? { 'Content-Type': 'application/json' }
            : {}),
        },
        body: init.form ?? JSON.stringify(init.json ?? {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut =
        err instanceof Error &&
        (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new Error(
        timedOut
          ? `WhatsApp gateway did not respond within ${Math.round(timeoutMs / 1000)}s. Message was not sent — check the gateway and try again.`
          : 'Could not reach the WhatsApp gateway. Message was not sent — check the gateway URL and that the gateway is running.'
      );
    }

    let payload: GatewayEnvelope = {};
    try {
      const text = await res.text();
      if (text.length <= MAX_GATEWAY_RESPONSE_BYTES) {
        payload = JSON.parse(text) as GatewayEnvelope;
      }
    } catch {
      // Non-JSON body — fall through to the status-based messages.
    }
    const gatewayMessage = payload.error || payload.message;

    if (res.status === 401) {
      throw new Error(
        'WhatsApp gateway rejected the API key. Message was not sent — check the gateway API key in Settings → WhatsApp.'
      );
    }
    if (res.status === 403) {
      throw new Error(
        `WhatsApp gateway API key cannot access session "${sessionId}". Message was not sent — check the session id and key owner in the WA-AKG panel.`
      );
    }
    if (
      res.status === 503 ||
      (gatewayMessage &&
        /session is disconnected|session not ready|not found/i.test(
          gatewayMessage
        ))
    ) {
      throw new Error(
        `WhatsApp session "${sessionId}" is disconnected on the gateway. Message was not sent — reconnect it (scan the QR code) in the WA-AKG panel.`
      );
    }
    if (!res.ok || payload.status === false) {
      throw new Error(
        `WhatsApp gateway error (HTTP ${res.status})${gatewayMessage ? `: ${gatewayMessage}` : ''}. Message was not sent.`
      );
    }
    return payload;
  }

  function messageIdFrom(payload: GatewayEnvelope): MetaSendResult {
    const id = payload.data?.key?.id;
    if (!id) {
      // The gateway answered 200 without the Baileys message key.
      // Without the id we can't match message.status / the sent
      // echo, and reporting success would risk a duplicate when
      // the echo lands — fail loudly instead.
      throw new Error(
        'WhatsApp gateway confirmed the send but returned no message id. ' +
          'The message may have been delivered; check the conversation before resending.'
      );
    }
    return { messageId: id };
  }

  const messagesPath = (to: string) =>
    `/api/messages/${encodeURIComponent(sessionId)}/${encodeURIComponent(jidFor(to))}`;

  return {
    name: 'wa_akg',

    async sendText(args: ProviderSendTextArgs): Promise<MetaSendResult> {
      const payload = await gatewayPost(`${messagesPath(args.to)}/send`, {
        json: {
          // The gateway forwards `message` straight to Baileys'
          // sendMessage, which expects a payload object — a bare
          // string crashes it ("Cannot use 'in' operator to search
          // for 'image' in <text>", HTTP 500 from the gateway).
          message: { text: args.text },
          ...(args.contextMessageId
            ? { quotedMessageId: args.contextMessageId }
            : {}),
        },
      });
      return messageIdFrom(payload);
    },

    async sendMedia(args: ProviderSendMediaArgs): Promise<MetaSendResult> {
      if (!args.link) throw new Error('sendMedia requires a link.');
      if (args.contextMessageId) {
        // The gateway /media route has no quoted-reply support.
        // Send the media without the quote rather than dropping
        // the message; text replies keep full quoting via /send.
        console.warn(
          '[wa-akg] media reply quote not supported by gateway; sending without context'
        );
      }

      const { buffer, mime, filename } = await downloadMedia(args);
      if (buffer.byteLength > MAX_QR_MEDIA_BYTES) {
        throw new Error(
          'Media file is larger than 25 MB, the gateway limit. Message was not sent.'
        );
      }

      const form = new FormData();
      form.append('file', new Blob([buffer], { type: mime }), filename);
      form.append('type', args.kind);
      if (args.caption && args.kind !== 'audio') {
        form.append('caption', args.caption);
      }

      const payload = await gatewayPost(`${messagesPath(args.to)}/media`, {
        form,
      });
      return messageIdFrom(payload);
    },

    async sendReaction(
      args: ProviderSendReactionArgs
    ): Promise<MetaSendResult> {
      await gatewayPost(
        `${messagesPath(args.to)}/${encodeURIComponent(args.targetMessageId)}/react`,
        { json: { emoji: args.emoji } }
      );
      // Gateway returns no id for reactions; the target id is the
      // only stable identifier and call sites ignore this value.
      return { messageId: args.targetMessageId };
    },

    async sendTemplate(): Promise<MetaSendResult> {
      throw new UnsupportedOnQrProviderError('Template messages');
    },

    async sendInteractiveButtons(): Promise<MetaSendResult> {
      throw new UnsupportedOnQrProviderError('Interactive button messages');
    },

    async sendInteractiveList(): Promise<MetaSendResult> {
      throw new UnsupportedOnQrProviderError('Interactive list messages');
    },
  };
}
