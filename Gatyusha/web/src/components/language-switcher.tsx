"use client";
import { useState } from "react";
import { Languages, LoaderCircle } from "lucide-react";
import { LOCALES, LANGUAGE_NAMES, type UILocale } from "@/lib/i18n/locales";
import { useUILanguage, setUILanguage } from "@/lib/i18n/provider";
import { tr } from "@/lib/i18n/core";
export function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  const { locale } = useUILanguage(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function choose(value: string) {
    setBusy(true);
    setError("");
    try {
      await setUILanguage(value as UILocale);
    } catch {
      setError(tr("语言加载失败，请重试"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={compact ? "language-switcher language-switcher-compact" : "language-switcher"}>
      <label>
        <span className="sr-only">{tr("界面语言")}</span>
        {busy ? (
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        ) : (
          <Languages className="size-4" aria-hidden="true" />
        )}
        <select
          aria-label={tr("界面语言")}
          value={locale}
          disabled={busy}
          onChange={(event) => void choose(event.target.value)}
        >
          {LOCALES.map((value) => (
            <option key={value} value={value} lang={value}>
              {LANGUAGE_NAMES[value]}
            </option>
          ))}
        </select>
      </label>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
