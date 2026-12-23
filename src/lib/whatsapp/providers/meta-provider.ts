/**
 * Meta WhatsApp Cloud API provider.
 *
 * Thin wrapper over `meta-api.ts` — pure delegation with the account
 * credentials captured in the closure (decrypted once by
 * `getWhatsAppProvider`), so sends behave exactly as the direct
 * calls did before the provider abstraction.
 */

import {
  sendInteractiveButtons,
  sendInteractiveList,
  sendMediaMessage,
  sendReactionMessage,
  sendTemplateMessage,
  sendTextMessage,
} from '@/lib/whatsapp/meta-api';
import type { WhatsAppProvider } from '../provider';

export interface MetaProviderConfig {
  phoneNumberId: string;
  /** Plaintext access token (decrypted by the resolver). */
  accessToken: string;
}

export function createMetaProvider(
  config: MetaProviderConfig
): WhatsAppProvider {
  const creds = {
    phoneNumberId: config.phoneNumberId,
    accessToken: config.accessToken,
  };
  return {
    name: 'meta',
    sendText: (args) => sendTextMessage({ ...creds, ...args }),
    sendMedia: (args) => sendMediaMessage({ ...creds, ...args }),
    sendReaction: (args) => sendReactionMessage({ ...creds, ...args }),
    sendTemplate: (args) => sendTemplateMessage({ ...creds, ...args }),
    sendInteractiveButtons: (args) =>
      sendInteractiveButtons({ ...creds, ...args }),
    sendInteractiveList: (args) => sendInteractiveList({ ...creds, ...args }),
  };
}
