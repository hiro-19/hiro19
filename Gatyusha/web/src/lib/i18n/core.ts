import { createInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import zh from "@/locales/zh-CN.json";
import en from "@/locales/en.json";
import { LOCALES, resolveLocale, type UILocale } from "./locales";
export const uiI18n = createInstance();
void uiI18n
  .use(initReactI18next)
  .init({
    lng: "zh-CN",
    fallbackLng: "en",
    supportedLngs: [...LOCALES],
    load: "currentOnly",
    ns: ["ui", "guide"],
    defaultNS: "ui",
    keySeparator: false,
    nsSeparator: false,
    initAsync: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
    resources: { "zh-CN": { ui: zh.messages, guide: zh.guides }, en: { ui: en.messages, guide: en.guides } },
  });
export function getUILocale(): UILocale {
  return resolveLocale(uiI18n.resolvedLanguage ?? uiI18n.language ?? "zh-CN");
}
export function tr<T>(source: T, values?: Record<string, unknown>): T extends string ? string : T;
export function tr(source: unknown, values?: Record<string, unknown>) {
  if (typeof source !== "string") return source;
  return String(uiI18n.t(source, { ...values, defaultValue: source }));
}
const loaders = {
  ja: () => import("@/locales/ja.json"),
  ko: () => import("@/locales/ko.json"),
  ar: () => import("@/locales/ar.json"),
  es: () => import("@/locales/es.json"),
  el: () => import("@/locales/el.json"),
  hi: () => import("@/locales/hi.json"),
};
const pending = new Map<UILocale, Promise<void>>();
export async function loadLanguage(locale: UILocale) {
  if (uiI18n.hasResourceBundle(locale, "ui")) return;
  let operation = pending.get(locale);
  if (!operation) {
    operation = (async () => {
      const data = (await loaders[locale as keyof typeof loaders]()).default;
      uiI18n.addResourceBundle(locale, "ui", data.messages, true, true);
      uiI18n.addResourceBundle(locale, "guide", data.guides, true, true);
    })().finally(() => pending.delete(locale));
    pending.set(locale, operation);
  }
  await operation;
}
export function uiDate(value: string | number | Date, options?: Intl.DateTimeFormatOptions) {
  return new Date(value).toLocaleString(getUILocale(), options);
}
export function uiNumber(value: number, options?: Intl.NumberFormatOptions) {
  return new Intl.NumberFormat(getUILocale(), options).format(value);
}
