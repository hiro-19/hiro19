import {reverseDependencyMounts} from '../reverse/installation.ts';
import {mkdir,mkdtemp,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {currentNetwork} from '../network/context.ts';
import {targetSpawn,shellQuote} from '../network/sandbox.ts';
import {readFileSync,existsSync,statSync} from 'node:fs';
import path from 'node:path';
/** MCP SDK owns handshake, request ids, paged discovery and cancellation.
 * Connections belong to a discovery or an agent session, never the process. */
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {StreamableHTTPClientTransport,StreamableHTTPError} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {SSEClientTransport} from '@modelcontextprotocol/sdk/client/sse.js';
import {Agent,ProxyAgent,fetch as undiciFetch} from 'undici';
import type {McpServerRecord} from './service.ts';

export interface McpConnection {
  client:Client;
  isClosed():boolean;
  close():Promise<void>;
}
export async function connectMcp(server:McpServerRecord,signal?:AbortSignal,cwd?:string,onDiagnostic?:(text:string)=>void):Promise<McpConnection>{
  const scope=currentNetwork(),jump=scope?.mode==='jump'||scope?.isolated===true;
  if(jump&&!scope.route)throw new Error('MCP 需要运行中的跳板任务');
  const dispatcher=jump?new ProxyAgent({uri:scope.route!.proxy,proxyTunnel:false,requestTls:scope.route!.caFile?{ca:readFileSync(scope.route!.caFile)}:undefined}):server.insecure?new Agent({connect:{rejectUnauthorized:false}}):undefined;
  const customFetch=dispatcher?((url:any,init:any)=>undiciFetch(url,{...init,dispatcher})) as unknown as typeof fetch:undefined;
  const headers={...server.env};
  let tempAlias:string|undefined,reaScratch:string|undefined;
  if(server.name==='rea'&&cwd){
    reaScratch=path.join(cwd,'reverse-runtime');await mkdir(reaScratch,{recursive:true,mode:0o700});
    let temp='/run/gatyusha-rea-tmp';
    if(!jump){
      // Ghidra rejects dot-prefixed elements even in the inherited TMPDIR.
      // The private alias keeps the project on task storage, not RAM-backed /tmp.
      tempAlias=await mkdtemp(path.join(tmpdir(),'gatyusha-rea-'));
      temp=path.join(tempAlias,'runtime');await symlink(reaScratch,temp);
    }
    Object.assign(headers,{HOME:cwd,TMPDIR:temp,TMP:temp,TEMP:temp});
  }
  let stdio={command:String(server.command),args:server.args??[],env:{...Object.fromEntries(Object.entries(process.env).filter((e):e is [string,string]=>e[1]!==undefined)),...headers},cwd};
  if(jump&&server.transport==='stdio'){
    const working=cwd??scope.workdir;if(!working)throw new Error('MCP 缺少任务工作目录');
    const mounts:string[]=reverseDependencyMounts(server);
    for(const arg of [String(server.command),...(server.args??[])])if(path.isAbsolute(arg)&&existsSync(arg)&&statSync(arg).isFile()&&!arg.startsWith('/usr/')&&!arg.startsWith(working+'/')){
      if(!mounts.some(parent=>arg===parent||arg.startsWith(parent+path.sep)))mounts.push(arg);
      const modules=path.join(path.dirname(arg),'node_modules');if(existsSync(modules)&&!mounts.some(parent=>modules===parent||modules.startsWith(parent+path.sep)))mounts.push(modules);
    }
    const isolated=targetSpawn({command:[String(server.command),...(server.args??[])].map(shellQuote).join(' '),cwd:working,env:stdio.env},{mounts,envKeys:Object.keys(headers),...(reaScratch?{tempDir:reaScratch}:{})});
    stdio={command:'/bin/bash',args:['-c',isolated.command],env:isolated.env as Record<string,string>,cwd:working};
  }
  const makeTransport=(sse=false)=>{
    if(server.transport==='stdio'){
      const transport=new StdioClientTransport({...stdio,stderr:onDiagnostic?'pipe':'ignore'});
      if(onDiagnostic)transport.stderr?.on('data',chunk=>onDiagnostic(String(chunk).slice(-8192)));
      return transport;
    }
    return sse||server.transport==='sse'
      ?new SSEClientTransport(new URL(String(server.url)),{requestInit:{headers},fetch:customFetch})
      :new StreamableHTTPClientTransport(new URL(String(server.url)),{requestInit:{headers},fetch:customFetch});
  };
  let client=new Client({name:'gatyusha-pihost',version:'0.1'},{capabilities:{}}),closed=false;
  const close=async()=>{if(closed)return;closed=true;try{await client.close();await dispatcher?.close();}finally{if(tempAlias)await rm(tempAlias,{recursive:true,force:true});}};
  const abort=()=>{void close().catch(()=>{});};
  signal?.throwIfAborted();signal?.addEventListener('abort',abort,{once:true});
  let timer:ReturnType<typeof setTimeout>|undefined;
  const bounded=async(p:Promise<void>)=>Promise.race([p,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{abort();reject(new Error('MCP 握手超时'));},15_000);})]).finally(()=>clearTimeout(timer));
  try{
    try{await bounded(client.connect(makeTransport()));}
    catch(error){
      // Streamable HTTP endpoints predating MCP 2025 retain SSE transport.
      // Never retry a tool call: it may already have produced a side effect.
      if(server.transport!=='http'||signal?.aborted||closed||!(error instanceof StreamableHTTPError)||![400,404,405].includes(error.code??0))throw error;
      await client.close();client=new Client({name:'gatyusha-pihost',version:'0.1'},{capabilities:{}});
      await bounded(client.connect(makeTransport(true)));
    }
    signal?.throwIfAborted();
    client.onclose=()=>{closed=true;void dispatcher?.close().catch(()=>{});if(tempAlias)void rm(tempAlias,{recursive:true,force:true}).catch(()=>{});};
    return {client,isClosed:()=>closed,close:async()=>{signal?.removeEventListener('abort',abort);await close();}};
  }catch(error){signal?.removeEventListener('abort',abort);await close().catch(()=>{});throw error;}
}
export async function discoverMcp(server:McpServerRecord):Promise<{name:string;description?:string;inputSchema:Record<string,unknown>}[]>{
  const connection=await connectMcp(server),tools:Awaited<ReturnType<typeof discoverMcp>>=[],seen=new Set<string>();
  try{
    let cursor:string|undefined;
    do{
      const page=await connection.client.listTools(cursor?{cursor}:{},{timeout:15_000});
      for(const tool of page.tools)tools.push(tool);
      cursor=page.nextCursor;
      if(cursor&&seen.has(cursor))throw new Error('MCP tools/list 返回重复分页游标');
      if(cursor)seen.add(cursor);
    }while(cursor);
    return tools;
  }finally{await connection.close();}
}
