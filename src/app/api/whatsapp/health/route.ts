import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account'
import { decrypt } from '@/lib/whatsapp/encryption'
import { testGatewayConnection } from '@/lib/whatsapp/gateway'
import { getPhoneNumberHealth } from '@/lib/whatsapp/meta-api'
import {
  parseMessagingLimit,
  parseQualityRating,
  type PhoneHealth,
} from '@/lib/whatsapp/phone-health'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

const CACHE_HEADERS = { 'Cache-Control': 'private, max-age=300' }

function reply(body: PhoneHealth) {
  return NextResponse.json(body, { headers: CACHE_HEADERS })
}

const EMPTY: Omit<PhoneHealth, 'state'> = {
  displayPhoneNumber: null,
  quality: 'UNKNOWN',
  limit: null,
}

export async function GET() {
  try {
    const { accountId, userId } = await getCurrentAccount()

    const limit = checkRateLimit(`whatsapp-health:${userId}`, RATE_LIMITS.whatsappHealth)
    if (!limit.success) return rateLimitResponse(limit)

    const { data: config } = await supabaseAdmin()
      .from('whatsapp_config')
      .select(
        'provider, phone_number_id, access_token, gateway_url, gateway_session_id, gateway_api_key, status, connected_at',
      )
      .eq('account_id', accountId)
      .maybeSingle()

    if (!config) {
      return reply({ state: 'disconnected', ...EMPTY })
    }

    // QR (wa_akg): no Meta quality/limit and no access_token to
    // decrypt. Health = the gateway session is CONNECTED, probed
    // live because the gateway does not reliably push
    // connection.update — the probe also refreshes the stored
    // status the inbox banner reads.
    if ((config.provider ?? 'meta') === 'wa_akg') {
      if (!config.gateway_url || !config.gateway_session_id || !config.gateway_api_key) {
        return reply({ state: 'disconnected', provider: 'wa_akg', ...EMPTY })
      }
      let gatewayApiKey: string
      try {
        gatewayApiKey = decrypt(config.gateway_api_key)
      } catch (err) {
        console.error('[whatsapp/health] gateway key decryption failed:', err)
        return reply({ state: 'unavailable', provider: 'wa_akg', ...EMPTY })
      }
      const probe = await testGatewayConnection({
        gatewayUrl: config.gateway_url,
        gatewaySessionId: config.gateway_session_id,
        gatewayApiKey,
      })
      const nextStatus = probe.connected ? 'connected' : 'disconnected'
      if (config.status !== nextStatus) {
        await supabaseAdmin()
          .from('whatsapp_config')
          .update({
            status: nextStatus,
            connected_at: probe.connected
              ? (config.connected_at ?? new Date().toISOString())
              : null,
            updated_at: new Date().toISOString(),
          })
          .eq('account_id', accountId)
      }
      return reply({
        state: probe.connected ? 'connected' : 'disconnected',
        provider: 'wa_akg',
        ...EMPTY,
      })
    }

    if (config.status !== 'connected' || !config.phone_number_id || !config.access_token) {
      return reply({ state: 'disconnected', provider: 'meta', ...EMPTY })
    }

    try {
      const info = await getPhoneNumberHealth({
        phoneNumberId: config.phone_number_id,
        accessToken: decrypt(config.access_token),
      })
      return reply({
        state: 'connected',
        provider: 'meta',
        displayPhoneNumber: info.display_phone_number ?? null,
        quality: parseQualityRating(info.quality_rating),
        limit: parseMessagingLimit(info.whatsapp_business_manager_messaging_limit),
      })
    } catch (err) {
      console.error('[whatsapp/health] lookup failed:', err instanceof Error ? err.message : err)
      return reply({ state: 'unavailable', provider: 'meta', ...EMPTY })
    }
  } catch (err) {
    return toErrorResponse(err)
  }
}
