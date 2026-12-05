import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {open,stat,realpath} from 'node:fs/promises';
import path from 'node:path';
import type {McpConnection} from '../mcp/client.ts';

type Target={params:Record<string,unknown>;path:string;sha256:string};
type Result={isError?:boolean;structuredContent?:unknown;content?:unknown;[key:string]:unknown};
const DEFAULT_STARTUP_MS=330_000;
const QUERY_MS=120_000;
export const LARGE_PE_RTTI='Windows x86 PE RTTI Analyzer';
export const LARGE_PE_ANALYZERS=[LARGE_PE_RTTI,'Function ID','Decompiler Switch Analysis','Stack','x86 Constant Reference Analyzer','Reference','Data Reference'];
// Ghidra 12.1 RTTI type-name matching can dominate large C++ PE imports.
// Retain ordinary analysis and per-function decompilation, and record the
// skipped class/vtable recovery in every result. Explicit admin profiles win.
export async function reaTargetEnvironment(file:string,env:Record<string,string>={}):Promise<Record<string,string>>{
 if(env.REA_GHIDRA_DISABLED_ANALYZERS!==undefined)return {};
 try{
  if((await stat(file)).size<8*1024*1024)return {};
  const handle=await open(file,'r');let supported=false;
  try{
   const dos=Buffer.alloc(64);await handle.read(dos,0,64,0);
   if(dos.toString('ascii',0,2)==='MZ'){
    const pe=Buffer.alloc(6);await handle.read(pe,0,6,dos.readUInt32LE(60));
    supported=pe.readUInt32LE(0)===0x4550&&[0x14c,0x8664].includes(pe.readUInt16LE(4));
   }
  }finally{await handle.close();}
  if(supported)return {REA_GHIDRA_DISABLED_ANALYZERS:LARGE_PE_ANALYZERS.join(','),...(env.REA_GHIDRA_STARTUP_TIMEOUT_MS===undefined?{REA_GHIDRA_STARTUP_TIMEOUT_MS:'600000'}:{})};
 }catch{/* The provider owns target access errors. */}
 return {};
}

function targetResult(result:Result):any {
 if(result.structuredContent)return (result.structuredContent as any).result;
 const text=(result.content as any[])?.find(c=>c.type==='text')?.text;
 try{return JSON.parse(text).result;}catch{return undefined;}
}
async function hashFile(file:string){
 const hash=createHash('sha256');
 for await(const chunk of createReadStream(file))hash.update(chunk);
 return hash.digest('hex');
}

/** REA opens lazily. The first analysis owns the provider's complete startup
 * budget; a transport/idle restart must restore the same immutable target.
 * Only open_binary is restored. Failed analysis/actions are never replayed. */
