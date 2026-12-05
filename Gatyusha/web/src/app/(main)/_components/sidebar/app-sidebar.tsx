"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import type { ComponentProps } from "react";
import Link from "next/link";
import { Settings2 } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarHeader,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  useSidebar,
} from "@/components/ui/sidebar";
import { APP_CONFIG } from "@/config/app-config";
import { workbenchItems } from "@/navigation/sidebar/sidebar-items";
import { useWorkspaceNavigation } from "../workspace-navigation";
import { NavMain } from "./nav-main";
export function AppSidebar(props: ComponentProps<typeof Sidebar>) {
  "use no memo"; // Locale lookups depend on the active external language store.

  const {dir}=useUILanguage();
  const { inSettings, openSettings } = useWorkspaceNavigation();
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <Sidebar {...props} side={dir==="rtl"?"right":"left"} dir={dir} variant="sidebar" collapsible="icon" className="gatyusha-main-sidebar" aria-label={tr("主导航")}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild tooltip={APP_CONFIG.name}>
              <Link prefetch={false} href="/dashboard/" aria-label={APP_CONFIG.name}>
                <img src="/brand/mark.svg" alt="" width={30} height={30} />
                <span data-nav-label className="font-semibold text-[15px]">
                  {APP_CONFIG.name}
                </span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <NavMain items={workbenchItems} />
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu className="main-navigation-actions">
          <SidebarMenuItem>
            <SidebarMenuButton
              aria-label={tr("设置")}
              isActive={inSettings}
              aria-current={inSettings ? "page" : undefined}
              onClick={() => {
                openSettings();
                if (isMobile) setOpenMobile(false);
              }}
              tooltip={tr("设置")}
            >
              <Settings2 />
              <span data-nav-label>{tr("设置")}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
