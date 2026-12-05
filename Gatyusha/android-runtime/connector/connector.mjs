#!/usr/bin/env node
import {randomUUID,createHash} from 'node:crypto';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readJson,atomicJson,StateStore,acquireProcessLock} from './state.mjs';
import {Adb,parseDevices,readRuntimeKey} from './adb.mjs';
import {AndroidRuntime} from './runtime.mjs';
import {PlatformRuntime} from './platform.mjs';
import {LiveChannel} from './live.mjs';
import {reconnectRequest,connectionWait} from './reconnect.mjs';
export {parseDevices};

export class Client {
 constructor(url,token){const u=new URL(url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.search||u.hash)throw new Error('平台地址无效');this.url=url.replace(/\/+$/,'');this.token=token;this.clockOffset=0;}
 serverNow(){return Date.now()+this.clockOffset;}
 async request(route,{method='POST',body,headers={},raw,timeout=15000}={}){
  const response=await fetch(this.url+route,{method,headers:{authorization:'Bearer '+this.token,...(!raw?{'content-type':'application/json'}:{}),...headers},body:raw??(body===undefined?undefined:JSON.stringify(body)),signal:this.signal?AbortSignal.any([this.signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout)});
  let value;try{value=await response.json();}catch(error){if(response.ok)throw error;value={error:'HTTP_'+response.status};}if(!response.ok)throw Object.assign(new Error(value.message??value.error??'平台请求失败'),{code:value.error,status:response.status});
  if(value.server_time)this.clockOffset=Date.parse(value.server_time)-Date.now();return value;
 }
 authorize(id){return this.request('/api/android/node-channel/commands/'+id+'/authorize',{body:{}});}
 upload(id,kind,mime,bytes){return this.request('/api/android/node-channel/commands/'+id+'/artifacts',{headers:{'content-type':mime,'x-artifact-kind':kind},raw:bytes,timeout:30000});}
 async download(token,commandId,max){
  if(!Number.isSafeInteger(max)||max<1||max>512*1024*1024)throw new Error('APK大小无效');
  const r=await fetch(this.url+'/api/android/node-channel/artifacts/'+token+'?command_id='+commandId,{headers:{authorization:'Bearer '+this.token},signal:AbortSignal.timeout(120000)});
  if(!r.ok)throw Object.assign(new Error('下载APK失败'),{code:'ARTIFACT_DOWNLOAD_FAILED'});
  const chunks=[];let n=0;for await(const b of r.body){n+=b.length;if(n>max)throw new Error('APK超过声明大小');chunks.push(b);}if(n!==max)throw new Error('APK下载不完整');return Buffer.concat(chunks);
 }
}
export async function forgetCompletedSessions(store,ids=[]){
 const forgotten=new Set(ids.filter(id=>store.value.sessions[id]?.cleaned===true));if(!forgotten.size)return;
 for(const id of forgotten)delete store.value.sessions[id];
 for(const [id,op] of Object.entries(store.value.operations))if(forgotten.has(op.binding?.session_id))delete store.value.operations[id];
 // Keep each device's fencing high-water mark across task deletion.
 await store.save();
}
export async function discover(adb){try{return{ok:true,devices:parseDevices((await adb.run(['devices','-l'],{timeout:10000,maxBytes:128*1024})).stdout)};}catch(e){return{ok:false,devices:[],reason:e.code??'ADB_UNAVAILABLE'};}}
export async function probe(adb,device){
 const read=async args=>{try{return(await adb.device(device.serial,args,{timeout:5000,maxBytes:128*1024})).stdout.trim();}catch{return null;}};
 const props=await read(['shell','getprop']);
 const property=name=>new RegExp('\\['+name.replace(/[.]/g,'\\.')+'\\]: \\[(.*?)\\]').exec(props??'')?.[1]??'';
 const user=await read(['shell','id']);
 const boot=await readRuntimeKey(adb,device.serial,property('ro.hardware')==='redroid').catch(()=>null);
 const identity=createHash('sha256').update((property('ro.serialno')||device.serial)+'\0'+property('ro.product.manufacturer')+'\0'+property('ro.product.model')).digest('hex');
 const cap=(state,reason=null)=>({state,reason_code:reason,checked_at:new Date().toISOString()});
 return{...device,identity,runtime_key:boot,model:property('ro.product.model')||device.model,android:property('ro.build.version.release'),build_type:property('ro.build.type'),debuggable:property('ro.debuggable')==='1',sdk:Number(property('ro.build.version.sdk'))||null,abi:property('ro.product.cpu.abi'),abis:property('ro.product.cpu.abilist').split(',').filter(Boolean),caps:{adb:cap(props!==null?'supported':'error',props===null?'ADB_UNAVAILABLE':null),ui_snapshot:cap('unknown','PROBE_ON_DEMAND'),screenshot:cap('unknown','PROBE_ON_DEMAND'),logcat:cap('unknown','PROBE_ON_DEMAND'),root:cap(user===null?'unknown':/uid=0\(/.test(user)?'supported':'unsupported'),frida_attach:cap('unknown'),video:cap('unknown','SCRCPY_PROBE_ON_DEMAND')}};
}
export async function main(argv=process.argv.slice(2),{signal:ownerSignal}={}){
 const flag=(name,fallback)=>{const i=argv.indexOf('--'+name);return i>=0?argv[i+1]:fallback;};
 const command=argv[0]??'status';const file=path.resolve(flag('state',path.join(process.env.XDG_CONFIG_HOME??path.join(homedir(),'.config'),'gatyusha-android','connection.json')));
 const state=await readJson(file,{}),url=flag('url',state.base_url??'http://127.0.0.1:18887');
 if(state.base_url&&new URL(url).origin!==new URL(state.base_url).origin&&command!=='enroll')throw new Error('运行地址与已绑定平台不同，请重新enroll，避免向错误服务发送凭据');
 const adb=new Adb(process.env.FAKE_ADB??flag('adb',state.adb??'adb'));
 if(command==='status'){console.log(JSON.stringify({node_id:state.node_id??null,base_url:state.base_url??null,paired:!!state.token,state_file:file}));return;}
 if(command==='discover'){console.log(JSON.stringify(await discover(adb)));return;}
 if(command==='doctor'){const d=await discover(adb);console.log(JSON.stringify({paired:!!state.token,base_url:url,adb:d,protocol_version:2,media:'scrcpy_h264_with_screenshot_fallback',frida:state.frida_python||flag('frida-python')?'configured_probe_required':'not_configured'},null,2));return;}
 if(command==='validate-profile'){
  const ledger=await StateStore.load(file+'.ledger.json'),platform=new PlatformRuntime({adb,store:ledger,client:null,root:file+'.virtual'});
  const p=await platform.validate({key:flag('key'),name:flag('name'),avdDir:flag('avd-dir'),sdkRoot:flag('sdk-root',process.env.ANDROID_HOME??process.env.ANDROID_SDK_ROOT),image:flag('redroid-image'),fridaServer:flag('frida-server'),docker:flag('docker','docker'),emulator:flag('emulator',path.join(flag('sdk-root',process.env.ANDROID_HOME??process.env.ANDROID_SDK_ROOT)??'','emulator/emulator'))});
  state.profiles??={};state.profiles[p.key]=p;state.adb=flag('adb',state.adb??'adb');await atomicJson(file,state);console.log(JSON.stringify({profile:platform.publicProfiles({[p.key]:p})[0],state_file:file}));return;
 }
 if(command==='enroll'){
  const code=flag('code');if(!code)throw new Error('enroll需要--code');const c=new Client(url,'');const r=await c.request('/api/android/connectors/claim',{body:{code}});await atomicJson(file,{...state,base_url:url,node_id:r.node_id,token:r.token,kind:r.kind,adb:flag('adb',state.adb??'adb')});console.log(JSON.stringify({paired:true,node_id:r.node_id,state_file:file}));return;
 }
 if(command!=='run'||!state.token)throw new Error('请先enroll配对，再run');
 const unlock=await acquireProcessLock(file+'.lock');let ledger;
 try{ledger=await StateStore.load(file+'.ledger.json');}catch(e){await unlock();throw e;}
 const client=new Client(url,state.token);const platform=state.kind==='platform'?new PlatformRuntime({adb,store:ledger,client,root:file+'.virtual'}):null;
 const controller=new AbortController();client.signal=controller.signal;
 const runtime=new AndroidRuntime({adb,store:ledger,client,workDir:file+'.work',fridaPython:flag('frida-python',state.frida_python??'python3')});
 let live,beat,watchdog,epoch;
 let closing=false,heartbeatBusy=false;const inflight=new Set();const probes=new Map(),probing=new Set();
 const heartbeat=async()=>{
  if(heartbeatBusy)return;heartbeatBusy=true;
  try{
   if(platform)void platform.reconcile().catch(e=>console.error('[container-recovery]',e.code??e.message));
   const found=await discover(adb),devices={};
   for(const d of found.devices){
    const cached=probes.get(d.serial);
    if(d.state==='device'&&(!cached||Date.now()-cached.at>3000)&&!probing.has(d.serial)&&probing.size<4){
     probing.add(d.serial);void probe(adb,d).then(value=>probes.set(d.serial,{at:Date.now(),value})).catch(()=>{}).finally(()=>probing.delete(d.serial));
    }
    const recent=cached&&Date.now()-cached.at<12000?cached.value:null;
    devices[d.serial]={...(recent??d),state:recent?d.state:'offline',identity:recent?.identity??'unverified:'+d.serial};
   }
   const r=await client.request('/api/android/node-channel/heartbeat',{body:{epoch,protocol_version:2,version:'connector-2',discovery_ok:found.ok,devices,completed_sessions:Object.entries(ledger.value.sessions).filter(([,s])=>s.cleaned).map(([id])=>id).slice(0,500)}});runtime.update(r.bindings,r.grants);await forgetCompletedSessions(ledger,r.forgotten_sessions);
  }finally{heartbeatBusy=false;}
 };
 const shutdown=()=>{closing=true;controller.abort();runtime.grants.clear();for(const r of runtime.running.values())r.controller.abort();};
 process.once('SIGTERM',shutdown);process.once('SIGINT',shutdown);
 ownerSignal?.addEventListener('abort',shutdown,{once:true});if(ownerSignal?.aborted)shutdown();
 try{
  const request=(route,options)=>reconnectRequest(client,route,options,controller.signal);
  const instance=randomUUID(),connect=await request('/api/android/node-channel/connect',{body:{instance_id:instance,protocol_version:2}});epoch=connect.connection_epoch;
  if(platform)await request('/api/android/node-channel/profiles',{body:{profiles:platform.publicProfiles(state.profiles)}});
  await ledger.save();live=new LiveChannel({client,epoch,runtime,adb});runtime.live=live;live.connect();
  beat=setInterval(()=>void heartbeat().catch(e=>{if(e.status===401||e.status===409)shutdown();else if(!closing)console.error('[heartbeat]',e.code??e.message);}),3000);
  watchdog=setInterval(()=>void runtime.watchdog().catch(e=>console.error('[cleanup]',e.code??e.message)),500);
  // A transient first heartbeat failure is recovered by the next heartbeat;
  // polling cannot grant a device action without its fresh server authorization.
  try{await heartbeat();}catch(e){if(e.status===401||e.status===409)throw e;if(!closing)console.error('[heartbeat]',e.code??e.message);}
  while(!closing){
   if(platform){const {job}=await request('/api/android/node-channel/device-jobs/pull',{body:{epoch}});if(job){const work=platform.execute(job,state.profiles??{}).then(result=>client.request('/api/android/node-channel/device-jobs/'+job.job_id+'/ack',{body:{result}}));inflight.add(work);work.finally(()=>inflight.delete(work)).catch(e=>console.error('[virtual-job]',e.code??e.message));}}
   const response=await request('/api/android/node-channel/pull',{body:{epoch}});const cmd=response.command;
   if(cmd){
    const job=(async()=>{
     let result;
     try{result=await runtime.execute(cmd);}catch(e){result={...runtime.binding(cmd),ok:false,reason:e.code??'COMMAND_REJECTED',detail:String(e.message??e).slice(0,500)};}
     if(result){const record=ledger.value.operations[cmd.payload.operation_id];await client.request('/api/android/node-channel/commands/'+cmd.command_id+'/ack',{body:{state:record?.state==='unknown_outcome'||result.reason==='UNKNOWN_OUTCOME'?'unknown_outcome':result.ok?'acked':'failed',result}});}
    })();inflight.add(job);job.finally(()=>inflight.delete(job)).catch(e=>console.error('[command]',e.code??e.message));
   }
   if(argv.includes('--once')){await Promise.allSettled(inflight);break;}
   await connectionWait(controller.signal,250);
  }
 }catch(e){if(!controller.signal.aborted)throw e;
 }finally{
  clearInterval(beat);clearInterval(watchdog);process.removeListener('SIGTERM',shutdown);process.removeListener('SIGINT',shutdown);
  ownerSignal?.removeEventListener('abort',shutdown);
  try{shutdown();await live?.close();await Promise.allSettled(inflight);await runtime.watchdog();await ledger.save();}finally{await unlock();}
 }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(e.code??'CONNECTOR_ERROR',e.message);process.exitCode=1;});
