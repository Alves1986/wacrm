import { NextResponse } from 'next/server'
import { getGatewaySessionQr } from '@/lib/whatsapp/gateway'
import { resolveGatewayAccess } from '../../../_shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/whatsapp/gateway/sessions/{sessionId}/qr
 *
 * Pairing state for the QR modal. POST (not GET) so the gateway
 * API key travels in the body, never in a URL. Answers
 * { status: 'qr'|'connected'|'connecting'|'error', qr_base64?,
 * message } — 'connecting' means poll again, not a failure.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const { sessionId } = await params
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const access = await resolveGatewayAccess(body, { pairingPoll: true })
    if (!access.ok) return access.response

    const result = await getGatewaySessionQr({
      gatewayUrl: access.gatewayUrl,
      gatewayApiKey: access.plainApiKey,
      gatewaySessionId: sessionId,
    })
    return NextResponse.json({
      status: result.status,
      qr_base64: result.status === 'qr' ? result.qrBase64 : null,
      message: result.message,
    })
  } catch (error) {
    console.error('Error in WhatsApp gateway session QR POST:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
