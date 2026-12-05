"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import {useEffect} from "react";
import {useRouter} from "next/navigation";
export default function Page(){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const router=useRouter();
 useEffect(()=>{router.replace("/system/agents/");},[router]);
 return <p className="p-6 text-sm text-muted-foreground" role="status">{tr("正在打开数字员工…")}</p>;
}
