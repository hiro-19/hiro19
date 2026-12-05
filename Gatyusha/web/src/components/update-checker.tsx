"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { tr } from "@/lib/i18n/core";

/** Notification only: installation always requires an explicit click in settings. */
export function UpdateChecker() {
  const router = useRouter();
  React.useEffect(() => {
    let alive = true,
      flight = false;
    async function check() {
      if (flight) return;
      flight = true;
      try {
        const info = await api.checkUpdate();
        if (
          alive &&
          info.has_update &&
          info.latest &&
          sessionStorage.getItem("gatyusha_release_seen") !== info.latest
        ) {
          sessionStorage.setItem("gatyusha_release_seen", info.latest);
          toast.info(tr("发现新版本 {{v0}}", { v0: info.latest }), {
            action: { label: tr("前往更新"), onClick: () => router.push("/system/settings/?section=updates") },
          });
        }
      } catch {
      } finally {
        flight = false;
      }
    }
    const initial = setTimeout(() => void check(), 5000),
      timer = setInterval(() => void check(), 30 * 60 * 1000);
    return () => {
      alive = false;
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [router]);
  return null;
}
