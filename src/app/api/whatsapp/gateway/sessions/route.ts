import { NextResponse } from 'next/server'
import { createGatewaySession } from '@/lib/whatsapp/gateway'
import { resolveGatewayAccess } from '../_shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/whatsapp/gateway/sessions
 *
 * Create a new session on the WA-AKG gateway and start it so the
 * QR pairing flow can begin, without opening the gateway panel.
 * Body: { name, gateway_url?, gateway_api_key? } — URL/key fall
 * back to the saved config. The key never leaves the server.
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const access = await resolveGatewayAccess(body)
    if (!access.ok) return access.response

    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) {
      return NextResponse.json({ error: t('gateway.sessionNameRequired') }, { status: 400 })
    }
    if (name.length > 80) {
      return NextResponse.json({ error: t('gateway.sessionNameTooLong') }, { status: 400 })
    }

    const result = await createGatewaySession({
      gatewayUrl: access.gatewayUrl,
      gatewayApiKey: access.plainApiKey,
      name,
    })
    if (!result.ok) {
      return NextResponse.json(
        { error: result.message, session_id: result.sessionId ?? null },
        { status: 502 },
      )
    }
    return NextResponse.json({
      session_id: result.sessionId,
      name: result.name,
      message: result.message,
    })
  } catch (error) {
    console.error('Error in WhatsApp gateway sessions POST:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
