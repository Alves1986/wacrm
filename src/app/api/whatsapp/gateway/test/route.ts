import { NextResponse } from 'next/server'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  checkGatewayWebhook,
  resolveWacrmWebhookUrl,
  testGatewayConnection,
  validateGatewayConfig,
} from '@/lib/whatsapp/gateway'
import { loadSavedGatewayConfig, resolveGatewayAccess } from '../_shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/whatsapp/gateway/test
 *
 * "Test connection" for the QR (WA-AKG gateway) provider. Accepts
 * gateway_url / gateway_session_id / gateway_api_key from the
 * form; any field left out falls back to the saved config (the
 * stored API key is decrypted server-side and never returned).
 *
 * Always 200 for probe outcomes so the UI can render the message;
 * 400 only for invalid input, 401/403 for auth problems.
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>

    const access = await resolveGatewayAccess(body)
    if (!access.ok) return access.response

    const saved = await loadSavedGatewayConfig(access.accountId)
    const validation = validateGatewayConfig(
      {
        gateway_url: access.gatewayUrl,
        gateway_session_id: body.gateway_session_id ?? saved?.gateway_session_id,
        gateway_api_key: access.plainApiKey,
      },
      { hasSavedApiKey: true },
    )
    if (!validation.ok) {
      return NextResponse.json({ error: validation.error }, { status: 400 })
    }
    const { gatewaySessionId } = validation.value

    const result = await testGatewayConnection({
      gatewayUrl: access.gatewayUrl,
      gatewaySessionId,
      gatewayApiKey: access.plainApiKey,
    })

    // Also report whether the inbound webhook is registered on
    // the gateway (one-step setup: Save registers it; the test
    // only reads). Skipped when the gateway/session probe already
    // failed — the webhook answer would be noise on top of that.
    let webhookRegistered: boolean | null = null
    let webhookMessage: string | null = null
    if (result.ok) {
      let savedSecret: string | null = null
      if (saved?.gateway_webhook_secret) {
        try {
          savedSecret = decrypt(saved.gateway_webhook_secret)
        } catch {
          savedSecret = null
        }
      }
      const check = await checkGatewayWebhook({
        gatewayUrl: access.gatewayUrl,
        gatewaySessionId,
        gatewayApiKey: access.plainApiKey,
        webhookUrl: resolveWacrmWebhookUrl(request),
        webhookSecret: savedSecret,
      })
      webhookRegistered = check.registered
      webhookMessage = check.message
    }

    return NextResponse.json({
      ok: result.ok,
      connected: result.connected,
      session_status: result.ok ? result.session.status : null,
      session_name: result.ok ? result.session.name : null,
      message: result.message,
      webhook_registered: webhookRegistered,
      webhook_message: webhookMessage,
    })
  } catch (error) {
    console.error('Error in WhatsApp gateway test POST:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
