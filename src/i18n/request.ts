import { cookies } from 'next/headers';
import { getRequestConfig } from 'next-intl/server';
import { LOCALE_COOKIE, resolveLocale } from './locales';

export default getRequestConfig(async () => {
  // Per-user language: the selector writes NEXT_LOCALE; deployments may
  // still pin NEXT_PUBLIC_APP_LOCALE as the fallback. Default is
  // Portuguese. An invalid value must not be returned alongside a
  // fallback catalogue: next-intl uses the locale for formatting as
  // well as dictionary lookup.
  const cookieLocale = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = resolveLocale(cookieLocale, process.env.NEXT_PUBLIC_APP_LOCALE);

  let messages;
  try {
    messages = (await import(`../../messages/${locale}.json`)).default;
  } catch {
    // Fallback to English if a supported dictionary is unavailable.
    messages = (await import(`../../messages/en.json`)).default;
  }

  return {
    locale,
    messages,
  };
});
