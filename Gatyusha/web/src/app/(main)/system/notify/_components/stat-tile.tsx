"use client";

import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

export function StatTile({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: string }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <div className="settings-stat">
        <p className="text-muted-foreground text-xs">{label}</p>
        <p className={`text-lg font-semibold ${tone === "red" ? "text-rose-600" : ""}`}>{value}</p>
        {hint && <p className={`text-xs ${tone === "red" ? "text-rose-600" : "text-muted-foreground"}`}>{hint}</p>}
      </div>
  );
}

// formatBacklog 把积压毫秒数渲染成人看得懂的量级。
export function formatBacklog(ms: number): string {
  if (!ms) return "—";
  if (ms < 60_000) return tr("{{v0}} 秒", {v0: Math.round(ms / 1000)});
  if (ms < 3_600_000) return tr("{{v0}} 分钟", {v0: Math.round(ms / 60_000)});
  return tr("{{v0}} 小时", {v0: (ms / 3_600_000).toFixed(1)});
}
