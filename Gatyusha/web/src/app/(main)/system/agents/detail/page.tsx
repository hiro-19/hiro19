"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";

import Link from "next/link";
import { useSearchParams } from "next/navigation";

import { ArrowLeftIcon } from "lucide-react";

import { WorkspaceHeader } from "@/components/workspace-header";
import { AgentEditor } from "@/components/agent-editor";
import { Button } from "@/components/ui/button";

// Deep-link editor page for one agent. The primary flow is the drawer on
// /system/agents; this page reuses the same AgentEditor component full-width so a
// direct URL (or an external link) still opens the editor.
function AgentDetailInner() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const searchParams = useSearchParams();
  const key = searchParams.get("key") ?? "";

  return (
    <div className="settings-workspace flex flex-1 flex-col gap-4">
      <WorkspaceHeader
        title={tr("数字员工详情")}
        compact
        actions={
          <Button asChild variant="ghost" size="sm">
            <Link href="/system/agents">
              <ArrowLeftIcon className="size-4" />{tr("返回数字员工")}</Link>
          </Button>
        }
      />

      <div className="settings-panel flex min-h-0 flex-1 flex-col">
        <AgentEditor agentKey={key} />
      </div>
    </div>
  );
}

// useSearchParams must sit under a Suspense boundary for static export.
export default function AgentDetailPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <React.Suspense fallback={null}>
      <AgentDetailInner />
    </React.Suspense>
  );
}
