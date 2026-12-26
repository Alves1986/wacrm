/**
 * The 24-hour customer-service window is a Meta Cloud API rule: free-form
 * messages are only allowed within 24h of the customer's last message,
 * templates outside it. The QR gateway (wa_akg, Baileys) has no such
 * window — the number behaves like WhatsApp on the phone — and templates
 * don't exist there, so applying the window on a QR account disables the
 * composer with no way out. That is exactly what blocked replies.
 */
export interface SessionWindow {
  /** Whether the 24h rule applies to this account at all. */
  applies: boolean;
  expired: boolean;
  /** Whole hours left in the window; null when expired/not applicable. */
  hoursLeft: number | null;
  /** No customer message yet (Meta: template-only). */
  noCustomerMessages: boolean;
}

export function getSessionWindow(
  provider: string | null | undefined,
  lastCustomerMessageAt: string | Date | null | undefined,
  now: Date = new Date(),
): SessionWindow {
  if (provider === 'wa_akg') {
    return { applies: false, expired: false, hoursLeft: null, noCustomerMessages: false };
  }
  if (!lastCustomerMessageAt) {
    return { applies: true, expired: true, hoursLeft: null, noCustomerMessages: true };
  }
  const hoursSince =
    (now.getTime() - new Date(lastCustomerMessageAt).getTime()) / 3_600_000;
  if (hoursSince >= 24) {
    return { applies: true, expired: true, hoursLeft: null, noCustomerMessages: false };
  }
  return {
    applies: true,
    expired: false,
    hoursLeft: 24 - hoursSince,
    noCustomerMessages: false,
  };
}
