"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import Link from "next/link";
import {toast} from "sonner";
import {SettingsSection,SettingsRow} from "@/components/settings-layout";
import {Button} from "@/components/ui/button";
import {Input} from "@/components/ui/input";
import {Switch} from "@/components/ui/switch";
import {Select,SelectContent,SelectItem,SelectTrigger,SelectValue} from "@/components/ui/select";
import {api} from "@/lib/api";

type State=Awaited<ReturnType<typeof api.emailAlerts>>;
export function EmailAlertSettings(){
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
 const [state,setState]=React.useState<State>();
 const [config,setConfig]=React.useState<Record<string,unknown>>({port:587,tls:false});
 const [enabled,setEnabled]=React.useState(false),[base,setBase]=React.useState("");
 const [busy,setBusy]=React.useState(false),[error,setError]=React.useState(false),[dirty,setDirty]=React.useState(false);
 const apply=React.useCallback((s:State)=>{
  setState(s);setEnabled(s.channel?.enabled??false);setBase(s.public_base_url);
  const c=s.channel?.config??{port:587,tls:false};
  setConfig({...c,to:Array.isArray(c.to)?c.to.join(", "):c.to??""});setDirty(false);
 },[]);
 const load=React.useCallback(()=>{setError(false);api.emailAlerts().then(apply).catch(()=>setError(true));},[apply]);
 React.useEffect(load,[load]);
 const change=(key:string,value:unknown)=>{setConfig(c=>({...c,[key]:value}));setDirty(true);};
 const save=async()=>{
  const to=String(config.to??"").split(/[\s,，;；]+/).filter(Boolean);
  if(!String(config.host??"").trim()||!String(config.from??"").trim()||!to.length){toast.error(tr("请填写 SMTP、发件人和收件人"));return;}
  setBusy(true);
  try{apply(await api.saveEmailAlerts({enabled,public_base_url:base,config:{...config,port:Number(config.port),to}}));toast.success(tr("邮件告警已保存"));}
  catch(e){toast.error(tr("保存失败：")+(e as Error).message);}finally{setBusy(false);}
 };
 const test=async()=>{
  if(!state?.channel)return;
  setBusy(true);try{await api.notifyTestChannel(state.channel.id);toast.success(tr("测试邮件已提交，请检查收件箱"));}
  catch(e){toast.error(tr("测试失败：")+(e as Error).message,{duration:10000});}finally{setBusy(false);}
 };
 const field=(key:string,title:string,placeholder="",type="text")=><SettingsRow title={title} htmlFor={"email-"+key}>
  <Input id={"email-"+key} type={type} autoComplete={type==="password"?"new-password":"off"} className="w-full sm:w-80"
   placeholder={key==="password"&&String(config.password??"").startsWith("__masked__")?tr("已设置，留空保持不变"):placeholder}
   value={key==="password"&&String(config.password??"").startsWith("__masked__")?"":String(config[key]??"")}
   onChange={e=>change(key,e.target.value)}/>
 </SettingsRow>;
 return <SettingsSection title={tr("高危邮件告警")}>
  {error?<div className="settings-empty" role="alert">{tr("邮件配置加载失败。")}<Button size="sm" variant="outline" onClick={load}>{tr("重试")}</Button></div>:!state?<div className="settings-empty">{tr("正在加载邮件配置…")}</div>:<>
   <fieldset disabled={busy} className="min-w-0">
    <SettingsRow title={tr("邮件告警")} >
     <Switch aria-label={tr("启用高危邮件告警")} checked={enabled} onCheckedChange={v=>{setEnabled(v);setDirty(true);}}/>
    </SettingsRow>
    {field("to","收件邮箱","多个邮箱用逗号分隔")}
    {field("host","SMTP 服务器","smtp.example.com")}
    <SettingsRow title={tr("SMTP 端口")} htmlFor="email-port">
     <Input id="email-port" className="w-24" type="number" min={1} max={65535} value={String(config.port??587)} onChange={e=>change("port",e.target.value)}/>
     <Select value={config.tls?"tls":"starttls"} onValueChange={v=>{setConfig(c=>({...c,tls:v==="tls",port:v==="tls"?465:587}));setDirty(true);}}>
      <SelectTrigger className="w-44" aria-label={tr("SMTP 加密方式")}><SelectValue/></SelectTrigger>
      <SelectContent><SelectItem value="starttls">STARTTLS · 587</SelectItem><SelectItem value="tls">TLS · 465</SelectItem></SelectContent>
     </Select>
    </SettingsRow>
    {field("username","发件账号")}
    {field("password","密码 / 授权码","","password")}
    {field("from","发件邮箱","gatyusha@example.com")}
    <SettingsRow title={tr("Gatyusha 访问地址")} htmlFor="email-base" >
     <Input id="email-base" className="w-full sm:w-80" placeholder="https://gatyusha.example.com" value={base} onChange={e=>{setBase(e.target.value);setDirty(true);}}/>
    </SettingsRow>
   </fieldset>
   {!state.global_enabled&&<div className="settings-section-actions text-sm text-muted-foreground">{tr("外部通知总开关已关闭。")}<Button variant="outline" size="sm" disabled={busy} onClick={async()=>{setBusy(true);try{await api.setSettings({notify_enabled:true});setState(s=>s?{...s,global_enabled:true}:s);toast.success(tr("外部通知已开启"));}catch(e){toast.error((e as Error).message);}finally{setBusy(false);}}}>{tr("开启外部通知")}</Button></div>}
   <div className="settings-section-actions">
    <Button size="sm" disabled={busy} onClick={save}>{tr("保存邮件设置")}</Button>
    <Button variant="outline" size="sm" disabled={busy||!state.channel||dirty} onClick={test}>{tr("发送测试邮件")}</Button>
    <Button variant="ghost" size="sm" asChild><Link href="/system/notify">{tr("投递记录")}</Link></Button>
    {dirty&&<span className="text-muted-foreground text-xs">{tr("有未保存的修改")}</span>}
   </div>
  </>}
 </SettingsSection>;
}
