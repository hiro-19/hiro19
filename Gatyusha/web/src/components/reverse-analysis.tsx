"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import { useTaskSectionActive } from "@/components/team-workspace/task-section";
import {SmartphoneIcon,BinaryIcon,RefreshCwIcon,FileCodeIcon,WorkflowIcon,CodeXmlIcon} from "lucide-react";
import {toast} from "sonner";
import {http} from "@/lib/api";
import {SettingsRow,SettingsSection} from "@/components/settings-layout";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Switch} from "@/components/ui/switch";
import {Badge} from "@/components/ui/badge";
import {Sheet,SheetContent,SheetHeader,SheetTitle,SheetDescription} from "@/components/ui/sheet";
import {Select,SelectContent,SelectItem,SelectTrigger,SelectValue} from "@/components/ui/select";
type Settings={index_enabled:boolean;audit_enabled:boolean;service_url:string;service_token_set:boolean;native_concurrency:number};
type Capability={settings:Settings;components:{key:string;name:string;state:string;detail:string}[];resources:{active:number;queued:number;limit:number}};
const labels:Record<string,string>={get available() { return tr("可用"); },get installed() { return tr("已安装"); },get unconnected() { return tr("待连接"); },get missing() { return tr("缺少组件"); },get unconfigured() { return tr("未配置"); },get unreachable() { return tr("不可达"); },get saved() { return tr("已保存"); },get pending() { return tr("待索引"); },get indexed() { return tr("已索引"); },get failed() { return tr("失败"); },get skipped() { return tr("未审计"); },get running() { return tr("分析中"); },get done() { return tr("已完成"); },get timeout() { return tr("超时"); },get stopped() { return tr("已停止"); },get cancel_pending() { return tr("取消中"); },get claimed() { return tr("准备中"); },get stopping() { return tr("停止中"); }};
export function ReverseAnalysisSettings(){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const [data,setData]=React.useState<Capability|null>(null),[draft,setDraft]=React.useState<Settings|null>(null),[token,setToken]=React.useState(""),[busy,setBusy]=React.useState(false),[error,setError]=React.useState("");
 const load=React.useCallback(async(force=false)=>{try{const value=await http<Capability>("/reverse/capabilities"+(force?"?refresh=1":""));setData(value);setDraft(value.settings);setError("");}catch(e){setError((e as Error).message);}},[]);
 React.useEffect(()=>{void load();},[load]);
 async function save(){if(!draft)return;setBusy(true);try{const value=await http<Capability>("/reverse/capabilities",{method:"PUT",body:JSON.stringify({...draft,service_token_set:undefined,...(token?{service_token:token}:{})})});setData(value);setDraft(value.settings);setToken("");toast.success(tr("分析配置已保存"));}catch(e){toast.error((e as Error).message);}finally{setBusy(false);}}
 return <SettingsSection title={tr("分析配置")}>
  <div className="flex items-center justify-between pb-3"><span className="text-xs text-muted-foreground">{error||tr("由 Worker 按任务需要调用。")}</span><Button size="sm" variant="ghost" disabled={busy} onClick={()=>void load(true)}><RefreshCwIcon className="size-4"/>{tr("检测")}</Button></div>
  {data?.components.map(item=>{const Icon=({rea:CodeXmlIcon,native:BinaryIcon,android:SmartphoneIcon,protocol:WorkflowIcon,whitebox:FileCodeIcon} as Record<string,typeof BinaryIcon>)[item.key]??BinaryIcon;return <div key={item.key} className="flex flex-wrap items-center justify-between gap-2 border-t py-3"><div className="flex items-center gap-2 text-sm"><Icon className="size-4 text-muted-foreground"/>{item.name}<span className="text-xs text-muted-foreground">{item.detail}</span></div><Badge variant={item.state==="available"?"secondary":"outline"}>{labels[item.state]??item.state}</Badge></div>;})}
  {draft&&<>
   <SettingsRow title={tr("逆向并发")} ><Select value={String(draft.native_concurrency)} onValueChange={value=>setDraft({...draft,native_concurrency:Number(value)})}><SelectTrigger aria-label={tr("逆向分析并发")} className="w-24"><SelectValue/></SelectTrigger><SelectContent>{[1,2,3].map(n=><SelectItem key={n} value={String(n)}>{n}</SelectItem>)}</SelectContent></Select></SettingsRow>
   <SettingsRow title={tr("代码分析服务")} ><Input aria-label={tr("代码分析服务地址")} value={draft.service_url} onChange={e=>setDraft({...draft,service_url:e.target.value})} placeholder={tr("http://服务地址:端口")} className="w-72"/></SettingsRow>
   <SettingsRow title={tr("服务令牌")}><Input aria-label={tr("代码分析服务令牌")} type="password" autoComplete="new-password" value={token} onChange={e=>setToken(e.target.value)} placeholder={draft.service_token_set?tr("已配置，留空保留"):tr("可选")} className="w-72"/></SettingsRow>
   <SettingsRow title={tr("自动建立索引")} ><Switch aria-label={tr("自动建立代码索引")} checked={draft.index_enabled} onCheckedChange={value=>setDraft({...draft,index_enabled:value,...(!value?{audit_enabled:false}:{})})}/></SettingsRow>
   <SettingsRow title={tr("自动静态审计")} ><Switch aria-label={tr("自动静态审计")} disabled={!draft.index_enabled} checked={draft.audit_enabled} onCheckedChange={value=>setDraft({...draft,audit_enabled:value})}/></SettingsRow>
   <div className="flex items-center justify-between pt-3"><span className="text-xs text-muted-foreground">{data?.resources.active??0} {" "}{tr("个分析会话 ·")}{" "}{data?.resources.queued??0} {" "}{tr("个排队")}</span><Button size="sm" disabled={busy} onClick={()=>void save()}>{tr("保存分析配置")}</Button></div>
  </>}
 </SettingsSection>;
}
type Summary={sources:{id:string;name:string;kind:string;size:number;state:string}[];analyses:{id:string;name:string;state:string;findings:number}[];clues:number};
export function TaskCodeAnalysis({taskId,compact=false,showEmpty=false}:{taskId:string|number;compact?:boolean;showEmpty?:boolean}){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const visible=useTaskSectionActive();
 const [error,setError]=React.useState(false);
 const [data,setData]=React.useState<Summary|null>(null);
 const [open,setOpen]=React.useState(false);
 React.useEffect(()=>{if(!visible)return;setData(null);setOpen(false);let live=true;let timer:ReturnType<typeof setTimeout>;const tick=async()=>{try{const r=await http<Summary>("/tasks/"+taskId+"/code-analysis");if(live){setData(r);setError(false);}}catch{if(live)setError(true);}finally{if(live)timer=setTimeout(tick,5000);}};void tick();return()=>{live=false;clearTimeout(timer);};},[taskId,visible]);
 if(!data||!data.sources.length&&!data.analyses.length)return showEmpty?<p className="task-page-empty" role="status">{error?tr("制品暂时无法读取"):data?tr("暂无代码制品"):tr("正在读取制品…")}</p>:null;
 const content = <section aria-label={tr("任务代码分析")} className="space-y-4">
  <p className="text-xs text-muted-foreground">{data.sources.length} {" "}{tr("个制品 ·")}{" "}{data.analyses.length} {" "}{tr("项分析 ·")}{" "}{data.clues} {" "}{tr("条待验证线索")}</p>
  {data.sources.map(item=><div key={"source-"+item.id} className="flex min-w-0 items-center justify-between gap-3 border-b pb-2 text-xs"><span className="min-w-0 break-all">{item.name}</span><Badge variant="outline" className="shrink-0">{labels[item.state]??item.state}</Badge></div>)}
  {data.analyses.map(item=><div key={"analysis-"+item.id} className="flex min-w-0 items-center justify-between gap-3 border-b pb-2 text-xs"><span className="min-w-0 break-all">{item.name}</span><Badge variant="secondary" className="shrink-0">{labels[item.state]??item.state}</Badge></div>)}
 </section>;
 if(!compact)return <div className="rounded-xl border bg-card/40 px-4 py-3"><h3 className="mb-3 flex items-center gap-2 text-sm font-medium"><FileCodeIcon className="size-4"/>{tr("制品与代码分析")}</h3>{content}</div>;
 return <>
  <button type="button" className="task-status-link" onClick={()=>setOpen(true)} aria-label={tr("查看制品与代码分析")}>
   <FileCodeIcon className="size-3.5"/><span>{tr("制品 {{v0}}", {v0: data.sources.length})}</span><span className="text-muted-foreground">{tr("线索")}{" "}{data.clues}</span>
  </button>
  <Sheet open={open} onOpenChange={setOpen}><SheetContent className="flex min-h-0 flex-col sm:max-w-lg">
   <SheetHeader><SheetTitle>{tr("制品与代码分析")}</SheetTitle><SheetDescription className="sr-only">{tr("任务制品、分析状态和待验证线索")}</SheetDescription></SheetHeader>
   <div className="min-h-0 flex-1 overflow-auto px-4 pb-6">{content}</div>
  </SheetContent></Sheet>
 </>;
}
