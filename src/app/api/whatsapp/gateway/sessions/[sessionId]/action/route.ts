import { NextResponse } from 'next/server'
import { setGatewaySessionRunning } from '@/lib/whatsapp/gateway'
import { resolveGatewayAccess } from '../../../_shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * POST /api/whatsapp/gateway/sessions/{sessionId}/action
 *
 * { action: 'start' | 'stop', gateway_url?, gateway_api_key? } —
 * 'start' retries pairing after a QR timeout, 'stop' parks the
 * socket when the operator cancels the modal. Whitelisted here so
 * this route can never become a generic gateway proxy.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const { sessionId } = await params
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
    const access = await resolveGatewayAccess(body)
    if (!access.ok) return access.response
    if (body.action !== 'start' && body.action !== 'stop') {
      return NextResponse.json({ error: t('gateway.actionInvalid') }, { status: 400 })
    }

    const result = await setGatewaySessionRunning({
      gatewayUrl: access.gatewayUrl,
      gatewayApiKey: access.plainApiKey,
      gatewaySessionId: sessionId,
      running: body.action === 'start',
    })
    if (!result.ok) {
      return NextResponse.json({ error: result.message }, { status: 502 })
    }
    return NextResponse.json({ message: result.message })
  } catch (error) {
    console.error('Error in WhatsApp gateway session action POST:', error)
    return NextResponse.json({ error: t('common.internalServerError') }, { status: 500 })
  }
}
