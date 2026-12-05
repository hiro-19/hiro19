"use client";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { I18nextProvider, useTranslation } from "react-i18next";
import { DirectionProvider } from "@/components/ui/direction";
import { uiI18n, getUILocale, loadLanguage } from "./core";
import { LOCALES, resolveLocale, directionFor, LANGUAGE_STORAGE_KEY, type UILocale } from "./locales";
let revision = 0;
export function useUILanguage() {
  "use no memo"; // i18next mutates its language while retaining the instance identity.
  const { i18n } = useTranslation("ui", { i18n: uiI18n, useSuspense: false });
  const locale = getUILocale();
  return { locale, dir: directionFor(locale), i18n };
}
export async function setUILanguage(locale: UILocale, persist = true) {
  const request = ++revision;
  await loadLanguage(locale);
  if (request !== revision) return;
  await uiI18n.changeLanguage(locale);
  if (request !== revision) return;
  document.documentElement.lang = locale;
  document.documentElement.dir = directionFor(locale);
  if (persist)
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, locale);
    } catch {}
  window.dispatchEvent(new CustomEvent("gatyusha-language-changed", { detail: locale }));
}
export function LanguageProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState<UILocale>("zh-CN"),
    [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const update = () => {
      const next = getUILocale();
      setLocale(next);
      document.documentElement.lang = next;
      document.documentElement.dir = directionFor(next);
    };
    uiI18n.on("languageChanged", update);
    let preferred: UILocale = "en";
    try {
      const saved = localStorage.getItem(LANGUAGE_STORAGE_KEY);
      preferred =
        saved && LOCALES.includes(saved as UILocale)
          ? (saved as UILocale)
          : resolveLocale(navigator.languages?.[0] ?? navigator.language);
    } catch {
      preferred = resolveLocale(navigator.language);
    }
    let disposed = false;
    const fallback = setTimeout(() => {
      void setUILanguage("en", false).finally(() => {
        if (!disposed) setReady(true);
      });
    }, 8000);
    void setUILanguage(preferred, false)
      .catch(() => setUILanguage("en", false))
      .finally(() => {
        clearTimeout(fallback);
        if (!disposed) setReady(true);
      });
    const storage = (event: StorageEvent) => {
      if (event.key === LANGUAGE_STORAGE_KEY && event.newValue && LOCALES.includes(event.newValue as UILocale))
        void setUILanguage(event.newValue as UILocale, false).catch(() => {});
    };
    window.addEventListener("storage", storage);
    return () => {
      disposed = true;
      clearTimeout(fallback);
      uiI18n.off("languageChanged", update);
      window.removeEventListener("storage", storage);
    };
  }, []);
  return (
    <I18nextProvider i18n={uiI18n}>
      <DirectionProvider dir={directionFor(locale)}>
        {ready ? (
          children
        ) : (
          <div className="i18n-initial-loading" role="status" aria-busy="true">
            <span />
            Gatyusha
          </div>
        )}
      </DirectionProvider>
    </I18nextProvider>
  );
}
