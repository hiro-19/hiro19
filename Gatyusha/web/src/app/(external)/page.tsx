"use client";

import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";
import { redirect } from "next/navigation";

export default function Home() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  redirect("/function/tasks");
  return <>{tr("Coming Soon")}</>;
}
