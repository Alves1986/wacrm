-- ============================================================
-- whatsapp_config: provider selection (Meta official vs QR gateway)
--
-- Fase 2 of the wacrm + WA-AKG gateway plan. An account now picks
-- how it connects to WhatsApp:
--
--   provider = 'meta'   — official Meta Cloud API (existing rows;
--                         phone_number_id + access_token required
--                         by the app layer, as before)
--   provider = 'wa_akg' — QR/Baileys through an external WA-AKG
--                         gateway; gateway_url + gateway_session_id
--                         + gateway_api_key required by the app
--                         layer instead. gateway_api_key stores the
--                         AES-256-GCM ciphertext produced by
--                         src/lib/whatsapp/encryption.ts, exactly
--                         like access_token — never plaintext.
--
-- phone_number_id / access_token become nullable so a QR-only
-- account can save a config without Meta credentials. The
-- UNIQUE(phone_number_id) constraint from migration 013 stays:
-- Postgres treats NULLs as distinct, so any number of QR rows
-- (phone_number_id NULL) coexist without colliding.
--
-- Existing rows backfill to provider='meta' via the DEFAULT.
-- Idempotent — safe to re-run.
-- ============================================================

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'meta',
  ADD COLUMN IF NOT EXISTS gateway_url TEXT,
  ADD COLUMN IF NOT EXISTS gateway_session_id TEXT,
  ADD COLUMN IF NOT EXISTS gateway_api_key TEXT;

-- CHECK constraint added separately so re-running the migration
-- doesn't fail on "constraint already exists".
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'whatsapp_config_provider_check'
      AND conrelid = 'whatsapp_config'::regclass
  ) THEN
    ALTER TABLE whatsapp_config
      ADD CONSTRAINT whatsapp_config_provider_check
      CHECK (provider IN ('meta', 'wa_akg'));
  END IF;
END $$;

-- Meta-only credentials: a QR (wa_akg) config has neither.
ALTER TABLE whatsapp_config
  ALTER COLUMN phone_number_id DROP NOT NULL,
  ALTER COLUMN access_token DROP NOT NULL;
