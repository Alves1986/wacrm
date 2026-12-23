/**
 * WA-AKG gateway (QR/Baileys) configuration helpers — Fase 2.
 *
 * Pure validation + the "test connection" probe used by the
 * settings screen. Sending through the gateway is Fase 4; nothing
 * here sends messages.
 *
 * The gateway is a WA-AKG instance (see PLANO.md): sessions are
 * listed at `GET {gateway_url}/api/sessions` with an `X-API-Key`
 * header and the response shape is
 * `{ status: true, data: [{ sessionId, name, status, ... }] }`
 * where status is e.g. 'CONNECTED' | 'DISCONNECTED' | 'STOPPED'.
 */

export interface GatewayConfigInput {
  gateway_url?: unknown;
  gateway_session_id?: unknown;
  gateway_api_key?: unknown;
}

export interface ValidatedGatewayConfig {
  gatewayUrl: string;
  gatewaySessionId: string;
  /** Plaintext key as typed by the user, or null to keep the saved one. */
  gatewayApiKey: string | null;
}

export type GatewayValidation =
  { ok: true; value: ValidatedGatewayConfig } | { ok: false; error: string };

/**
 * Normalise a gateway base URL: must be http(s), no embedded
 * credentials, no trailing slash. Returns null when invalid.
 */
export function normalizeGatewayUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return url.toString().replace(/\/+$/, '');
}

/**
 * Validate the QR-mode fields of a config save / connection test.
 * `hasSavedApiKey` lets an update omit the key and keep the stored
 * (encrypted) one — the plaintext is never sent back to the client,
 * so the form can't resubmit it.
 */
export function validateGatewayConfig(
  input: GatewayConfigInput,
  opts: { hasSavedApiKey?: boolean } = {}
): GatewayValidation {
  const gatewayUrl = normalizeGatewayUrl(input.gateway_url);
  if (!gatewayUrl) {
    return {
      ok: false,
      error:
        'gateway_url must be a valid http(s) URL (e.g. https://your-gateway.example.com).',
    };
  }

  const gatewaySessionId =
    typeof input.gateway_session_id === 'string'
      ? input.gateway_session_id.trim()
      : '';
  if (!gatewaySessionId) {
    return { ok: false, error: 'gateway_session_id is required.' };
  }

  const gatewayApiKey =
    typeof input.gateway_api_key === 'string' && input.gateway_api_key.trim()
      ? input.gateway_api_key.trim()
      : null;
  if (!gatewayApiKey && !opts.hasSavedApiKey) {
    return { ok: false, error: 'gateway_api_key is required.' };
  }

  return { ok: true, value: { gatewayUrl, gatewaySessionId, gatewayApiKey } };
}

export interface GatewaySessionInfo {
  sessionId: string;
  name: string | null;
  status: string;
}

export type GatewayTestResult =
  | {
      ok: true;
      connected: boolean;
      session: GatewaySessionInfo;
      message: string;
    }
  | { ok: false; connected: false; message: string };

type FetchFn = typeof fetch;

/**
 * Parse a gateway JSON body with a size cap (upstream
 * response-size-limit hardening): envelopes and even the QR data
 * URL are well under 2 MB; anything bigger is not our gateway.
 * Throws on non-JSON / oversized bodies, like `res.json()` did.
 */
const MAX_GATEWAY_JSON_BYTES = 2 * 1024 * 1024;
async function readGatewayJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length > MAX_GATEWAY_JSON_BYTES) {
    throw new Error('gateway response too large');
  }
  return JSON.parse(text) as unknown;
}

/**
 * Probe the gateway: list its sessions and report whether the
 * configured one exists and what state it's in. Never logs or
 * returns the API key. `fetchFn` is injectable for tests.
 */
