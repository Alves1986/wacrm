// The locale numbers and money are written in. Follows
// NEXT_PUBLIC_APP_LOCALE and defaults to pt-BR like the UI; formatting
// with the runtime default instead showed "R$2,500" in a Portuguese
// build and could differ between server and browser (hydration
// mismatch). Note: this does not follow the per-user NEXT_LOCALE
// cookie yet — currency stays in the deployment default.
const BY_APP_LOCALE: Record<string, string> = {
  pt: "pt-BR",
  en: "en-US",
  es: "es",
  ko: "ko-KR",
};

export const APP_FORMAT_LOCALE: string | undefined =
  BY_APP_LOCALE[process.env.NEXT_PUBLIC_APP_LOCALE ?? ""] ?? "pt-BR";
