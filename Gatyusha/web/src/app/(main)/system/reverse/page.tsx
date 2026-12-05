"use client";

import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";
import {SettingsPage} from "@/components/settings-layout";
import {ReverseAnalysisSettings} from "@/components/reverse-analysis";
export default function ReversePage(){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();return <SettingsPage title={tr("逆向与代码分析")}><ReverseAnalysisSettings/></SettingsPage>;}
