"use client";
import { tr } from "@/lib/i18n/core";

import {useEffect,useState} from "react";
import {useRouter} from "next/navigation";
import {api} from "@/lib/api";
import {auth} from "@/lib/auth";

export function authErrorMessage(error:unknown):string{
 const status=(error as {status?:number})?.status;
 if(status===401)return tr("账户或密码错误");
 if(status===429)return tr("请求过于频繁，请稍后重试");
 if(status&&status>=500)return tr("服务暂时不可用，请稍后重试");
 if(["AbortError","TimeoutError"].includes((error as Error)?.name))return tr("连接超时，请重试");
 if(error instanceof TypeError)return tr("连接失败，请检查网络后重试");
 return error instanceof Error?error.message:tr("操作未完成，请重试");
}
export function useAuthEntry(mode:"login"|"setup"){
 const router=useRouter(),[state,setState]=useState<"checking"|"ready"|"unavailable">("checking"),[checkError,setCheckError]=useState(""),[attempt,setAttempt]=useState(0);
 useEffect(()=>{
  let disposed=false;const abort=new AbortController();
  setState("checking");setCheckError("");
  if(mode==="login"){
   const token=auth.getToken();
   if(token){auth.setToken(token);window.location.replace("/function/tasks");return;}
  }
  const timeout=setTimeout(()=>abort.abort(),10000);
  api.authStatus(abort.signal).then(({initialized})=>{
   if(disposed)return;
   if(mode==="login"&&!initialized){router.replace("/setup");return;}
   if(mode==="setup"&&initialized){router.replace("/login");return;}
   setState("ready");
  }).catch(error=>{if(!disposed){setState("unavailable");setCheckError(authErrorMessage(error));}}).finally(()=>clearTimeout(timeout));
  return()=>{disposed=true;clearTimeout(timeout);abort.abort();};
 },[mode,router,attempt]);
 return {state,checkError,retry:()=>setAttempt(v=>v+1)};
}
