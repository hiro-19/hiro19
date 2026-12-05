"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import {api} from "@/lib/api";
import type {OrchestrationState} from "@/lib/types";
import {Button} from "@/components/ui/button";
import {HelpButton} from "@/components/user-guide";
export function TaskOrchestrationStatus({taskId}:{taskId:string}){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const [state,setState]=React.useState<OrchestrationState|null>(null),[error,setError]=React.useState(false),[open,setOpen]=React.useState(false);
 React.useEffect(()=>{let alive=true;const load=()=>{if(document.visibilityState==="hidden")return;api.taskOrchestration(taskId).then(v=>{if(alive){setState(v);setError(false);}}).catch(()=>{if(alive)setError(true);});};load();const t=setInterval(load,8000);return()=>{alive=false;clearInterval(t);};},[taskId]);
 if(error)return <div className="text-xs text-muted-foreground py-2">{tr("编排状态暂不可用")}</div>;
 if(!state)return null;
 const caps=state.capabilities.filter(v=>v.state==="active"),conflicts=state.conflicts.filter(v=>v.state==="pending"),verified=state.verifications.filter(v=>v.state==="verified");
 if(!state.capabilities.length&&!state.conflicts.length&&!state.verifications.length&&!state.corrections.length)return null;
 return <section className="col-span-full border-b border-border/60 py-3 text-sm" aria-label={tr("执行校准")}>
  <div className="flex flex-wrap items-center gap-x-5 gap-y-2"><span className="inline-flex items-center gap-1 font-medium">{tr("执行校准")}<HelpButton compact topic="experiences" section="任务内执行校准" label={tr("执行校准说明")} /></span><span className="text-muted-foreground">{tr("可用能力")}{" "}<b className="text-foreground">{state.summary?.active_capabilities??caps.length}</b></span><span className="text-muted-foreground">{tr("待校准")}{" "}<b className={conflicts.length?"text-amber-500":"text-foreground"}>{state.summary?.pending_conflicts??conflicts.length}</b></span><span className="text-muted-foreground">{tr("已修订")}{" "}<b className="text-foreground">{state.summary?.corrections??state.corrections.length}</b></span><span className="text-muted-foreground">{tr("独立复核")}{" "}<b className="text-foreground">{state.summary?.verified_findings??verified.length} / {state.summary?.review_findings??state.verifications.length}</b></span><Button size="sm" variant="ghost" onClick={()=>setOpen(!open)} aria-expanded={open}>{open?tr("收起"):tr("查看进展")}</Button></div>
  {open&&<div className="mt-3 space-y-2 text-xs text-muted-foreground">
   {caps.slice(0,6).map(v=><div key={v.id} className="flex flex-wrap gap-2"><span className="text-foreground">{v.principal||v.kind}</span><span className="break-all">{v.scope_url}</span><span>{tr("已交接增量检查 #")}{v.followup_intent_id}</span></div>)}
   {conflicts.slice(0,4).map(v=><div key={v.id}>{tr("事实 #")}{v.fact_a} {" "}{tr("与 #")}{v.fact_b} {" "}{tr("待校准 · 复核意图 #")}{v.review_intent_id}</div>)}
   {state.corrections.slice(0,3).map(v=><div key={v.id}>{tr("事实 #")}{v.fact_id} {" "}{tr("已由新证据 #")}{v.evidence_id} {" "}{tr("修订 ·")}{" "}{v.affected_ids.length} {" "}{tr("项关联结果待核对")}</div>)}
   {state.verifications.slice(0,5).map(v=><div key={v.id}>{tr("发现 #")}{v.finding_id} · {tr({pending:"待独立复核",running:"独立复核中",verified:"已独立验证",not_reproduced:"本轮未复现",needs_evidence:"待补证",superseded:"原证据已更新"}[v.state])??v.state}</div>)}
  </div>}
 </section>;
}
