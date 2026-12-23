import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { decrypt } from '@/lib/whatsapp/encryption'
import { validateGatewayAccess } from '@/lib/whatsapp/gateway'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

export type GatewayAccess =
  | { ok: true; accountId: string; userId: string; gatewayUrl: string; plainApiKey: string }
  | { ok: false; response: NextResponse }

/**
 * Auth + gateway credentials for the gateway routes (test, session
 * creation, QR polling, start/stop). Admin-only, like saving the
 * config: these routes spend the saved gateway API key.
 *
 * Fields from the form win; missing fields fall back to the saved
 * config. The saved row is read with the service role because the
 * secret columns are server-only since migration 074 — the caller
 * session cannot SELECT gateway_api_key at all. The plaintext key
 * never leaves the server and never travels in a URL.
 */
export async function resolveGatewayAccess(
  body: Record<string, unknown>,
  opts: { pairingPoll?: boolean } = {},
): Promise<GatewayAccess> {
  let accountId: string
  let userId: string
  try {
    ;({ accountId, userId } = await requireRole('admin'))
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
      return { ok: false, response: toErrorResponse(err) }
    }
    throw err
  }

  const limit = opts.pairingPoll
    ? checkRateLimit(`whatsapp-gateway-qr:${userId}`, RATE_LIMITS.gatewayPairing)
    : checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin)
  if (!limit.success) return { ok: false, response: rateLimitResponse(limit) }

  const { data: saved } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('gateway_url, gateway_session_id, gateway_api_key, gateway_webhook_secret')
    .eq('account_id', accountId)
    .maybeSingle()

  const validation = validateGatewayAccess(
    {
      gateway_url: body.gateway_url ?? saved?.gateway_url,
      gateway_api_key: body.gateway_api_key,
    },
    { hasSavedApiKey: Boolean(saved?.gateway_api_key) },
  )
  if (!validation.ok) {
    return {
      ok: false,
      response: NextResponse.json({ error: validation.error }, { status: 400 }),
    }
  }
  const { gatewayUrl, gatewayApiKey } = validation.value

  try {
    const plainApiKey = gatewayApiKey ?? decrypt(saved!.gateway_api_key)
    return { ok: true, accountId, userId, gatewayUrl, plainApiKey }
  } catch (err) {
    console.error('[whatsapp/gateway] Saved key decryption failed:', err)
    return {
      ok: false,
      response: NextResponse.json({ error: t('gateway.keyUndecryptable') }, { status: 400 }),
    }
  }
}

/** Saved gateway fields for the test route's fallbacks (server-only). */
export async function loadSavedGatewayConfig(accountId: string) {
  const { data } = await supabaseAdmin()
    .from('whatsapp_config')
    .select('gateway_url, gateway_session_id, gateway_api_key, gateway_webhook_secret')
    .eq('account_id', accountId)
    .maybeSingle()
  return data
}
