import {AsyncLocalStorage} from 'node:async_hooks';
import type {TargetRoute} from '../traffic/network.ts';
export interface NetworkScope {
 taskId?:number;mode:'standard'|'jump';isolated?:boolean;channelId?:number;name?:string;
 route?:TargetRoute;unixSocket?:string;packetSocket?:string;workdir?:string;caFile?:string;upstream?:string;authorize?:(url:URL)=>Promise<void>;
}
export const networkScope=new AsyncLocalStorage<NetworkScope>();
let provider:((taskId?:number,humanBrowser?:boolean)=>Promise<NetworkScope>)|undefined;
export function bindNetworkProvider(value:typeof provider){provider=value;}
export async function inTaskNetwork<T>(taskId:number|undefined,fn:()=>Promise<T>):Promise<T>{
 if(!provider)return fn();
 const scope=await provider(taskId);
 return networkScope.run(scope,fn);
}
export async function taskNetworkScope(taskId?:number,humanBrowser=false){return provider?provider(taskId,humanBrowser):undefined;}
export function currentNetwork(){return networkScope.getStore();}

export async function networkGuidance(taskId?:number){
 const scope=await taskNetworkScope(taskId);
 if(scope?.isolated)return '\n安卓任务命令运行于隔离网络与任务目录。宿主ADB、Frida服务、Docker和平台凭据不可从Bash/MCP访问；设备操作使用android_*工具。命令仅通过HTTP代理访问公开Web端点，不支持的私网/端口访问应记录条件不足，不得据此判断目标不存在。先android_apk inspect导入任务声明的样本，用返回的artifact.metadata.workspace_path在当前任务做静态分析。\n';
 if(scope?.mode!=='jump')return '';
 return '\n网络模式：跳板代理。'+(taskId?'本任务绑定的网络通道由宿主选择，禁止自行更改出口。':'目标访问需要先关联测试任务。')+'目标请求优先使用 http_request 与 task_browser。Bash 与本地 MCP 在任务隔离网络执行；完整网络通道支持 TCP、UDP、ICMP 和端口探测。HTTP 与 JS 加解密请求沿用任务采集链路。未启用完整网络的通道仅提供代理兼容客户端访问。通道离线或网络工具不适配属于执行条件不足，不能认定为目标服务不存在、端口关闭或漏洞阴性。继续保存本地证据和报告，任务时限仍生效。\n';
}
