"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { windowsPost, windowsUUID } from "@/lib/windows";
import { WindowsVideo } from "./windows-video";
import { WindowsWorkspace } from "./workspace";

export function WindowsDesktopPanel({device}:{device:any}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [controlId,setControlId]=useState<string>(),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const control=useRef<string|undefined>(undefined);control.current=controlId;
  useEffect(()=>()=>{const id=control.current;if(id)void windowsPost(`/api/windows/devices/${device.id}/control`,{action:'stop',control_id:id}).catch(()=>{});},[device.id]);
  if(device.task_id)return <div className="space-y-3"><p className="text-sm text-muted-foreground">{tr("设备由")}<a className="underline" href={`/function/tasks/detail?id=${device.task_id}`}>{tr("任务 #")}{device.task_id}</a>{tr("使用，请通过任务接管桌面。")}</p><WindowsWorkspace taskId={device.task_id}/></div>;
  const action=async()=>{setBusy(true);setError("");try{
    if(controlId){await windowsPost(`/api/windows/devices/${device.id}/control`,{action:'stop',control_id:controlId});setControlId(undefined);}
    else {const result=await windowsPost(`/api/windows/devices/${device.id}/control`,{action:'start',request_key:windowsUUID()});setControlId(result.control_id);}
  }catch(e){setError(String(e));}finally{setBusy(false);}};
  return <div className="space-y-3"><div className="flex flex-wrap items-center gap-3"><Button disabled={busy||(!controlId&&device.state!=='ready')} onClick={()=>void action()}>{controlId?tr("结束人工控制"):tr("人工控制此设备")}</Button><p className="text-sm text-muted-foreground">{controlId?tr("当前页面独占鼠标键盘；关闭桌面或切到后台会自动释放。"):device.state!=='ready'?tr("Windows会话正在恢复，画面恢复后可申请人工控制。"):tr("当前仅查看。取得控制后可操作鼠标键盘，任务会等待设备释放。")}</p></div>{error&&<p role="alert" className="text-sm text-destructive">{error}</p>}<WindowsVideo deviceId={device.id} controlId={controlId} onControlLost={reason=>{setControlId(undefined);if(reason)setError(reason);}}/></div>;
}
