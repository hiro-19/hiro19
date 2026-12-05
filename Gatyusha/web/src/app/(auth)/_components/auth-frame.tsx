"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import type {ReactNode} from "react";
import {Moon,Sun} from "lucide-react";
import {usePreferencesStore} from "@/stores/preferences/preferences-provider";
import {persistPreference} from "@/lib/preferences/preferences-storage";
import {LanguageSwitcher} from '@/components/language-switcher';

export function AuthFrame({children}:{children:ReactNode}){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const mode=usePreferencesStore(s=>s.resolvedThemeMode);
 const setMode=usePreferencesStore(s=>s.setThemeMode);
 function toggleTheme(){const next=mode==="dark"?"light":"dark";setMode(next);void persistPreference("theme_mode",next);}
 return <div className="gatyusha-entry">
  <div className="gatyusha-entry-art" aria-hidden="true" />
  <header className="gatyusha-entry-header">
   <div className="gatyusha-entry-brand"><img src="/brand/logo-light.svg" className="gatyusha-brand-wordmark" alt="Gatyusha" width={224} height={70}/></div>
   <div className="gatyusha-entry-actions"><LanguageSwitcher compact/><button type="button" className="gatyusha-entry-theme" onClick={toggleTheme} aria-label={tr("切换明暗主题")} title={tr("切换明暗主题")}><Sun className="gatyusha-entry-sun"/><Moon className="gatyusha-entry-moon"/></button></div>
  </header>
  <main className="gatyusha-entry-main">
   <section className="gatyusha-entry-card" aria-label={tr("账户登录")}>{children}</section>
  </main>

 </div>;
}
