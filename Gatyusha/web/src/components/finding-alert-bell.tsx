"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import Link from "next/link";

import { Bell, CheckCheck, Settings2, Volume2, VolumeX } from "lucide-react";

import { useFindingAlerts } from "@/components/finding-alert-provider";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "@/components/ui/sidebar";
import { severityLabel } from "@/lib/finding-alerts";

export function FindingAlertBell() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const alerts = useFindingAlerts();
  const unread = alerts.state.items.filter((item) => !item.read).length;
  const soundLabel = !alerts.state.sound ? "开启声音" : "点击激活声音";
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <Popover open={alerts.inboxOpen} onOpenChange={alerts.setInboxOpen}>
          <SidebarMenuButton
            asChild
            tooltip={{ children: "提醒", className: "gatyusha-nav-tooltip", sideOffset: 18 }}
          >
            <PopoverTrigger aria-label={tr("提醒{{v0}}", {v0: unread ? `，${unread} 条未读` : ""})} className="relative">
              <Bell className="size-4" />
              <span data-nav-label>{tr("提醒")}</span>
              {unread > 0 && <span className="finding-alert-badge">{unread > 99 ? "99+" : unread}</span>}
            </PopoverTrigger>
          </SidebarMenuButton>
          <PopoverContent
            side="right"
            align="end"
            sideOffset={14}
            className="w-[320px] max-w-[calc(100vw-24px)] gap-0 overflow-hidden p-0"
            aria-label={tr("发现提醒列表")}
          >
            <div className="flex items-center justify-between border-b px-3 py-2.5">
              <span className="font-medium text-xs">
                {tr("发现提醒")}{unread > 0 && <span className="ms-1.5 text-muted-foreground">{unread}</span>}
              </span>
              <button
                type="button"
                aria-label={tr("全部标为已读")}
                disabled={!unread}
                onClick={alerts.markAll}
                className="rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-30"
              >
                <CheckCheck className="size-3.5" />
              </button>
            </div>
            <div className="max-h-[320px] overflow-y-auto" aria-live="polite">
              {alerts.state.items.length === 0 ? (
                <p className="px-3 py-7 text-center text-muted-foreground text-xs">{tr("暂无新发现")}</p>
              ) : (
                alerts.state.items.map((item) => (
                  <button
                    key={item.finding_id}
                    type="button"
                    onClick={() => alerts.open(item)}
                    className="flex w-full items-start gap-2.5 border-b px-3 py-2.5 text-start last:border-0 hover:bg-muted/60"
                    data-read={!!item.read}
                  >
                    <span
                      className="finding-alert-dot mt-1.5 shrink-0"
                      data-severity={item.severity}
                      style={{ opacity: item.read ? 0.35 : 1 }}
                    />
                    <span className="min-w-0 flex-1">
                      <span
                        className={`block truncate text-xs ${item.read ? "text-muted-foreground" : "font-medium"}`}
                        title={item.name}
                      >
                        {item.name}
                      </span>
                      <span className="mt-1 block truncate text-[11px] text-muted-foreground">
                        {tr(severityLabel[item.severity]) ?? item.severity} {" "}{tr("· 任务 #")}{item.task_id} · {item.task_name}
                      </span>
                    </span>
                  </button>
                ))
              )}
            </div>
            <div className="flex items-center justify-between border-t px-3 py-2 text-[11px] text-muted-foreground">
              <button
                type="button"
                onClick={() => void alerts.enableSound(!alerts.state.sound || !alerts.soundReady)}
                className="flex items-center gap-1.5 hover:text-foreground"
                aria-label={alerts.state.sound && alerts.soundReady ? tr("关闭提醒声音") : tr("开启并试听")}
              >
                {alerts.state.sound ? <Volume2 className="size-3.5" /> : <VolumeX className="size-3.5" />}
                {alerts.state.sound && alerts.soundReady ? tr("声音已开启") : soundLabel}
              </button>
              <Link
                href="/system/notify/"
                onClick={() => alerts.setInboxOpen(false)}
                aria-label={tr("提醒设置")}
                className="rounded p-1 hover:bg-muted"
              >
                <Settings2 className="size-3.5" />
              </Link>
            </div>
            {!alerts.ready && <p className="border-t px-3 py-1.5 text-[10px] text-muted-foreground">{tr("正在连接提醒…")}</p>}
          </PopoverContent>
        </Popover>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