export async function testGatewayConnection(args: {
  gatewayUrl: string;
  gatewaySessionId: string;
  gatewayApiKey: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<GatewayTestResult> {
  const fetchFn = args.fetchFn ?? fetch;
  const timeoutMs = args.timeoutMs ?? 8000;

  let res: Response;
  try {
    res = await fetchFn(`${args.gatewayUrl}/api/sessions`, {
      method: 'GET',
      headers: { 'X-API-Key': args.gatewayApiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      connected: false,
      message: timedOut
        ? `Gateway did not respond within ${Math.round(timeoutMs / 1000)}s. Check the gateway URL and that the gateway is running.`
        : 'Could not reach the gateway. Check the gateway URL and that the gateway is running.',
    };
  }

  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      connected: false,
      message: 'Gateway rejected the API key. Check the key and try again.',
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      connected: false,
      message: `Gateway answered with HTTP ${res.status}. Check the gateway URL.`,
    };
  }

  let payload: unknown;
  try {
    payload = await readGatewayJson(res);
  } catch {
    return {
      ok: false,
      connected: false,
      message: 'Gateway returned an unexpected response (not JSON).',
    };
  }

  const rows: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? (payload as { data: unknown[] }).data
      : [];

  const match = rows.find((row) => {
    if (!row || typeof row !== 'object') return false;
    const r = row as Record<string, unknown>;
    return (
      r.sessionId === args.gatewaySessionId ||
      r.session_id === args.gatewaySessionId ||
      r.id === args.gatewaySessionId
    );
  }) as Record<string, unknown> | undefined;

  if (!match) {
    return {
      ok: false,
      connected: false,
      message: `Session "${args.gatewaySessionId}" was not found on this gateway. Create/connect it in the WA-AKG panel first, then test again.`,
    };
  }

  const status = typeof match.status === 'string' ? match.status : 'UNKNOWN';
  const connected = status === 'CONNECTED';
  return {
    ok: true,
    connected,
    session: {
      sessionId: args.gatewaySessionId,
      name: typeof match.name === 'string' ? match.name : null,
      status,
    },
    message: connected
      ? `Session "${args.gatewaySessionId}" is CONNECTED on the gateway.`
      : `Session "${args.gatewaySessionId}" exists on the gateway but its status is ${status}. Scan the QR code in the WA-AKG panel to connect it.`,
  };
}

/**
 * Automatic webhook registration (one-step QR setup).
 *
 * Saving the QR config registers (or updates) the inbound webhook
 * on the gateway itself, so the operator never mirrors a secret
 * into the WA-AKG panel by hand. Gateway contract (confirmed in
 * the WA-AKG code): `GET|POST /api/webhooks/{sessionId}` and
 * `PUT|DELETE /api/webhooks/{sessionId}/{id}`, all with the
 * `X-API-Key` header; list/create answer `{status, data}`, PUT
 * answers the webhook row directly. Webhook URLs must be https
 * (validateSafeUrl on the gateway side).
 */

export const WA_AKG_WEBHOOK_EVENTS = [
  'message.received',
  'message.sent',
  'message.status',
  'connection.update',
] as const;

export const WA_AKG_WEBHOOK_NAME = 'wacrm';

/** Strong webhook secret: 32 random bytes, base64url. */
export function generateWebhookSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * Public URL the gateway should deliver to. `NEXT_PUBLIC_SITE_URL`
 * wins when it is a real https origin (explicit operator config);
 * a localhost/http value would be rejected by the gateway's
 * validateSafeUrl, so fall back to the origin the save request
 * actually arrived on (forwarded host/proto behind Vercel's proxy,
 * then the request URL) — that is by construction an address that
 * reaches this deployment.
 */
export function resolveWacrmWebhookUrl(request: Request): string {
  const path = '/api/whatsapp/wa-akg/webhook';
  const explicit = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (explicit) {
    try {
      const url = new URL(explicit);
      if (
        url.protocol === 'https:' &&
        url.hostname !== 'localhost' &&
        url.hostname !== '127.0.0.1'
      ) {
        return `${url.origin}${path}`;
      }
    } catch {
      // fall through to the request origin
    }
  }
  const forwardedHost = request.headers
    .get('x-forwarded-host')
    ?.split(',')[0]
    ?.trim();
  if (forwardedHost) {
    const proto =
      request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() ||
      'https';
    return `${proto}://${forwardedHost}${path}`;
  }
  return `${new URL(request.url).origin}${path}`;
}

export interface GatewayWebhookInfo {
  id: string;
  url: string;
  events: string[];
  isActive: boolean;
  /** Plaintext as stored on the gateway; never surfaced to clients. */
  secret: string | null;
}

export type EnsureWebhookResult =
  | {
      registered: true;
      action: 'created' | 'updated' | 'unchanged';
      message: string;
    }
  | { registered: false; message: string };

type GatewayCallResult =
  | { ok: true; status: number; payload: unknown }
  | { ok: false; message: string };

async function gatewayCall(args: {
  gatewayUrl: string;
  gatewayApiKey: string;
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  body?: unknown;
  fetchFn: FetchFn;
  timeoutMs: number;
}): Promise<GatewayCallResult> {
  let res: Response;
  try {
    res = await args.fetchFn(`${args.gatewayUrl}${args.path}`, {
      method: args.method,
      headers: {
        'X-API-Key': args.gatewayApiKey,
        ...(args.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      body: args.body !== undefined ? JSON.stringify(args.body) : undefined,
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch (err) {
    const timedOut =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      message: timedOut
        ? `Gateway did not respond within ${Math.round(args.timeoutMs / 1000)}s while registering the webhook.`
        : 'Could not reach the gateway to register the webhook. Check the gateway URL and that the gateway is running, then save again.',
    };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      message:
        'Gateway rejected the API key while registering the webhook. Check the key and save again.',
    };
  }
  if (res.status === 404) {
    return {
      ok: false,
      message:
        'Gateway could not find this session while registering the webhook. Create/connect the session in the WA-AKG panel, then save again.',
    };
  }
  if (!res.ok) {
    // Deliberately generic: the gateway error body may echo request
    // fields, and the secret must never reach logs or the client.
    return {
      ok: false,
      message: `Gateway answered with HTTP ${res.status} while registering the webhook. Save again to retry; if it persists, check the gateway logs.`,
    };
  }
  const payload = await readGatewayJson(res).catch(() => null);
  return { ok: true, status: res.status, payload };
}

function parseWebhookRows(payload: unknown): GatewayWebhookInfo[] {
  const rows: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as { data?: unknown })?.data)
      ? (payload as { data: unknown[] }).data
      : [];
  const out: GatewayWebhookInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.url !== 'string') continue;
    out.push({
      id: r.id,
      url: r.url,
      events: Array.isArray(r.events)
        ? r.events.filter((e): e is string => typeof e === 'string')
        : [],
      isActive: r.isActive !== false,
      secret: typeof r.secret === 'string' ? r.secret : null,
    });
  }
  return out;
}

function sameWebhookUrl(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

function webhookMatches(
  hook: GatewayWebhookInfo,
  webhookUrl: string,
  secret: string
): boolean {
  return (
    sameWebhookUrl(hook.url, webhookUrl) &&
    hook.isActive &&
    hook.secret === secret &&
    WA_AKG_WEBHOOK_EVENTS.every(
      (e) => hook.events.includes(e) || hook.events.includes('*')
    )
  );
}

async function listGatewayWebhooks(args: {
  gatewayUrl: string;
  gatewaySessionId: string;
  gatewayApiKey: string;
  fetchFn: FetchFn;
  timeoutMs: number;
}): Promise<
  { ok: true; webhooks: GatewayWebhookInfo[] } | { ok: false; message: string }
> {
  const res = await gatewayCall({
    gatewayUrl: args.gatewayUrl,
    gatewayApiKey: args.gatewayApiKey,
    method: 'GET',
    path: `/api/webhooks/${encodeURIComponent(args.gatewaySessionId)}`,
    fetchFn: args.fetchFn,
    timeoutMs: args.timeoutMs,
  });
  if (!res.ok) return res;
  return { ok: true, webhooks: parseWebhookRows(res.payload) };
}

/**
 * Make sure the gateway has exactly the webhook this wacrm needs
 * for the session: create it when missing, update secret/events
 * when one already points at our URL, and do nothing when it
 * already matches — re-saving never duplicates. Never logs or
 * returns the API key or the secret.
 */
export async function ensureGatewayWebhook(args: {
  gatewayUrl: string;
  gatewaySessionId: string;
  gatewayApiKey: string;
  webhookUrl: string;
  webhookSecret: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<EnsureWebhookResult> {
  const fetchFn = args.fetchFn ?? fetch;
  const timeoutMs = args.timeoutMs ?? 8000;
  const base = {
    gatewayUrl: args.gatewayUrl,
    gatewaySessionId: args.gatewaySessionId,
    gatewayApiKey: args.gatewayApiKey,
    fetchFn,
    timeoutMs,
  };

  const listed = await listGatewayWebhooks(base);
  if (!listed.ok) return { registered: false, message: listed.message };

  const existing = listed.webhooks.find((h) =>
    sameWebhookUrl(h.url, args.webhookUrl)
  );
  const body = {
    name: WA_AKG_WEBHOOK_NAME,
    url: args.webhookUrl,
    secret: args.webhookSecret,
    events: [...WA_AKG_WEBHOOK_EVENTS],
    isActive: true,
  };

  if (!existing) {
    const created = await gatewayCall({
      ...base,
      method: 'POST',
      path: `/api/webhooks/${encodeURIComponent(args.gatewaySessionId)}`,
      body,
    });
    if (!created.ok) return { registered: false, message: created.message };
    return {
      registered: true,
      action: 'created',
      message:
        'Webhook registered on the gateway automatically — incoming messages will flow to this wacrm.',
    };
  }

  if (webhookMatches(existing, args.webhookUrl, args.webhookSecret)) {
    return {
      registered: true,
      action: 'unchanged',
      message: 'Webhook already registered on the gateway.',
    };
  }

  const updated = await gatewayCall({
    ...base,
    method: 'PUT',
    path: `/api/webhooks/${encodeURIComponent(args.gatewaySessionId)}/${encodeURIComponent(existing.id)}`,
    body,
  });
  if (!updated.ok) return { registered: false, message: updated.message };
  return {
    registered: true,
    action: 'updated',
    message: 'Webhook on the gateway updated automatically.',
  };
}

/**
 * Read-only check used by "Test connection": does a webhook for
 * this wacrm already exist on the gateway session? When
 * `webhookSecret` is given, also verifies it matches what the
 * gateway will sign with. Never returns the secret.
 */
export async function checkGatewayWebhook(args: {
  gatewayUrl: string;
  gatewaySessionId: string;
  gatewayApiKey: string;
  webhookUrl: string;
  webhookSecret?: string | null;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<{ registered: boolean; message: string }> {
  const listed = await listGatewayWebhooks({
    gatewayUrl: args.gatewayUrl,
    gatewaySessionId: args.gatewaySessionId,
    gatewayApiKey: args.gatewayApiKey,
    fetchFn: args.fetchFn ?? fetch,
    timeoutMs: args.timeoutMs ?? 8000,
  });
  if (!listed.ok) return { registered: false, message: listed.message };
  const existing = listed.webhooks.find((h) =>
    sameWebhookUrl(h.url, args.webhookUrl)
  );
  if (!existing) {
    return {
      registered: false,
      message:
        'No webhook for this wacrm on the gateway yet — click Save Configuration and wacrm registers it automatically.',
    };
  }
  if (
    args.webhookSecret &&
    !webhookMatches(existing, args.webhookUrl, args.webhookSecret)
  ) {
    return {
      registered: false,
      message:
        'A webhook for this wacrm exists on the gateway but its secret/events differ — click Save Configuration to sync it automatically.',
    };
  }
  return {
    registered: true,
    message: 'Webhook registered on the gateway.',
  };
}

/**
 * Create a new gateway session + QR pairing from inside wacrm.
 *
 * Gateway contract (confirmed in the WA-AKG code):
 * `POST /api/sessions {name, sessionId}` creates the session
 * STOPPED, `POST /api/sessions/{sessionId}/start|stop` drives the
 * socket, and `GET /api/sessions/{sessionId}/qr` answers
 * `{success, qr, base64}` once a QR exists, 400
 * `{error:'Already connected', connected:true}` after pairing, or
 * 404 `{error:'QR code not available...', qr:null}` while the
 * socket is still coming up. All with the `X-API-Key` header.
 */

export type GatewayAccessValidation =
  | { ok: true; value: { gatewayUrl: string; gatewayApiKey: string | null } }
  | { ok: false; error: string };

/** URL + key only (no session yet) — creating a session. */
export function validateGatewayAccess(
  input: GatewayConfigInput,
  opts: { hasSavedApiKey?: boolean } = {}
): GatewayAccessValidation {
  const gatewayUrl = normalizeGatewayUrl(input.gateway_url);
  if (!gatewayUrl) {
    return {
      ok: false,
      error:
        'gateway_url must be a valid http(s) URL (e.g. https://your-gateway.example.com).',
    };
  }
  const gatewayApiKey =
    typeof input.gateway_api_key === 'string' && input.gateway_api_key.trim()
      ? input.gateway_api_key.trim()
      : null;
  if (!gatewayApiKey && !opts.hasSavedApiKey) {
    return { ok: false, error: 'gateway_api_key is required.' };
  }
  return { ok: true, value: { gatewayUrl, gatewayApiKey } };
}

/**
 * Readable, collision-resistant session id: slug of the display
 * name plus a short random suffix, e.g. "loja-centro-k7x2p9".
 * The suffix is what keeps two sessions with the same name (or a
 * retry after a half-created session) from colliding on the
 * gateway's unique sessionId.
 */
export function generateGatewaySessionId(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const suffix = [...bytes]
    .map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36])
    .join('');
  return `${slug || 'session'}-${suffix}`;
}

type SessionCallResult =
  | { ok: true; status: number; payload: unknown }
  | { ok: false; status: number | null; message: string };

async function gatewaySessionCall(args: {
  gatewayUrl: string;
  gatewayApiKey: string;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  fetchFn: FetchFn;
  timeoutMs: number;
  action: string;
}): Promise<SessionCallResult> {
  let res: Response;
  try {
    res = await args.fetchFn(`${args.gatewayUrl}${args.path}`, {
      method: args.method,
      headers: {
        'X-API-Key': args.gatewayApiKey,
        ...(args.body !== undefined
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      body: args.body !== undefined ? JSON.stringify(args.body) : undefined,
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch (err) {
    const timedOut =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      status: null,
      message: timedOut
        ? `Gateway did not respond within ${Math.round(args.timeoutMs / 1000)}s while ${args.action}.`
        : `Could not reach the gateway while ${args.action}. Check the gateway URL and that the gateway is running.`,
    };
  }
  const payload = await readGatewayJson(res).catch(() => null);
  if (res.ok) return { ok: true, status: res.status, payload };
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      status: res.status,
      message: `Gateway rejected the API key while ${args.action}. Check the key and try again.`,
    };
  }
  // Deliberately generic: never echo the gateway body, it may
  // contain request fields and the key must not reach the client.
  return {
    ok: false,
    status: res.status,
    message: `Gateway answered with HTTP ${res.status} while ${args.action}.`,
  };
}

export type CreateGatewaySessionResult =
  | { ok: true; sessionId: string; name: string; message: string }
  | { ok: false; sessionId?: string; message: string };

/**
 * Create the session on the gateway and start its socket so a QR
 * code is generated. If creation succeeds but start fails, the
 * sessionId is still returned so the UI can poll/retry instead of
 * orphaning an unnamed session.
 */
export async function createGatewaySession(args: {
  gatewayUrl: string;
  gatewayApiKey: string;
  name: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<CreateGatewaySessionResult> {
  const fetchFn = args.fetchFn ?? fetch;
  const timeoutMs = args.timeoutMs ?? 15000;
  const name = args.name.trim();
  if (!name) return { ok: false, message: 'Session name is required.' };
  const sessionId = generateGatewaySessionId(name);
  const base = {
    gatewayUrl: args.gatewayUrl,
    gatewayApiKey: args.gatewayApiKey,
    fetchFn,
    timeoutMs,
  };

  const created = await gatewaySessionCall({
    ...base,
    method: 'POST',
    path: '/api/sessions',
    body: { name, sessionId },
    action: 'creating the session',
  });
  if (!created.ok) return { ok: false, message: created.message };

  const started = await gatewaySessionCall({
    ...base,
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(sessionId)}/start`,
    body: {},
    action: 'starting the session',
  });
  if (!started.ok) {
    return {
      ok: false,
      sessionId,
      message: `Session "${name}" was created on the gateway but could not be started: ${started.message}`,
    };
  }
  return {
    ok: true,
    sessionId,
    name,
    message: `Session "${name}" created on the gateway. Scan the QR code to connect it.`,
  };
}

export type GatewayQrResult =
  | { status: 'qr'; qrBase64: string; message: string }
  | { status: 'connected'; message: string }
  | { status: 'connecting'; message: string }
  | { status: 'error'; message: string };

/**
 * Pairing state for a session being connected: the QR image while
 * waiting for a scan, 'connected' once paired, 'connecting' while
 * the socket/QR is still coming up (not an error — poll again).
 */
export async function getGatewaySessionQr(args: {
  gatewayUrl: string;
  gatewayApiKey: string;
  gatewaySessionId: string;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<GatewayQrResult> {
  const fetchFn = args.fetchFn ?? fetch;
  const timeoutMs = args.timeoutMs ?? 10000;
  const base = {
    gatewayUrl: args.gatewayUrl,
    gatewayApiKey: args.gatewayApiKey,
    fetchFn,
    timeoutMs,
  };

  const qr = await gatewaySessionCall({
    ...base,
    method: 'GET',
    path: `/api/sessions/${encodeURIComponent(args.gatewaySessionId)}/qr`,
    action: 'fetching the QR code',
  });
  if (qr.ok) {
    const payload = qr.payload as { base64?: unknown } | null;
    if (typeof payload?.base64 === 'string' && payload.base64) {
      return {
        status: 'qr',
        qrBase64: payload.base64,
        message: 'Scan the QR code with WhatsApp to connect this session.',
      };
    }
    return {
      status: 'connecting',
      message: 'Waiting for the gateway to generate a QR code…',
    };
  }

  // The QR endpoint answers 400 {connected:true} once paired and
  // 404 {qr:null} while still connecting; gatewaySessionCall has
  // already flattened those into a message, so disambiguate with
  // the session list (also the source of truth for CONNECTED).
  if (qr.status === 401 || qr.status === 403 || qr.status === null) {
    return { status: 'error', message: qr.message };
  }
  const probe = await testGatewayConnection({
    gatewayUrl: args.gatewayUrl,
    gatewaySessionId: args.gatewaySessionId,
    gatewayApiKey: args.gatewayApiKey,
    fetchFn,
    timeoutMs,
  });
  if (probe.ok && probe.connected) {
    return {
      status: 'connected',
      message: `Session "${args.gatewaySessionId}" is CONNECTED on the gateway.`,
    };
  }
  if (probe.ok) {
    return {
      status: 'connecting',
      message: `Session is ${probe.session.status} on the gateway — waiting for a QR code…`,
    };
  }
  return { status: 'error', message: probe.message };
}

/** Start/stop a gateway session socket (pairing retry / cancel). */
export async function setGatewaySessionRunning(args: {
  gatewayUrl: string;
  gatewayApiKey: string;
  gatewaySessionId: string;
  running: boolean;
  fetchFn?: FetchFn;
  timeoutMs?: number;
}): Promise<{ ok: boolean; message: string }> {
  const action = args.running ? 'start' : 'stop';
  const res = await gatewaySessionCall({
    gatewayUrl: args.gatewayUrl,
    gatewayApiKey: args.gatewayApiKey,
    method: 'POST',
    path: `/api/sessions/${encodeURIComponent(args.gatewaySessionId)}/${action}`,
    body: {},
    fetchFn: args.fetchFn ?? fetch,
    timeoutMs: args.timeoutMs ?? 15000,
    action: args.running ? 'starting the session' : 'stopping the session',
  });
  if (!res.ok) return { ok: false, message: res.message };
  return {
    ok: true,
    message: args.running
      ? 'Session started on the gateway.'
      : 'Session stopped on the gateway.',
  };
}
