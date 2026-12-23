-- ============================================================
-- whatsapp_config: WA-AKG webhook secret
--
-- Fase 3 of the wacrm + WA-AKG gateway plan. Inbound QR messages
-- arrive at POST /api/whatsapp/wa-akg/webhook, signed by the
-- gateway with HMAC-SHA256 (X-Webhook-Signature: sha256=<hex>).
-- The shared secret lives here, AES-256-GCM encrypted with
-- src/lib/whatsapp/encryption.ts exactly like gateway_api_key —
-- never plaintext. The same secret is configured on the webhook
-- in the WA-AKG panel.
--
-- NULL = no secret configured; the webhook route rejects every
-- delivery for that account (never accept unsigned events).
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS gateway_webhook_secret TEXT;
