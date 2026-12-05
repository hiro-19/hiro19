import {openSync,readSync,closeSync} from 'node:fs';
import type {Pool} from 'pg';
import {registerTool} from '../tools/gate.ts';
import {assembleTools,toolPolicy} from '../tools/assembly.ts';
import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import type {TrafficRuntime} from './runtime.ts';
import seeds from './tool-seeds.json' with {type:'json'};
let runtime:(()=>TrafficRuntime|null)=()=>null;
export const TRAFFIC_TOOL_NAMES=seeds.map(s=>s.key);
export function trafficCaptureEnabled():boolean{return runtime()?.enabled()??false;}
export function bindTrafficRuntime(fn:(()=>TrafficRuntime|null)|null){runtime=fn??(()=>null);}
const clip=(s:string,max:number)=>{const b=Buffer.from(s);return b.length<=max?s:b.subarray(0,max).toString('utf8')+`\n... [截断，共 ${b.length} 字节；完整在流量文件树] ...`;};
export function registerTrafficTools(){
  for(const seed of seeds)registerTool({key:seed.key,description:seed.description,schema:seed.schema,params:{},required:[],execute:async (p,ctx)=>{
    const store=runtime()?.store;if(!store)throw new Error('traffic disabled');
    switch(seed.key){
      case 'traffic_search':{const rows=store.search(String(p.host??''),String(p.contains??''),String(p.body_contains??''),Number(p.page)||0,Number(p.limit)||0,ctx.taskId);
        return rows.length?JSON.stringify(rows.map(r=>({id:r.id,method:r.method,url:r.url,status:r.status,resp_len:r.resp_len}))):'无匹配流量。';}
      case 'traffic_get':{if(ctx.taskId&&store.context(String(p.id))?.taskId!==ctx.taskId)throw new Error('流量不属于当前任务');const raw=store.get(String(p.id??''));return '=== REQUEST ===\n'+clip(raw.req,2500)+'\n\n=== RESPONSE ===\n'+clip(raw.resp,4000);}
      case 'traffic_blob':{
        if(ctx.taskId&&!store.hasBlob(ctx.taskId,String(p.hash??'')))throw new Error('正文不属于当前任务');
        const offset=Number(p.offset)||0,length=Number(p.length)>0&&Number(p.length)<=8192?Number(p.length):8192,b=store.blobFile(String(p.hash??''));
        const start=Math.max(0,offset),count=Math.min(length,Math.max(0,b.size-start));if(!count)return `偏移 ${offset} 已超出内容长度（总长 ${b.size} 字节）。`;
        const bytes=Buffer.alloc(count),fd=openSync(b.file,'r');try{readSync(fd,bytes,0,count,start);}finally{closeSync(fd);}
        const header=`[offset=${offset} 本次=${bytes.length} 总长=${b.size}]\n`;return header+(bytes.subarray(0,512).includes(0)?'二进制内容，以十六进制展示前 512 字节：\n'+bytes.subarray(0,512).toString('hex'):bytes.toString('utf8'));
      }
      default:throw new Error('unknown traffic tool');
    }
  }});
}
export async function sessionTrafficTools(pool:Pool,existing:ToolDefinition[]):Promise<ToolDefinition[]>{
  const policy=toolPolicy(existing);if(!policy||!runtime()?.enabled())return[];
  return assembleTools(pool,TRAFFIC_TOOL_NAMES.filter(name=>!existing.some(t=>t.name===name)),policy.ctx,policy.gate);
}
