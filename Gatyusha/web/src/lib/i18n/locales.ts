export const LOCALES = ["zh-CN", "en", "ja", "ko", "ar", "es", "el", "hi"] as const;
export type UILocale = (typeof LOCALES)[number];
export const LANGUAGE_STORAGE_KEY = "gatyusha_ui_language";
export const LANGUAGE_NAMES: Record<UILocale, string> = {
  "zh-CN": "简体中文",
  en: "English",
  ja: "日本語",
  ko: "한국어",
  ar: "العربية",
  es: "Español",
  el: "Ελληνικά",
  hi: "हिन्दी",
};
export function resolveLocale(value: unknown): UILocale {
  if (typeof value !== "string") return "en";
  const normalized = value.replace(/_/g, "-").toLowerCase();
  if (normalized === "zh" || normalized.startsWith("zh-")) return "zh-CN";
  const base = normalized.split("-")[0];
  return LOCALES.includes(base as UILocale) ? (base as UILocale) : "en";
}
export function directionFor(locale: UILocale): "rtl" | "ltr" {
  return locale === "ar" ? "rtl" : "ltr";
}
