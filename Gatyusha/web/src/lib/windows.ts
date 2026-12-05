import { auth } from "./auth";
export async function windowsRequest<T = any>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, {
    ...init,
    credentials: "include",
    headers: {
      "content-type": "application/json",
      ...(auth.getToken() ? { authorization: "Bearer " + auth.getToken() } : {}),
      ...init?.headers,
    },
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || b.ok === false)
    throw Error(b.message ?? b.result?.detail ?? b.result?.reason ?? b.error ?? `HTTP ${r.status}`);
  return b;
}
export async function windowsBlob(url: string) {
  const r = await fetch(url, {
    credentials: "include",
    headers: auth.getToken() ? { authorization: "Bearer " + auth.getToken() } : {},
  });
  if (r.status === 204) return null;
  if (!r.ok) throw Error("Windows画面暂不可用");
  return r.blob();
}
export async function windowsDownload(url:string,filename:string){
  let response:Response;
  try{response=await fetch(url,{method:"HEAD",credentials:"include",headers:auth.getToken()?{authorization:"Bearer "+auth.getToken()}:{}});}
  catch{throw Error("无法连接Windows连接器下载服务，请检查网络后重试");}
  if(!response.ok){
    if(response.status===401)throw Error("登录已过期，请重新登录后下载Windows连接器");
    if(response.status===503)throw Error("Windows连接器安装包尚未准备完成，请稍后重试");
    throw Error(`Windows连接器下载失败（HTTP ${response.status}）`);
  }
  // Native downloads stream to disk and support resuming. Keep credentials in
  // the same-origin session cookie, never in a URL or an in-memory ZIP blob.
  const token=auth.getToken();if(token)auth.setToken(token);
  const link=document.createElement("a");link.href=url;link.download=filename;
  document.body.appendChild(link);link.click();link.remove();
}
export const windowsPost = (url: string, b: unknown) =>
  windowsRequest(url, { method: "POST", body: JSON.stringify(b) });

// crypto.randomUUID is absent on the existing HTTP LAN deployment.
export function windowsUUID() {
  const bytes=crypto.getRandomValues(new Uint8Array(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
  const h=Array.from(bytes,v=>v.toString(16).padStart(2,'0')).join('');return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
