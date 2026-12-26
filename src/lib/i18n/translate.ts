import { createTranslator } from 'next-intl';
import activeMessages from '@app-messages';

/**
 * Translator for code that runs outside React — API route handlers,
 * validators shared by client and server, starter templates, and so on.
 * Components should keep using `useTranslations` / `getTranslations`.
 *
 * The UI locale is per-user (NEXT_LOCALE cookie, see
 * src/i18n/request.ts), but this synchronous helper cannot read the
 * request cookie, so API messages follow NEXT_PUBLIC_APP_LOCALE and
 * default to Portuguese like the UI. One catalogue per process.
 */

type Catalogue = Record<string, unknown>;

function loadCatalogue(): { locale: string; messages: Catalogue } {
  const env = process.env.NEXT_PUBLIC_APP_LOCALE ?? '';
  const locale = ['en', 'pt', 'es', 'ko'].includes(env) ? env : 'pt';
  return { locale, messages: activeMessages as Catalogue };
}

let cached: { locale: string; messages: Catalogue } | null = null;

export type TranslateValues = Record<string, string | number | Date>;
export type Translate = (key: string, values?: TranslateValues) => string;

/**
 * Returns a `t(key, values)` bound to `namespace` (e.g. `'Api'`,
 * `'Validation.flows'`). Messages use ICU syntax like the rest of the
 * catalogue; literal WhatsApp `{{1}}` must be passed in as a value.
 */
export function getT(namespace: string): Translate {
  cached ??= loadCatalogue();
  const t = createTranslator({
    locale: cached.locale,
    messages: cached.messages,
    namespace: namespace as never,
  }) as unknown as (key: string, values?: TranslateValues) => string;
  return (key, values) => t(key, values);
}
