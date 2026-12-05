"use client";
import {tr} from "@/lib/i18n/core";

import {Suspense} from "react";
import {useSearchParams} from "next/navigation";
import {FindingDetail} from "@/components/finding-detail";
function Detail(){
 const params=useSearchParams(),id=params.get("id")??"",contextTaskId=params.get("context_task")??"";
 return <FindingDetail key={id+":"+contextTaskId} id={id} contextTaskId={contextTaskId}/>;
}
export default function FindingDetailPage(){
 return <Suspense fallback={<div className="p-6 text-sm text-muted-foreground">{tr("正在读取发现…")}</div>}><Detail/></Suspense>;
}
