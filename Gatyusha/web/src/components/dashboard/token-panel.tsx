"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import {Bar,BarChart,CartesianGrid,XAxis,YAxis} from "recharts";
import {ArrowUpRight,ChevronLeft,ChevronRight,Info,Zap} from "lucide-react";
import {Button} from "@/components/ui/button";
import {ChartContainer,ChartTooltip,ChartTooltipContent,type ChartConfig} from "@/components/ui/chart";
import {Sheet,SheetContent,SheetHeader,SheetTitle,SheetDescription} from "@/components/ui/sheet";
import {api} from "@/lib/api";
import type {DashboardUsage,MeterFilters,UsageCallPage} from "@/lib/types";
import {summarizeTokenUsage} from "@/lib/token-usage";
export const formatTokens=(n:number)=>n>=1e9?(n/1e9).toFixed(2)+"B":n>=1e6?(n/1e6).toFixed(2)+"M":n>=1000?(n/1000).toFixed(1)+"k":n.toLocaleString(getUILocale());
const exact=(n:number)=>Number(n).toLocaleString(getUILocale());
const sourceNames:Record<string,string>={all:"全部来源",task:"测试任务",modeling:"业务建模",conversation:"平台对话",other:"其他调用"};
const series={
 input_tokens:{get label() { return tr("未缓存输入"); },color:"#6495ed"},
 cache_read_tokens:{get label() { return tr("缓存读取"); },color:"#38b89b"},
 cache_write_tokens:{get label() { return tr("缓存写入"); },color:"#e8ae56"},
 output_tokens:{get label() { return tr("输出"); },color:"#a18ae8"},
} satisfies ChartConfig;
const defaultFilters:MeterFilters={profile:"all",source:"all",task:""};
export const TokenPanel=React.memo(function TokenPanel({usage,days,filters,loading,error,onDays,onFilters,retry}:{
 usage:DashboardUsage|null;days:number;filters:MeterFilters;loading:boolean;error:string;
 onDays:(n:number)=>void;onFilters:(f:MeterFilters)=>void;retry:()=>void;
}){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const [open,setOpen]=React.useState(false),[page,setPage]=React.useState(1),[calls,setCalls]=React.useState<UsageCallPage>();
 const [callError,setCallError]=React.useState(""),[callsLoading,setCallsLoading]=React.useState(false);
 React.useEffect(()=>{
  if(!open)return;
  const abort=new AbortController();setCallError("");setCalls(undefined);setCallsLoading(true);
  api.usageCalls(days,filters,page,abort.signal).then(setCalls).catch(e=>{if(!abort.signal.aborted)setCallError((e as Error).message);}).finally(()=>{if(!abort.signal.aborted)setCallsLoading(false);});
  return()=>abort.abort();
 },[open,page,days,filters]);
 const [options,setOptions]=React.useState<{profiles:DashboardUsage["profiles"];tasks:DashboardUsage["tasks"]}>({profiles:[],tasks:[]});
 React.useEffect(()=>{if(usage)setOptions({profiles:usage.profiles,tasks:usage.tasks});},[usage]);
 const summary=usage?.summary;
 const normalized=summarizeTokenUsage({input:summary?.input_tokens??0,output:summary?.output_tokens??0,cacheRead:summary?.cache_read_tokens??0,cacheWrite:summary?.cache_write_tokens??0});
 const metrics=[
  {label:tr("总 Token"),value:normalized.total,key:"total_tokens",sub:summary?exact(summary.calls)+" 次调用 · "+exact(summary.tasks)+" 个关联任务":"等待计量数据"},
  {label:tr("总输入"),value:normalized.totalInput,key:"input_tokens",sub:"含缓存读取与写入"},
  {label:tr("输出"),value:normalized.output,key:"output_tokens",sub:"模型生成的 Token"},
  {label:tr("缓存命中率"),value:normalized.cacheHitPercent,key:"cache_rate",sub:"缓存读取 / 总输入"},
 ];
 return <section className="dash-panel dash-token" aria-label={tr("Token 用量分析")}>
  <div className="dash-panel-head">
   <div><h2><Zap/>{tr("模型用量")}</h2><p>{tr("按实际调用计量 · 上海时间")}<span title={tr("只汇总 llm_usage 调用账本，不叠加任务或对话的活动汇总。缓存 Token 计入总输入。")}><Info className="inline size-3 ms-1"/></span></p></div>
   <Button variant="outline" size="sm" onClick={()=>{setPage(1);setOpen(true);}} disabled={!usage||loading}>{tr("用量明细")}<ArrowUpRight className="size-3.5"/></Button>
  </div>
  <div className="dash-token-controls">
   <div className="dash-periods" aria-label={tr("用量时间范围")}>{[[7,"7天"],[30,"30天"],[90,"3个月"],[180,"6个月"],[365,"一年"],[0,"全部"]] .map(([n,label])=><button type="button" key={n} aria-pressed={days===n} onClick={()=>onDays(Number(n))}>{tr(label)}</button>)}</div>
   <div className="dash-token-selects">
    <select aria-label={tr("用量模型配置")} value={filters.profile} onChange={e=>onFilters({...filters,profile:e.target.value})}>
     <option value="all">{tr("全部模型配置")}</option>{(usage?.profiles??options.profiles).map(p=><option key={p.key} value={p.key}>{p.name}</option>)}
    </select>
    <select aria-label={tr("用量来源")} value={filters.source} onChange={e=>onFilters({...filters,source:e.target.value,task:""})}>{Object.entries(sourceNames).map(([k,v])=><option key={k} value={k}>{tr(v)}</option>)}</select>
    <select aria-label={tr("用量关联任务")} value={filters.task} onChange={e=>onFilters({...filters,task:e.target.value})}><option value="">{tr("全部关联任务")}</option>{(usage?.tasks??options.tasks).map(t=><option key={t.id} value={t.id}>#{t.id} · {t.name}</option>)}</select>
    {(filters.profile!=="all"||filters.source!=="all"||filters.task)&&<button className="dash-reset" onClick={()=>onFilters(defaultFilters)}>{tr("重置")}</button>}
   </div>
  </div>
  {error&&<div className="dash-inline-error" role="alert">{tr("用量暂时无法更新。")}<Button size="sm" variant="ghost" onClick={retry}>{tr("重试")}</Button></div>}
  <div className="dash-token-metrics" aria-busy={loading}>{metrics.map(m=><div key={m.key} data-testid={"meter-"+m.key}>
   <span>{m.label}</span><strong title={m.key==="cache_rate"?m.value+"%":exact(m.value)}>{!usage?"—":m.key==="cache_rate"?m.value+"%":formatTokens(m.value)}</strong><small title={m.key==="total_tokens"?tr("关联任务含业务建模及已删除的历史任务，按调用归属去重"):undefined}>{m.sub}</small>
  </div>)}</div>
  <div className="dash-chart-meta"><div className="dash-chart-legend">{Object.entries(series).filter(([key])=>key!=="cache_write_tokens"||normalized.cacheWrite>0).map(([key,s])=><span key={key}><i style={{background:s.color}}/>{s.label}</span>)}</div>
   <span>{usage?usage.period.start+" — "+usage.period.end:loading?tr("正在读取账本…"):tr("暂无数据")}</span>
  </div>
  {usage&&summary?.calls? <ChartContainer config={series} className="dash-token-chart h-[260px] w-full min-w-0 aspect-auto" aria-label={tr("每日 Token 趋势")}>
   <BarChart data={usage.daily} margin={{top:12,right:6,bottom:4,left:0}} maxBarSize={24}>
    <CartesianGrid vertical={false} strokeDasharray="3 4"/>
    <XAxis dataKey="date" tickFormatter={v=>String(v).slice(5)} tickLine={false} axisLine={false} tickMargin={10} minTickGap={38}/>
    <YAxis width={56} tickFormatter={v=>Number(v)>=1e6?(Number(v)/1e6).toLocaleString(getUILocale(),{maximumFractionDigits:1})+"M":formatTokens(Number(v))} tickLine={false} axisLine={false}/>
    <ChartTooltip content={<ChartTooltipContent labelFormatter={v=>String(v)} formatter={(value,name)=><div className="flex w-full items-center justify-between gap-5"><span>{series[name as keyof typeof series]?.label??name}</span><strong className="tabular-nums">{exact(Number(value))}</strong></div>}/>}/>
    <Bar isAnimationActive={false} dataKey="input_tokens" stackId="tokens" fill="var(--color-input_tokens)" radius={[0,0,0,0]}/>
    <Bar isAnimationActive={false} dataKey="cache_read_tokens" stackId="tokens" fill="var(--color-cache_read_tokens)"/>
    {normalized.cacheWrite>0&&<Bar isAnimationActive={false} dataKey="cache_write_tokens" stackId="tokens" fill="var(--color-cache_write_tokens)"/>}
    <Bar isAnimationActive={false} dataKey="output_tokens" stackId="tokens" fill="var(--color-output_tokens)" radius={[3,3,0,0]}/>
   </BarChart>
  </ChartContainer>:<div className="dash-empty dash-token-empty">{loading?tr("正在读取用量…"):error?tr("用量暂不可用"):tr("所选范围没有调用记录")}</div>}
  <div className="dash-token-foot"><span>{usage?.period.available_since?tr("账本记录始于 ")+usage.period.available_since:tr("仅统计已记录的调用")} {" "}{tr("· 历史导入活动未合并")}</span><span>{summary?.failed_calls?exact(summary.failed_calls)+tr(" 次异常调用，已返回的用量仍计入总数"):tr("总量与每日趋势使用相同筛选")}</span></div>
  <Sheet open={open} onOpenChange={setOpen}><SheetContent side="right" className="data-[side=right]:w-full data-[side=right]:sm:max-w-4xl w-full">
   <SheetHeader><SheetTitle>{tr("用量明细")}</SheetTitle><SheetDescription>{usage?.period.start} — {usage?.period.end} {" "}{tr("· 当前筛选 · 每次调用仅计一次")}</SheetDescription></SheetHeader>
   <div className="min-h-0 flex-1 overflow-auto px-4">
    {callError?<div className="dash-empty" role="alert">{callError}</div>:callsLoading?<div className="dash-empty">{tr("正在读取调用…")}</div>:<table className="dash-usage-table"><thead><tr>{["调用时间","配置 / 模型","来源","总量","未缓存输入","缓存读取","缓存写入","输出"].map(h=><th key={h}>{tr(h)}</th>)}</tr></thead><tbody>
     {calls?.items.map(c=><tr key={c.id}><td>{new Date(c.ts).toLocaleString(getUILocale(),{timeZone:"Asia/Shanghai",hour12:false})}<small>{c.status==="error"?tr("异常调用"):tr("已记录")}</small></td><td>{c.profile_name}<small>{c.model}</small></td><td>{tr(sourceNames[c.source])??c.source}<small>{c.task_name||(c.task_id?tr("任务 #")+c.task_id:tr("未关联任务"))}</small></td>{[c.total_tokens,c.input_tokens,c.cache_read_tokens,c.cache_write_tokens,c.output_tokens].map((v,i)=><td key={i} className="tabular-nums">{exact(v)}</td>)}</tr>)}
     {calls?.items.length===0&&<tr><td colSpan={8} className="py-8 text-center">{tr("没有符合筛选的调用")}</td></tr>}
    </tbody></table>}
   </div><div className="flex items-center justify-between border-t p-4 text-xs text-muted-foreground"><span>{callsLoading?tr("正在读取…"):tr("共 ")+(calls?.total??0)+tr(" 次调用")}</span><div className="flex items-center gap-2">
    <Button size="icon-sm" variant="outline" aria-label={tr("上一页用量")} disabled={callsLoading||page===1} onClick={()=>setPage(p=>p-1)}><ChevronLeft/></Button><span>{page} / {Math.max(1,Math.ceil((calls?.total??0)/25))}</span>
    <Button size="icon-sm" variant="outline" aria-label={tr("下一页用量")} disabled={callsLoading||!calls||page*25>=calls.total} onClick={()=>setPage(p=>p+1)}><ChevronRight/></Button></div></div>
  </SheetContent></Sheet>
 </section>;
});
