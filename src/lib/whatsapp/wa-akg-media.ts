import { buildMediaPath, MEDIA_MAX_BYTES } from '@/lib/storage/upload-media'
import { mediaProxyUrl } from '@/lib/storage/media-ref'
import { MIRROR_BUCKET, normalizeMimeType, type MirrorStorage } from './mirror-inbound-media'
import { extensionForMime } from '@/lib/media/filename'
import { gatewayMediaPath } from './wa-akg-webhook'

/**
 * Gateway media transfer for the WA-AKG (QR) provider.
 *
 * The gateway serves received/sent media from its own disk at a
 * relative `/api/media/<file>` path, authenticated with the gateway
 * API key. We download the bytes server-side and re-host them in the
 * PRIVATE `chat-media` bucket (migration 069), returning the
 * authorised proxy URL (`/api/media/chat-media/account-<id>/...`)
 * that `messages.media_url` stores — never a public Storage URL and
 * never a pointer at the gateway disk. This is the QR counterpart of
 * the upstream's Meta inbound mirror (`mirror-inbound-media.ts`) and
 * reuses its bucket/MIME/path conventions.
 *
 * Best-effort by contract: every failure returns null and the caller
 * ingests the message without media. A media failure must never
 * drop the message itself.
 *
 * Hardening (the gateway is an external server):
 *   - only the validated relative `/api/media/` path is fetched,
 *     resolved against the CONFIGURED gateway origin — a payload
 *     cannot point the fetch (or the API key) at another host;
 *   - redirects are refused (`redirect: 'error'`) for the same
 *     reason;
 *   - the response is streamed with a hard byte cap
 *     (MEDIA_MAX_BYTES, the bucket limit) instead of trusting
 *     Content-Length or buffering unboundedly;
 *   - a timeout bounds the whole transfer.
 */

export interface TransferGatewayMediaArgs {
  /** Service-role `supabase.storage`. */
  storage: MirrorStorage
  accountId: string
  /** Configured gateway base URL (no trailing slash needed). */
  gatewayUrl: string | null
  /** Decrypted gateway API key, or null (download will likely 401). */
  gatewayApiKey: string | null
  /** Relative `/api/media/...` path from the webhook payload. */
  mediaPath: string
  /** Provider message id — makes the object path deterministic. */
  providerMessageId: string
  /** Injected in tests. */
  fetchFn?: typeof fetch
  timeoutMs?: number
}

export interface TransferredMedia {
  /** Authorised proxy URL to store in messages.media_url. */
  mediaUrl: string
  /** Normalised MIME type to store in messages.media_type. */
  mediaType: string
}

export async function transferGatewayMedia(
  args: TransferGatewayMediaArgs,
): Promise<TransferredMedia | null> {
  const {
    storage,
    accountId,
    gatewayUrl,
    gatewayApiKey,
    providerMessageId,
    fetchFn = fetch,
    timeoutMs = 20_000,
  } = args

  // Re-validate at the fetch boundary, not just in the parser: this
  // is the last point before the API key leaves the process.
  const mediaPath = gatewayMediaPath(args.mediaPath)
  if (!mediaPath || !gatewayUrl) {
    console.warn(
      `[wa-akg media] refusing media transfer for ${providerMessageId}: ` +
        (!gatewayUrl ? 'no gateway URL configured' : 'invalid media path'),
    )
    return null
  }

  let url: string
  try {
    url = new URL(mediaPath, `${gatewayUrl.replace(/\/+$/, '')}/`).toString()
  } catch {
    console.warn(`[wa-akg media] unparseable gateway URL for ${providerMessageId}`)
    return null
  }

  try {
    const res = await fetchFn(url, {
      headers: gatewayApiKey ? { 'X-API-Key': gatewayApiKey } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      console.error(
        `[wa-akg media] download failed HTTP ${res.status} for message ${providerMessageId}; ingesting without media`,
      )
      return null
    }

    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MEDIA_MAX_BYTES) {
      console.warn(
        `[wa-akg media] skipping ${providerMessageId}: declared ${declared} bytes exceeds the ${MEDIA_MAX_BYTES}-byte bucket limit`,
      )
      return null
    }

    const buffer = await readCapped(res, MEDIA_MAX_BYTES)
    if (!buffer || buffer.byteLength === 0) {
      console.warn(
        `[wa-akg media] media for ${providerMessageId} empty or over the ${MEDIA_MAX_BYTES}-byte cap; ingesting without media`,
      )
      return null
    }

    const mediaType =
      normalizeMimeType(res.headers.get('content-type')) ??
      'application/octet-stream'
    const ext = extensionForMime(mediaType)
    // Deterministic per message id (sanitised): a redelivery rewrites
    // the same object instead of orphaning a second copy. The
    // `wa-akg` subfolder separates gateway media in bucket listings;
    // RLS only matches the first `account-<id>` segment.
    const safeId =
      providerMessageId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'media'
    const path = buildMediaPath(accountId, `${safeId}.${ext}`, null, 'wa-akg')

    const { error } = await storage.from(MIRROR_BUCKET).upload(path, buffer, {
      contentType: mediaType,
      cacheControl: '3600',
      upsert: true,
    })
    if (error) {
      console.warn(
        `[wa-akg media] upload failed for ${providerMessageId} (${mediaType}): ${error.message}; ingesting without media`,
      )
      return null
    }

    return { mediaUrl: mediaProxyUrl(MIRROR_BUCKET, path), mediaType }
  } catch (err) {
    console.error(
      `[wa-akg media] transfer failed for message ${providerMessageId}; ingesting without media:`,
      err instanceof Error ? err.message : err,
    )
    return null
  }
}

/** Stream the body with a hard cap; null when it exceeds `maxBytes`. */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.byteLength > maxBytes ? null : buf
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}
