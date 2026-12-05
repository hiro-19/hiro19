"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { GuideReader } from "@/components/user-guide";
import { WorkspaceHeader } from "@/components/workspace-header";
import { guideTopic } from "@/lib/user-guide";

function HelpPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const params = useSearchParams(),
    router = useRouter();
  const location = { topic: guideTopic(params.get("topic") ?? "quickstart").id, section: params.get("section") ?? "" };
  return (
    <div className="guide-page">
      <WorkspaceHeader title={tr("使用说明")} compact />
      <GuideReader
        location={location}
        onNavigate={(topic, section = "") => {
          const query = new URLSearchParams({ topic });
          if (section) query.set("section", section);
          router.push("/help/?" + query.toString(), { scroll: false });
        }}
      />
    </div>
  );
}
export default function Page() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <React.Suspense fallback={<p role="status">{tr("正在加载说明")}</p>}>
      <HelpPage />
    </React.Suspense>
  );
}
