/** Same work tree as agent/worker.go ensureRunDir and server/chatupload.go. */
import path from 'node:path';
import {mkdir} from 'node:fs/promises';
import type {PihostConfig} from '../../config.ts';
export const workspaceRoot=(config:PihostConfig)=>path.resolve(config.dataDir,'workspace');
export function taskWorkDir(config:PihostConfig,taskId:number,intentId=0):string {
  const base=path.join(workspaceRoot(config),'tasks',String(taskId));return intentId>0?path.join(base,'i'+intentId):base;
}
export const conversationWorkDir=(config:PihostConfig,id:number)=>path.join(workspaceRoot(config),'sessions',String(id));
export async function ensureWorkDir(dir:string):Promise<string>{await mkdir(dir,{recursive:true,mode:0o755});return dir;}
export function artifactSpec(dir:string,worker=false):string {
  return worker?`\n\n**中间产物输出规约**：脚本、payload、抓到的响应体、临时数据等一切中间产物，**一律写到本次意图的专属工作目录 ${dir}**（已自动建好，直接用相对路径写在这里即可，无需再手动建目录）。需保留的复现脚本、截图和报告附件写入 evidence/ 子目录，并在发现记录中写明路径；可丢弃的中间文件写入 tmp/ 子目录——**不要写 /tmp、不要用其它绝对路径**。`:
    `\n\n**中间产物输出规约**：脚本、payload、抓到的响应体、临时数据等一切中间产物，**一律写到本任务工作目录 ${dir}**（相对路径即写在这里，也可用该绝对路径）。需保留的复现脚本、截图和报告附件写入 evidence/ 子目录，并在发现记录中写明路径；可丢弃的中间文件写入 tmp/ 子目录——**不要写 /tmp、不要用其它绝对路径**。`;
}
