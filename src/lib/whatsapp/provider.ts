/**
 * WhatsApp provider abstraction (fork: WA-AKG QR gateway).
 *
 * Send paths (inbox/public-API send core, reactions, broadcast,
 * automations, flows, AI auto-reply) talk to this interface instead
 * of importing `meta-api.ts` directly, so an account can send either
 * through the official Meta Cloud API (`meta`) or through a QR/
 * Baileys session on an external WA-AKG gateway (`wa_akg`).
 *
 * Adaptation to the current upstream: credentials are resolved ONCE,
 * here, from the server-side `whatsapp_config` row (secrets are
 * server-only since migration 074 — call sites load the row with the
 * service-role client and hand it to {@link getWhatsAppProvider}).
 * Method args therefore carry no `phoneNumberId`/`accessToken`: a QR
 * config has neither (both columns are nullable, migration 027), and
 * no call site may decrypt Meta credentials before knowing the
 * provider. The Meta provider closure captures the decrypted token;
 * the QR provider captures the decrypted gateway API key. Plaintext
 * secrets never leave this module's closures.
 *
 * Out of scope, on purpose: Meta platform administration (phone
 * registration, WABA subscription, template lifecycle, resumable
 * upload, inbound media download, health) has no QR equivalent;
 * those call sites keep importing `meta-api.ts` and must guard on
 * `provider === 'meta'` themselves (settings/config routes — etapa 3
 * of the rebase).
 */

import type {
  MetaSendResult,
  SendInteractiveButtonsArgs,
  SendInteractiveListArgs,
  SendMediaMessageArgs,
  SendReactionMessageArgs,
  SendTemplateMessageArgs,
  SendTextMessageArgs,
} from '@/lib/whatsapp/meta-api';
import { decrypt } from '@/lib/whatsapp/encryption';
import { createMetaProvider } from './providers/meta-provider';
import { createWaAkgProvider } from './providers/wa-akg-provider';

export type {
  InteractiveButton,
  InteractiveListRow,
  InteractiveListSection,
  MediaKind,
  MetaSendResult,
} from '@/lib/whatsapp/meta-api';

/** Providers an account can send through (`whatsapp_config.provider`). */
export type WhatsAppProviderName = 'meta' | 'wa_akg';

/** Send args minus the Meta credentials the provider closure owns. */
export type ProviderSendTextArgs = Omit<
  SendTextMessageArgs,
  'phoneNumberId' | 'accessToken'
>;
export type ProviderSendMediaArgs = Omit<
  SendMediaMessageArgs,
  'phoneNumberId' | 'accessToken'
>;
export type ProviderSendReactionArgs = Omit<
  SendReactionMessageArgs,
  'phoneNumberId' | 'accessToken'
>;
export type ProviderSendTemplateArgs = Omit<
  SendTemplateMessageArgs,
  'phoneNumberId' | 'accessToken'
>;
export type ProviderSendInteractiveButtonsArgs = Omit<
  SendInteractiveButtonsArgs,
  'phoneNumberId' | 'accessToken'
>;
export type ProviderSendInteractiveListArgs = Omit<
  SendInteractiveListArgs,
  'phoneNumberId' | 'accessToken'
>;

export interface WhatsAppProvider {
  readonly name: WhatsAppProviderName;
  sendText(args: ProviderSendTextArgs): Promise<MetaSendResult>;
  sendMedia(args: ProviderSendMediaArgs): Promise<MetaSendResult>;
  sendReaction(args: ProviderSendReactionArgs): Promise<MetaSendResult>;
  /** Meta-only: approved templates have no QR equivalent. */
  sendTemplate(args: ProviderSendTemplateArgs): Promise<MetaSendResult>;
  sendInteractiveButtons(
    args: ProviderSendInteractiveButtonsArgs
  ): Promise<MetaSendResult>;
  sendInteractiveList(
    args: ProviderSendInteractiveListArgs
  ): Promise<MetaSendResult>;
}

