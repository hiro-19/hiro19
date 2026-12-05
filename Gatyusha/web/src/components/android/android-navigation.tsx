"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";

import { ArrowLeft, ChevronRight, List, Settings2, Smartphone } from "lucide-react";

import { MOCK } from "@/lib/mock/enabled";

import styles from "./android-navigation.module.css";
import { useConfiguredAndroidDevice } from "./device-inventory";
import { useServerAndroidSelection } from "./server-device";

export const androidPaths = {
  devices: "/system/devices/android",
  settings: "/system/devices/android/settings",
  debug: "/system/devices/android/debug",
};

export function androidHref(view: keyof typeof androidPaths, context: { taskId?: string } = {}) {
  const params = new URLSearchParams();
  if (view === "debug" && context.taskId) {
    params.set("id", context.taskId);
    params.set("tab", "android");
    return `/function/tasks/detail?${params}`;
  }
  if (context.taskId) params.set("task", context.taskId);
  return `${androidPaths[view]}${params.size ? `?${params}` : ""}`;
}

export function AndroidNavigation() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const pathname = usePathname().replace(/\/$/, "");
  const params = useSearchParams();
  const taskId = params.get("task") ?? undefined;
  const { device } = useConfiguredAndroidDevice();
  const serverSelection = useServerAndroidSelection();
  const configuredName = MOCK ? device?.name : (serverSelection.name ?? null);
  const isDevices = pathname === androidPaths.devices;
  const context = { taskId };
  const view = pathname.endsWith("/settings") ? "settings" : "debug";

  return (
    <div className={styles.navigation}>
      <nav className={styles.breadcrumb} aria-label={tr("当前位置")}>
        <span>{tr("系统管理")}</span>
        <ChevronRight size={12} />
        <span>{tr("设备管理")}</span>
        <ChevronRight size={12} />
        {isDevices ? (
          <span aria-current="page">{tr("安卓设备管理")}</span>
        ) : (
          <>
            <Link href={androidHref("devices", { taskId })}>{tr("安卓设备管理")}</Link>
            <ChevronRight size={12} />
            <span aria-current="page">{view === "settings" ? tr("运行环境") : tr("设备调试")}</span>
          </>
        )}
      </nav>
      <div className={styles.bar}>
        <nav className={styles.tabs} aria-label={tr("安卓工作区")}>
          {[
            { id: "devices", title: tr("设备列表"), icon: List },
            { id: "settings", title: tr("运行环境"), icon: Settings2 },
            { id: "debug", title: tr("设备调试"), icon: Smartphone },
          ].map((item) => (
            <Link
              key={item.id}
              href={androidHref(item.id as keyof typeof androidPaths, item.id === "devices" ? { taskId } : context)}
              aria-current={pathname === androidPaths[item.id as keyof typeof androidPaths] ? "page" : undefined}
            >
              <item.icon size={14} />
              {item.title}
            </Link>
          ))}
        </nav>
        <div className={styles.context}>
          {configuredName && (
            <span className={styles.device}>
              <Smartphone size={12} />
              {configuredName}
            </span>
          )}
          {!MOCK && !configuredName && !serverSelection.loading && (
            <span className={styles.device}>{tr("尚未配置测试设备")}</span>
          )}
          {taskId && (
            <Link href={androidHref("debug", context)}>
              <ArrowLeft size={13} />
              {tr("返回任务")}</Link>
          )}
        </div>
      </div>
    </div>
  );
}