export class ReaSession {
 private connection?:McpConnection;
 private target?:Target;
 private opened?:McpConnection;
 private cold=true;
 private tail:Promise<void>=Promise.resolve();
 private disposed=false;
 private environment:Record<string,string>={};
 readonly startupTimeoutMs:number;
 constructor(private connect:(environment?:Record<string,string>)=>Promise<McpConnection>,private cwd?:string,private env:Record<string,string>={}){
  const configured=Number(env.REA_GHIDRA_STARTUP_TIMEOUT_MS??DEFAULT_STARTUP_MS);
  this.startupTimeoutMs=Number.isInteger(configured)&&configured>0?Math.min(configured,600_000):DEFAULT_STARTUP_MS;
 }
 remember(name:string,params:Record<string,unknown>,result:Result){
  if(result.isError)return;
  if(name==='close_binary'){this.target=undefined;this.opened=undefined;return;}
  if(name!=='open_binary')return;
  const target=targetResult(result);
  if(typeof target?.path==='string'&&/^[a-f0-9]{64}$/i.test(target?.sha256??'')){
   this.target={params:structuredClone(params),path:path.resolve(this.cwd??process.cwd(),target.path),sha256:target.sha256.toLowerCase()};
   this.cold=true;
  }
 }
 restore(messages:unknown[]){
  const calls=new Map<string,{name:string;params:Record<string,unknown>}>();
  for(const message of messages as any[]){
   if(message.role==='assistant')for(const content of message.content??[]){
    if(content.type!=='toolCall')continue;
    const key=content.name==='ExecuteExtraTool'?content.arguments?.tool_name:content.name;
    if(typeof key!=='string'||!/^mcp__rea__(open_binary|close_binary)$/.test(key))continue;
    calls.set(content.id,{name:key.replace('mcp__rea__',''),params:content.name==='ExecuteExtraTool'?content.arguments?.params??{}:content.arguments??{}});
    // An interrupted open/close can have changed the remote target. Do not
    // revive an earlier target unless this call has a confirmed open receipt.
    this.target=undefined;this.opened=undefined;this.cold=true;
   }
   if(message.role==='toolResult'&&!message.isError){
    const call=calls.get(message.toolCallId);
    if(call)this.remember(call.name,call.params,{...message.details,content:message.content});
   }
  }
 }
 private async drop(){const connection=this.connection;this.connection=undefined;this.opened=undefined;this.cold=true;await connection?.close().catch(()=>{});}
 async call(name:string,params:Record<string,unknown>,signal?:AbortSignal):Promise<Result>{
  let done!:()=>void;const prior=this.tail;this.tail=new Promise<void>(r=>{done=r;});
  try{
   // Cancel a queued caller without breaking the serialization chain.
   if(signal){await Promise.race([prior,new Promise<never>((_,reject)=>{
    const abort=()=>reject(signal.reason??new Error('REA call cancelled'));
    signal.addEventListener('abort',abort,{once:true});
    void prior.finally(()=>signal.removeEventListener('abort',abort));if(signal.aborted)abort();
   })]);}else await prior;
   signal?.throwIfAborted();if(this.disposed)throw new Error('REA 会话已关闭');
   if(name==='open_binary'&&typeof params.path==='string'){
    // Only inspect paths within the admitted working tree before provider validation.
    const file=path.resolve(this.cwd??process.cwd(),params.path);
    const base=this.cwd?await realpath(this.cwd).catch(()=>undefined):undefined;
    const resolved=await realpath(file).catch(()=>undefined);
    const environment=base&&resolved?.startsWith(base+path.sep)?await reaTargetEnvironment(resolved,this.env):{};
    if(JSON.stringify(environment)!==JSON.stringify(this.environment)){await this.drop();this.environment=environment;}
   }else if(this.target&&!this.connection){this.environment=await reaTargetEnvironment(this.target.path,this.env);}
   if(!this.connection||this.connection.isClosed()){
    await this.drop();
    const startup=Math.min(Number(this.environment.REA_GHIDRA_STARTUP_TIMEOUT_MS??this.startupTimeoutMs),600_000);
    this.connection=await this.connect({...this.environment,REA_GHIDRA_STARTUP_TIMEOUT_MS:String(startup)});
   }
   const connection=this.connection;
   if(name!=='open_binary'&&name!=='close_binary'&&this.target&&this.opened!==connection){
    const expected=this.target;
    if(await hashFile(expected.path)!==expected.sha256)throw new Error('REA_TARGET_CHANGED: 原样本已变化，请显式 open_binary 核对新目标');
    const reopened=await connection.client.callTool({name:'open_binary',arguments:expected.params},undefined,{signal,timeout:QUERY_MS});
    if(reopened.isError)throw new Error('REA_TARGET_RESTORE_FAILED: '+JSON.stringify(reopened.content));
    const restored=targetResult(reopened);
    if(restored?.sha256?.toLowerCase()!==expected.sha256)throw new Error('REA_TARGET_CHANGED: 恢复目标的哈希不一致，请显式 open_binary');
    this.opened=connection;this.cold=true;
   }
   const startup=Math.min(Number(this.environment.REA_GHIDRA_STARTUP_TIMEOUT_MS??this.startupTimeoutMs),600_000);
   const timeout=name==='open_binary'||this.cold?Math.max(QUERY_MS,startup+30_000):QUERY_MS;
   if(name==='open_binary'){this.target=undefined;this.opened=undefined;this.cold=true;}
   let result:Result;
   try{result=await connection.client.callTool({name,arguments:params},undefined,{signal,timeout,maxTotalTimeout:timeout});}
   catch(error){
    await this.drop();
    if(signal?.aborted)throw error;
    throw new Error(`REA_CALL_INTERRUPTED: ${name} 未确认完成；目标已记住，后续调用会核对哈希并恢复。不要重放有副作用操作。${String(error)}`,{cause:error});
   }
   if(!result.isError){
    this.remember(name,params,result);
    if(name==='open_binary'){
     this.opened=connection;
     // The provider can also admit a task sample outside the Worker subfolder.
     // Inspect that path only after its successful receipt, then reconnect with
     // the selected analysis profile before the first lazy native query.
     if(this.target){const environment=await reaTargetEnvironment(this.target.path,this.env);if(JSON.stringify(environment)!==JSON.stringify(this.environment)){await this.drop();this.environment=environment;}}
    }
    else if(name==='close_binary')await this.drop();
    // Session status, target metadata and other lazy helpers do not prove that
    // Ghidra has imported the binary. Only confirmed native analyses warm it.
    else if(name==='binary_overview'||/^procedure_(info|pseudo_code|disassembly|callers|callees)$/.test(name)||name==='analyze_function')this.cold=false;
   }else{
    let code:string|undefined;
    try{code=JSON.parse((result.content as any[])?.find(c=>c.type==='text')?.text??'{}').error?.code;}catch{}
    if(code==='provider_timeout')await this.drop();
   }
   if(this.environment.REA_GHIDRA_DISABLED_ANALYZERS)result={...result,content:[...(result.content as any[]??[]),{type:'text',text:'分析范围提示：此大 PE 样本采用函数优先分析，跳过全程序 RTTI、Function ID、Switch、栈、常量与数据引用预分析（含自动地址表推断）；按需函数反编译仍可用。不可据此声称完整恢复类层次、库函数名、字符串/全局引用或变量类型。'}],analysis_limitations:{disabled_analyzers:LARGE_PE_ANALYZERS,whole_program_analysis_complete:false}};
   return result;
  }finally{void prior.finally(done);}
 }
 async dispose(){this.disposed=true;await this.drop();}
}
