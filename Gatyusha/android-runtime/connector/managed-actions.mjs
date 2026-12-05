import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,readFile,writeFile,unlink,rm} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {shellQuote} from './adb.mjs';
import {pidIdentity,stopOldHelper} from './frida.mjs';
const exec=promisify(execFile);
const fail=(code,message=code)=>Object.assign(new Error(message),{code});
const safePackage=p=>/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(p??'');
export async function cleanupManaged(runtime,session){
 const run=args=>runtime.adb.device(session.serial,args,{timeout:15000});
 const steps=[];
 if(session.capture){
  const c=session.capture;
  // Reverse order of acquisition. Keep the journal until restoration succeeds.
  if(c.proxy_changed){
   const current=(await run(['shell','settings','get','global','http_proxy'])).stdout.trim();
   if(current===c.proxy_value){
    await run(c.previous_proxy==='null'?['shell','settings','delete','global','http_proxy']:['shell','settings','put','global','http_proxy',c.previous_proxy]);
    if((await run(['shell','settings','get','global','http_proxy'])).stdout.trim()!==c.previous_proxy)throw fail('CLEANUP_PENDING','设备代理未恢复');
   }else if(current!==c.previous_proxy)throw fail('CLEANUP_PENDING','代理已被外部修改，保留现场');
   c.proxy_changed=false;await runtime.store.save();
  }
  if(c.reverse_port){await runtime.adb.device(session.serial,['reverse','--remove','tcp:'+c.reverse_port],{timeout:15000,allowFailure:true});if((await run(['reverse','--list'])).stdout.split(/\r?\n/).some(l=>l.split(/\s+/)[1]==='tcp:'+c.reverse_port))throw fail('CLEANUP_PENDING','抓包端口转发仍存在');}
  if(c.ca_remote){const present=await runtime.adb.device(session.serial,['shell','cat',c.ca_remote],{timeout:15000,allowFailure:true,binary:true});if(present.code===0){if(createHash('sha256').update(present.stdout).digest('hex')!==c.ca_sha256)throw fail('CLEANUP_PENDING','会话CA路径内容发生外部变化');await run(['shell','rm','-f',c.ca_remote]);if((await runtime.adb.device(session.serial,['shell','test','-e',c.ca_remote],{allowFailure:true})).code===0)throw fail('CLEANUP_PENDING','CA证书未删除');}}
  await stopOldHelper(c.process);await rm(c.dir,{recursive:true,force:true});session.capture=null;await runtime.store.save();steps.push('capture_proxy_ca_restored');
 }
 for(const f of [...session.forwards??[]]){
  await runtime.adb.device(session.serial,['forward','--remove','tcp:'+f],{timeout:15000,allowFailure:true});
  const remaining=(await run(['forward','--list'])).stdout.split(/\r?\n/).some(l=>{const fields=l.trim().split(/\s+/);return fields[0]===session.serial&&fields[1]==='tcp:'+f;});
  if(remaining)throw fail('CLEANUP_PENDING','会话端口转发仍存在');
  session.forwards=session.forwards.filter(v=>v!==f);await runtime.store.save();
 }
 await runtime.store.save();steps.push('session_port_forwards_removed');return steps;
}
export async function managedAction(runtime,command,signal){
 const p=command.payload,s=runtime.store.value.sessions[p.session_id];
 const run=(args,opts={})=>runtime.adb.device(p.serial,args,{signal,...opts});
 const upload=async(kind,result)=>{const bytes=Buffer.from(JSON.stringify(result));const a=await runtime.client.upload(command.command_id,kind,'application/json',bytes);return{ok:true,...result,artifact_id:a.id};};
 if(command.kind==='runtime_probe'){
  const r=await run(['shell','id']);return upload('runtime',{root:/uid=0\(/.test(r.stdout),caller:r.stdout.trim(),test_environment:'设备/root条件下的观察不能代替普通应用权限验证'});
 }
 if(command.kind==='runtime_intent'){
  if(!safePackage(s.package))throw fail('PACKAGE_NOT_OWNED','请先通过android_apk install登记当前会话目标');
  if(p.component&&!s.components?.some(c=>c.name===p.component&&(c.type===(p.target_type??'activity')||(!p.target_type&&c.type==='activity-alias'))))throw fail('COMPONENT_NOT_OWNED','组件未登记在当前会话的签名APK中');
  const args=['am',p.target_type==='receiver'?'broadcast':p.target_type==='service'?'start-service':'start','-n',s.package+'/'+(p.component??s.launch_activity)];
  if(p.uri){let u;try{u=new URL(p.uri);}catch{throw fail('INVALID_URI');}if(['file:','content:','javascript:','intent:','data:'].includes(u.protocol))throw fail('INVALID_URI','URI scheme不在当前APK声明范围内');args.push('-d',p.uri);}
  if(p.intent_action)args.push('-a',p.intent_action);
  for(const [key,value] of Object.entries(p.extras??{})){if(typeof value!=='string'||key.length>150||value.length>4000)throw fail('INVALID_ARGUMENT');args.push('--es',key,value);}
  // Root is never presented as an ordinary caller. Shell UID remains explicit evidence.
  const cmd=['su','2000',...args].map(shellQuote).join(' ');const r=await run(['shell',cmd],{allowFailure:true,maxBytes:256*1024});
  if(r.code!==0||/Permission Denial|SecurityException|Error:/.test(r.stdout+r.stderr))return{ok:false,reason:'INTENT_REJECTED',detail:(r.stdout+r.stderr).slice(0,2000),caller_uid:2000};
  return upload('runtime',{caller_uid:2000,ordinary_app_verified:false,stdout:r.stdout.slice(0,10000),stderr:r.stderr.slice(0,1000),component:p.component??s.launch_activity});
 }
 if(command.kind==='cdp_list'||command.kind==='cdp_evaluate'){
  if(!s.package)throw fail('PACKAGE_NOT_OWNED');
  const ps=(await run(['shell','ps','-A','-o','PID,NAME'])).stdout;
  const pids=new Set(ps.split(/\r?\n/).flatMap(line=>{const m=/^\s*(\d+)\s+(\S+)\s*$/.exec(line);return m&&(m[2]===s.package||m[2].startsWith(s.package+':'))?[m[1]]:[];}));
  const sockets=(await run(['shell','cat','/proc/net/unix'])).stdout.match(/@webview_devtools_remote_\d+/g)??[];
  const pages=[];
  for(const socket of [...new Set(sockets)]){
   if(!pids.has(socket.split('_').at(-1)))continue;
   const port=Number((await run(['forward','tcp:0','localabstract:'+socket.slice(1)])).stdout.trim());if(!Number.isInteger(port)||port<1||port>65535)throw fail('CDP_FORWARD_FAILED');
   s.forwards??=[];s.forwards.push(port);await runtime.store.save();
   try{
    const response=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});const bytes=await response.text();if(bytes.length>1024*1024)throw fail('OUTPUT_LIMIT');const list=JSON.parse(bytes);
    for(const page of list){if(!page.webSocketDebuggerUrl)continue;const ws=new URL(page.webSocketDebuggerUrl);ws.hostname='127.0.0.1';ws.port=String(port);if(ws.protocol!=='ws:')continue;pages.push({id:page.id,url:page.url,title:page.title});
     if(command.kind==='cdp_evaluate'&&page.id===p.page_id){const value=await evaluate(ws.href,p.source,signal);return upload('cdp',{page_id:page.id,url:page.url,source_sha256:createHash('sha256').update(p.source).digest('hex'),result:value,device_debug_only:true});}
    }
   }finally{await run(['forward','--remove','tcp:'+port]);s.forwards=s.forwards.filter(v=>v!==port);await runtime.store.save();}
  }
  if(command.kind==='cdp_evaluate')throw fail('CDP_TARGET_NOT_FOUND','页面不属于当前会话目标或已改变，请重新list');return upload('cdp',{pages,device_debug_only:true});
 }
 if(command.kind.startsWith('capture_')){
  if(command.kind==='capture_start'){
   if(s.capture)throw fail('CAPTURE_ALREADY_RUNNING');if(!s.package)throw fail('PACKAGE_NOT_OWNED');
   const identity=(await run(['shell','id'])).stdout;if(!/uid=0\(/.test(identity))throw fail('ROOT_REQUIRED','系统CA安装需要root，未改动环境');
   const dir=path.join(runtime.workDir,'capture-'+p.session_id);await mkdir(dir,{recursive:true,mode:0o700});s.capture={dir,proxy_changed:false};await runtime.store.save();
   await exec('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',path.join(dir,'ca.key'),'-out',path.join(dir,'ca.crt'),'-days','2','-subj','/CN=Gatyusha session '+p.session_id],{timeout:15000});
   const hash=(await exec('openssl',['x509','-subject_hash_old','-noout','-in',path.join(dir,'ca.crt')])).stdout.trim();if(!/^[0-9a-f]{8}$/.test(hash))throw fail('CA_INVALID');
   const ca='/system/etc/security/cacerts/'+hash+'.0';
   if((await run(['shell','test','-e',ca],{allowFailure:true})).code===0)throw fail('CA_COLLISION','证书路径已存在，未覆盖');
   const previous=(await run(['shell','settings','get','global','http_proxy'])).stdout.trim();
   s.capture={dir,previous_proxy:previous,ca_remote:ca,ca_sha256:createHash('sha256').update(await readFile(path.join(dir,'ca.crt'))).digest('hex'),proxy_changed:false};await runtime.store.save();
   const child=spawn('python3',['-u',path.join(import.meta.dirname,'capture-proxy.py'),dir,JSON.stringify(p.hosts)],{stdio:['ignore','pipe','pipe']});
   child.stderr.resume();child.once('error',()=>{});s.capture.process={pid:child.pid,identity:await pidIdentity(child.pid)};await runtime.store.save();
   const port=await new Promise((resolve,reject)=>{const lines=createInterface({input:child.stdout}),timer=setTimeout(()=>{lines.close();reject(fail('CAPTURE_START_FAILED'));},10000);const done=(err,value)=>{clearTimeout(timer);lines.close();err?reject(err):resolve(value);};child.once('error',e=>done(e));child.once('exit',()=>done(fail('CAPTURE_HELPER_EXITED')));lines.once('line',line=>{try{const v=JSON.parse(line);if(!v.port)throw Error();done(null,v.port);}catch{done(fail('CAPTURE_START_FAILED'));}});});
   if(!Number.isInteger(port)||port<1||port>65535)throw fail('CAPTURE_START_FAILED');
   s.capture.reverse_port=port;s.capture.proxy_value='127.0.0.1:'+port;await runtime.store.save();
   await run(['push',path.join(dir,'ca.crt'),ca]);await run(['shell','chmod','644',ca]);await run(['reverse','tcp:'+port,'tcp:'+port]);
   // Write the intention first, so cancellation/crash cannot lose restoration work.
   s.capture.proxy_changed=true;await runtime.store.save();await run(['shell','settings','put','global','http_proxy',s.capture.proxy_value]);
   if(runtime.frida.has(p.session_id)){await runtime.frida.get(p.session_id).close();runtime.frida.delete(p.session_id);s.frida_helper=null;await runtime.store.save();}
   await run(['shell','am','force-stop',s.package]);if(s.launch_activity)await run(['shell','am','start','-W','-n',s.package+'/'+s.launch_activity]);
   return upload('capture',{started:true,target_restarted:true,frida_requires_reload:true,hosts:p.hosts,scope:'仅捕获声明主机；不支持的流量被拒绝',ca_installed:true});
  }
  if(!s.capture)throw fail('CAPTURE_NOT_RUNNING');
  if(command.kind==='capture_read'){
   const data=await readFile(path.join(s.capture.dir,'capture.jsonl')).catch(e=>{if(e.code==='ENOENT')return Buffer.alloc(0);throw e;});if(data.length>8*1024*1024)throw fail('OUTPUT_LIMIT');
   const events=data.toString().split('\n').filter(Boolean).map(v=>JSON.parse(v));return upload('capture',{events:events.slice(-100),total:events.length,truncated:events.length>100});
  }
  if(command.kind==='capture_stop'){const steps=await cleanupManaged(runtime,s);return{ok:true,steps};}
 }
 return null;
}
async function evaluate(url,source,signal){
 if(typeof source!=='string'||!source||Buffer.byteLength(source)>65536)throw fail('INVALID_SCRIPT');
 return new Promise((resolve,reject)=>{let done=false;const ws=new WebSocket(url),timer=setTimeout(()=>finish(fail('CDP_TIMEOUT')),10000);const finish=(err,v)=>{if(done)return;done=true;clearTimeout(timer);signal.removeEventListener('abort',abort);ws.close();err?reject(err):resolve(v);};const abort=()=>finish(fail('CANCELLED'));signal.addEventListener('abort',abort,{once:true});
  ws.onopen=()=>ws.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:source,returnByValue:true,awaitPromise:true}}));ws.onerror=()=>finish(fail('CDP_FAILED'));ws.onmessage=e=>{if(typeof e.data!=='string'||e.data.length>1024*1024)return finish(fail('OUTPUT_LIMIT'));try{const v=JSON.parse(e.data);if(v.id===1){if(v.error||v.result?.exceptionDetails)return finish(fail('CDP_EVALUATION_FAILED',JSON.stringify(v.error??v.result.exceptionDetails)));finish(null,v.result);}}catch{finish(fail('CDP_FAILED'));}};
 });
}
