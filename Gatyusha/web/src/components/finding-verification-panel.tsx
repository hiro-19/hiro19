"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import {ShieldCheck} from "lucide-react";
import {api} from "@/lib/api";
import type {FindingVerification} from "@/lib/types";
import {Button} from "@/components/ui/button";
import {HelpButton} from "@/components/user-guide";
const labels:Record<string,string>={get not_reviewed() { return tr("未独立复核"); },get pending() { return tr("待独立复核"); },get running() { return tr("独立复核中"); },get verified() { return tr("已独立验证"); },get not_reproduced() { return tr("本轮未复现"); },get needs_evidence() { return tr("待补证"); },get superseded() { return tr("证据已更新"); }};
export function FindingVerificationPanel({findingId}:{findingId:string}){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const [state,setState]=React.useState<FindingVerification|null>(null),[error,setError]=React.useState(false),[open,setOpen]=React.useState(false);
 React.useEffect(()=>{let alive=true;const load=()=>{if(document.visibilityState==="hidden")return;api.findingVerification(findingId).then(v=>{if(alive){setState(v);setError(false);}}).catch(()=>{if(alive)setError(true);});};load();const t=setInterval(load,8000);return()=>{alive=false;clearInterval(t);};},[findingId]);
 if(error)return <div className="text-xs text-muted-foreground">{tr("独立复核状态暂不可用")}</div>;
 if(!state)return null;const current=state.history.find(v=>Number(v.evidence_version)===state.evidence_version);
 return <section className="rounded-xl border border-border/70 px-4 py-3 text-sm" aria-label={tr("独立复核")}>
  <div className="flex items-center gap-2"><ShieldCheck className="size-4 text-muted-foreground"/><span className="font-medium">{tr("独立复核")}</span><HelpButton compact topic="findings" section="独立复核" label={tr("独立复核说明")} /><span className={state.status==="verified"?"text-emerald-500":"text-muted-foreground"}>{labels[state.status]??state.status}</span>{state.history.length>0&&<Button className="ms-auto" variant="ghost" size="sm" onClick={()=>setOpen(!open)} aria-expanded={open}>{open?tr("收起"):tr("查看依据")}</Button>}</div>
  {open&&<div className="mt-3 space-y-2 text-xs text-muted-foreground">
   {current?.summary&&<p className="whitespace-pre-wrap">{current.summary}</p>}
   {current&&<p>{tr("来源意图 #")}{current.source_intent_id??"—"} {" "}{tr("· 复核意图 #")}{current.review_intent_id??"—"} {" "}{tr("· 证据版本")}{" "}{current.evidence_version}</p>}
   {current&&current.proof_ids.length>0&&<p>{tr("复核事实：")}{current.proof_ids.map(v=>"#"+v).join("、")}</p>}
   {state.status==="not_reproduced"&&<p>{tr("本轮未复现不等同漏洞已修复，原始证据保留。")}</p>}
  </div>}
 </section>;
}
