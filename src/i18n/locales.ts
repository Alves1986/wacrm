export const SUPPORTED_LOCALES = ['en', 'pt', 'es', 'ko'] as const;
export type AppLocale = (typeof SUPPORTED_LOCALES)[number];

/** Cookie the language selector writes; read server-side per request. */
export const LOCALE_COOKIE = 'NEXT_LOCALE';

/** Portuguese first: this deployment serves Brazilian users. */
export const DEFAULT_LOCALE: AppLocale = 'pt';

export function isSupportedLocale(value: string | undefined | null): value is AppLocale {
  return (SUPPORTED_LOCALES as readonly string[]).includes(value ?? '');
}

/**
 * Resolution order: the user's cookie choice wins, then the
 * build-time NEXT_PUBLIC_APP_LOCALE (deployments that pin a language),
 * then Portuguese. Invalid values are skipped, never returned —
 * next-intl also uses the locale for formatting.
 */
export function resolveLocale(
  cookieValue: string | undefined | null,
  envValue: string | undefined | null,
): AppLocale {
  if (isSupportedLocale(cookieValue)) return cookieValue;
  if (isSupportedLocale(envValue)) return envValue;
  return DEFAULT_LOCALE;
}
