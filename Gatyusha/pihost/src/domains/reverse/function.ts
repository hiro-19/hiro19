import {createHash,randomBytes} from 'node:crypto';
import {createReadStream,constants} from 'node:fs';
import {mkdir,mkdtemp,open,realpath,rm,symlink,stat} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {tmpdir} from 'node:os';
import type {ToolContext} from '../tools/gate.ts';
import {currentNetwork} from '../network/context.ts';
import {targetSpawn,shellQuote} from '../network/sandbox.ts';
import {analysisSlots} from './resources.ts';
import {reverseInstallation} from './installation.ts';
const results=new Map<string,Record<string,any>>();

function canonicalAddress(value:unknown):string {
 if(typeof value!=='string'||!/^0x[0-9a-f]{1,16}$/i.test(value))throw new Error('函数入口必须是最多64位的0x十六进制虚拟地址VA');
 return '0x'+BigInt(value).toString(16);
}

export async function nativeFunctionTarget(ctx:ToolContext,p:Record<string,unknown>){
 if(!ctx.taskId||!ctx.cwd)throw new Error('函数分析需要任务工作目录');
 if(typeof p.path!=='string'||typeof p.address!=='string'||!/^0x[0-9a-f]{1,16}$/i.test(p.address))throw new Error('提供任务样本path和准确的0x十六进制函数入口address');
 const base=await realpath(currentNetwork()?.workdir??ctx.cwd),file=await realpath(path.resolve(ctx.cwd,p.path));
 if(!file.startsWith(base+path.sep))throw new Error('函数分析样本必须属于当前任务，不能跨任务或通过符号链接越界');
 const size=await stat(file);if(!size.isFile()||size.size>512*1024*1024)throw new Error('函数分析仅接受不超过512MiB的普通样本文件');
 const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const b=Buffer.alloc(2);await handle.read(b,0,2,0);if(b.toString('ascii')!=='MZ'&&b.toString('hex')!=='7f45')throw new Error('仅支持实际PE或ELF样本');}finally{await handle.close();}
 const hash=createHash('sha256');for await(const chunk of createReadStream(file,{signal:ctx.signal}))hash.update(chunk);
 return{file,address:canonicalAddress(p.address),sha256:hash.digest('hex')};
}

export async function analyzeNativeFunction(ctx:ToolContext,p:Record<string,unknown>,servers:Parameters<typeof reverseInstallation>[0]=[]){
 ctx.signal?.throwIfAborted();const target=await nativeFunctionTarget(ctx,p),install=reverseInstallation(servers);
 if(!install.ghidra||!install.java)throw new Error('现有Ghidra/JDK未配置，不能执行函数反编译');
 // Worker-writable task files cannot attest that an analysis actually ran.
 // Keep at most 32 successful results in host memory; restart invalidates them.
 const key=JSON.stringify([ctx.taskId,await realpath(ctx.cwd!),target.sha256,target.address]);
 const saved=results.get(key);if(saved)return{...structuredClone(saved),reused:true};
 const signal=ctx.signal?AbortSignal.any([ctx.signal,AbortSignal.timeout(300000)]):AbortSignal.timeout(300000);
 const release=await analysisSlots.acquire(signal);let scratch:string|undefined,alias:string|undefined;
 try{
  const prior=results.get(key);if(prior)return{...structuredClone(prior),reused:true};
  scratch=await mkdtemp(path.join(ctx.cwd!,'reverse-function-'));await mkdir(path.join(scratch,'home'));await mkdir(path.join(scratch,'tmp'));await mkdir(path.join(scratch,'project'));
  const scope=currentNetwork(),isolated=scope?.mode==='jump'||scope?.isolated;
  let runtime='/run/gatyusha-rea-tmp';
  if(!isolated){alias=await mkdtemp(path.join(tmpdir(),'gatyusha-function-'));runtime=path.join(alias,'runtime');await symlink(scratch,runtime);}
  const scriptDir=fileURLToPath(new URL('./ghidra',import.meta.url)),ghidra=path.dirname(path.dirname(install.ghidra)),javaRoot=path.dirname(path.dirname(install.java));
  const nonce=randomBytes(24).toString('hex');
  const args=[install.java,'-Xmx1G','-XX:ActiveProcessorCount=2','-Djava.system.class.loader=ghidra.GhidraClassLoader','-Dfile.encoding=UTF8','-Djava.awt.headless=true','-Duser.home='+runtime+'/home','-Djava.io.tmpdir='+runtime+'/tmp','-cp',path.join(ghidra,'Ghidra/Framework/Utility/lib/Utility.jar'),'ghidra.Ghidra','ghidra.app.util.headless.AnalyzeHeadless',runtime+'/project','function','-import',target.file,'-noanalysis','-readOnly','-deleteProject','-scriptPath',scriptDir,'-postScript','GatyushaFunction.java',target.address,nonce];
  const command=targetSpawn({command:args.map(shellQuote).join(' '),cwd:ctx.cwd!,env:{...process.env,HOME:ctx.cwd!,TMPDIR:runtime}},{mounts:[scriptDir,ghidra,javaRoot],envKeys:['TMPDIR'],tempDir:scratch});
  let tail='',protocol='';
  await new Promise<void>((resolve,reject)=>{
   const child=spawn('/bin/bash',['-c',command.command],{cwd:command.cwd,env:command.env,detached:true,stdio:['ignore','pipe','pipe']});
   child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
   const abort=()=>{try{process.kill(-child.pid!,'SIGKILL');}catch{}};
   child.stdout.on('data',b=>{const text=String(b);tail=(tail+text).slice(-16000);protocol=(protocol+text).slice(-2*1024*1024);});child.stderr.on('data',b=>{tail=(tail+String(b)).slice(-16000);});
   signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
   child.once('error',error=>{signal.removeEventListener('abort',abort);reject(error);});
   child.once('close',code=>{signal.removeEventListener('abort',abort);if(signal.aborted)reject(new Error('函数分析已取消或达到300秒期限；未完成结果不能算成功'));else if(code!==0)reject(new Error('Ghidra函数分析未完成：'+tail));else resolve();});
  });
  let result;try{const prefix='GATYUSHA_FUNCTION_RESULT:'+nonce+':',line=protocol.split(/\r?\n/).find(s=>s.startsWith(prefix));result=JSON.parse(line!.slice(prefix.length));}catch{throw new Error('函数分析没有产生成功回执：'+tail);}
  if(result.ok!==true)throw new Error(`函数分析失败：${String(result.error??'ANALYSIS_FAILED')}；请求VA=${target.address}，image_base=${String(result.image_base??'unknown')}。address必须是加载后的虚拟地址VA；若手头是RVA，先确认镜像基址并计算VA，不会自动换算或重放。`);
  if(typeof result.pseudocode!=='string'||!result.pseudocode||canonicalAddress(result.address)!==target.address)throw new Error('函数分析没有返回所请求入口的真实伪代码');
  const verified=await nativeFunctionTarget(ctx,p);if(verified.sha256!==target.sha256)throw new Error('分析期间样本已变化，结果不可作为当前样本证据');
  const output={...result,sha256:target.sha256,path:target.file,address:target.address,reused:false,limitations:'仅对该入口做反汇编和反编译；未做全程序分析，函数边界、名称、类型及全局/字符串引用未获完整恢复。',_meta:{provenance:{untrusted_content:true,source:'analysis_target'}}};
  results.set(key,structuredClone(output));if(results.size>32)results.delete(results.keys().next().value!);return output;
 }finally{release();if(alias)await rm(alias,{recursive:true,force:true});if(scratch)await rm(scratch,{recursive:true,force:true});}
}
