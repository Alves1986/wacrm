"use client";

import { useLocale, useTranslations } from "next-intl";
import { Check, Languages } from "lucide-react";

import {
  LOCALE_COOKIE,
  SUPPORTED_LOCALES,
  type AppLocale,
} from "@/i18n/locales";
import { cn } from "@/lib/utils";

/**
 * Language picker. Writes the NEXT_LOCALE cookie (read server-side in
 * src/i18n/request.ts) and reloads so every server and client
 * component re-renders in the chosen language immediately. A full
 * reload (not router.refresh) also re-reads build-time catalogue
 * consumers and avoids stale client caches in the old language.
 * One year, lax, path=/ — a preference, not a credential.
 */
export function setLocaleCookie(locale: AppLocale) {
  document.cookie = `${LOCALE_COOKIE}=${locale}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`;
}

export function LanguageSelector({ compact = false }: { compact?: boolean }) {
  const t = useTranslations("Settings.appearance");
  const locale = useLocale();

  const pick = (next: AppLocale) => {
    if (next === locale) return;
    setLocaleCookie(next);
    window.location.reload();
  };

  if (compact) {
    return (
      <div className="flex items-center justify-center gap-1" role="radiogroup" aria-label={t("language")}>
        <Languages className="mr-1 h-4 w-4 text-muted-foreground" aria-hidden />
        {SUPPORTED_LOCALES.map((l) => (
          <button
            key={l}
            type="button"
            role="radio"
            aria-checked={l === locale}
            aria-label={t("useLanguage", { language: t(`languages.${l}`) })}
            onClick={() => pick(l)}
            className={cn(
              "rounded-md px-2 py-1 text-xs font-medium transition-colors",
              l === locale
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-muted/40 hover:text-foreground",
            )}
          >
            {t(`languages.${l}`)}
          </button>
        ))}
      </div>
    );
  }

  return (
    <div
      role="radiogroup"
      aria-label={t("language")}
      className="grid max-w-md grid-cols-2 gap-3"
    >
      {SUPPORTED_LOCALES.map((l) => {
        const isActive = l === locale;
        return (
          <button
            key={l}
            type="button"
            role="radio"
            aria-checked={isActive}
            aria-label={t("useLanguage", { language: t(`languages.${l}`) })}
            onClick={() => pick(l)}
            className={cn(
              "flex items-center gap-3 rounded-lg border bg-card p-4 text-left transition-colors",
              isActive
                ? "border-primary/60 ring-2 ring-primary/40"
                : "border-border hover:bg-muted/40",
            )}
          >
            <span className="flex-1 text-sm font-semibold text-foreground">
              {t(`languages.${l}`)}
            </span>
            {isActive && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
                <Check className="h-3 w-3" />
                {t("active")}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
