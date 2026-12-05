"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import Link from "next/link";
import { Settings, UserRound } from "lucide-react";
import { SidebarMenu, SidebarMenuItem, SidebarMenuButton, useSidebar } from "@/components/ui/sidebar";
import { useWorkspaceNavigation } from "../workspace-navigation";

export function NavUser({user}: {readonly user: {readonly name: string; readonly email: string; readonly avatar: string}}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const {inSettings, openSettings, returnToWorkbench} = useWorkspaceNavigation();
  const {isMobile, setOpenMobile} = useSidebar();
  const closeMobile = () => {if (isMobile) setOpenMobile(false);};
  return (
    <SidebarMenu className="gatyusha-rail-footer">
      <SidebarMenuItem>
        <SidebarMenuButton
          onClick={() => {if (inSettings) returnToWorkbench(); else openSettings(); closeMobile();}}
          aria-label={tr("设置")}
          aria-pressed={inSettings}
          isActive={inSettings}
          tooltip={{children: "设置", className: "gatyusha-nav-tooltip", sideOffset: 18}}
        >
          <Settings />
          <span data-nav-label>{tr("设置")}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      <SidebarMenuItem>
        <SidebarMenuButton asChild tooltip={{children: `账户 · ${user.name}`, className: "gatyusha-nav-tooltip", sideOffset: 18}}>
          <Link prefetch={false} href="/system/account" aria-label={tr("账户")} onClick={closeMobile}>
            <UserRound />
            <span data-nav-label>{tr("账户")}</span>
          </Link>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