/**
 * The `whatsapp_config` fields provider resolution reads. Load the
 * row server-side (service role): `access_token`/`gateway_api_key`
 * are ciphertext and, since migration 074, not selectable by the
 * `authenticated` role at all. Call sites may pass the whole row.
 */
export interface WhatsAppProviderConfig {
  provider?: string | null;
  /** Meta only; NULL on QR configs. */
  phone_number_id?: string | null;
  /** Meta only, AES-256-GCM ciphertext; NULL on QR configs. */
  access_token?: string | null;
  /** QR (wa_akg) only: WA-AKG gateway base URL. */
  gateway_url?: string | null;
  /** QR (wa_akg) only: session id inside the gateway. */
  gateway_session_id?: string | null;
  /** QR (wa_akg) only: gateway API key, AES-256-GCM ciphertext. */
  gateway_api_key?: string | null;
  [key: string]: unknown;
}

function decryptSecret(ciphertext: string, label: string): string {
  try {
    return decrypt(ciphertext);
  } catch {
    throw new Error(
      `Saved ${label} could not be decrypted. Re-enter it in Settings → WhatsApp.`
    );
  }
}

/**
 * Single point of provider resolution for every send path.
 *
 * `provider` absent/null/'meta' → Meta provider (rows saved before
 * migration 027 read back as 'meta' via the column DEFAULT). Meta
 * credentials are required and decrypted here, so a half-configured
 * Meta account fails with a clear setup error instead of a Graph
 * 401. 'wa_akg' → WA-AKG gateway provider built from the gateway
 * fields; Meta credentials are never touched, so a QR-configured
 * account can never silently send through Meta (or crash decrypting
 * a NULL token).
 */
export function getWhatsAppProvider(
  config?: WhatsAppProviderConfig | null
): WhatsAppProvider {
  switch (config?.provider ?? 'meta') {
    case 'meta': {
      if (!config?.phone_number_id || !config?.access_token) {
        throw new Error(
          'WhatsApp is not fully configured (phone number id and access ' +
            'token are required for the Meta provider). Finish the setup ' +
            'in Settings → WhatsApp.'
        );
      }
      return createMetaProvider({
        phoneNumberId: config.phone_number_id,
        accessToken: decryptSecret(config.access_token, 'access token'),
      });
    }
    case 'wa_akg': {
      if (
        !config?.gateway_url ||
        !config?.gateway_session_id ||
        !config?.gateway_api_key
      ) {
        throw new Error(
          'QR provider is selected but the gateway is not fully configured ' +
            '(gateway URL, session id and API key are required). ' +
            'Finish the setup in Settings → WhatsApp.'
        );
      }
      return createWaAkgProvider({
        gatewayUrl: config.gateway_url,
        gatewaySessionId: config.gateway_session_id,
        gatewayApiKey: decryptSecret(config.gateway_api_key, 'gateway API key'),
      });
    }
    default:
      throw new Error(`Unknown WhatsApp provider: ${String(config?.provider)}`);
  }
}

/**
 * Broadcast is template-based and, on QR, an anti-ban risk the fork
 * deliberately keeps out of the MVP: a QR account gets a clear 400
 * before anything is persisted or sent. Call sites that can map to
 * an HTTP status should check `provider.name` themselves; this
 * helper is for the shared cores that throw typed errors — they
 * catch {@link BroadcastUnsupportedOnQrError} or check the name.
 */
export class BroadcastUnsupportedOnQrError extends Error {
  readonly status = 400;
  constructor() {
    super(
      'Broadcast is not supported on the QR (WA-AKG) provider. ' +
        'Use the official Meta API provider to run broadcasts.'
    );
    this.name = 'BroadcastUnsupportedOnQrError';
  }
}

export function assertBroadcastSupported(config: WhatsAppProviderConfig): void {
  if ((config.provider ?? 'meta') === 'wa_akg') {
    throw new BroadcastUnsupportedOnQrError();
  }
}
