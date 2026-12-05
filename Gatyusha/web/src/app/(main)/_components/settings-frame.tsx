"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import type {ReactNode} from "react";
import Link from "next/link";
import {usePathname} from "next/navigation";
import {settingsItems} from "@/navigation/sidebar/sidebar-items";
export function SettingsFrame({children}:{children:ReactNode}){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const path=usePathname().replace(/\/+$/,"");
 return <div className="settings-frame">
  <nav className="settings-navigation" aria-label={tr("设置分类")}>
   <h1>{tr("设置")}</h1>
   {settingsItems.map(group=><section key={group.id} aria-label={group.label}>
    <h2>{group.label}</h2>
    {group.items.flatMap(item=>item.subItems?item.subItems:[item]).map(item=>{
     const active=path===item.url || path.startsWith(item.url+"/"),Icon=item.icon;
     return <Link prefetch={false} key={item.id} href={item.url} aria-current={active?"page":undefined}>{Icon&&<Icon aria-hidden="true"/>}<span>{item.title}</span></Link>;
    })}
   </section>)}
  </nav>
  <div className="settings-frame-content">{children}</div>
 </div>;
}
