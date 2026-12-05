import {managedAction,cleanupManaged} from './managed-actions.mjs';
import {cleanupScrcpyResources} from './scrcpy.mjs';
import {createHash} from 'node:crypto';
import {mkdir,writeFile,unlink,readFile} from 'node:fs/promises';
import path from 'node:path';
import {shellQuote,foregroundPackage,readRuntimeKey} from './adb.mjs';
import {FridaHelper,stopOldHelper} from './frida.mjs';

const fail=(reason,detail)=>Object.assign(new Error(detail??reason),{code:reason});
const decimal=v=>{const s=String(v??'');if(!/^(0|[1-9][0-9]*)$/.test(s))throw fail('INVALID_ENVELOPE');return BigInt(s);};
export class AndroidRuntime {
 constructor({adb,store,client,workDir,fridaPython='python3',now=()=>performance.now()}){
  this.fridaPython=fridaPython;this.frida=new Map();this.adb=adb;this.store=store;this.client=client;this.workDir=workDir;this.now=now;this.bindings=new Map();this.grants=new Map();this.running=new Map();this.calls=new Map();this.tails=new Map();this.cleaning=new Set();
  for(const op of Object.values(store.value.operations))if(op.state==='running'){op.state='unknown_outcome';op.result={...op.binding,ok:false,reason:'UNKNOWN_OUTCOME'};}
 }
 update(bindings,grants){
  this.bindings=new Map(bindings.map(b=>[b.device_id,b]));this.grants=new Map(grants.map(g=>[g.session_id,{...g,until:this.now()+Math.max(0,g.lease_remaining_ms)}]));
  let changed=false;for(const g of grants){const s=this.store.value.sessions[g.session_id];if(s){if(s.login_hold!==(g.login_hold===true)){s.login_hold=g.login_hold===true;changed=true;}if(g.retain_until_release===true&&!s.retain_until_release){s.retain_until_release=true;changed=true;}}}if(changed)void this.store.save();
 }
 async watchdog(){
  for(const [id,run] of this.running){const grant=this.grants.get(run.sessionId);if(!grant||grant.until<=this.now()||grant.control_owner!==run.owner||String(grant.control_revision)!==String(run.revision)){run.controller.abort();}}
  for(const [sid,session] of Object.entries(this.store.value.sessions)){
   if(session.cleaned||session.login_hold||session.retain_until_release||this.running.has(session.device_id))continue;const grant=this.grants.get(sid);
   if((!grant||grant.until<=this.now())&&!this.cleaning.has(session.device_id)){
    this.cleaning.add(session.device_id);const tail=(this.tails.get(session.device_id)??Promise.resolve()).catch(()=>{}).then(()=>this.cleanup(sid)).catch(e=>{session.cleanup_error=e.code??String(e);}).finally(()=>this.cleaning.delete(session.device_id));this.tails.set(session.device_id,tail);await tail;
   }
  }
 }
 async cleanup(sid){
  await this.live?.stopSession(sid);
  const s=this.store.value.sessions[sid];if(!s)return{complete:true,steps:['no_local_resources']};
  const current=this.store.value.devices[s.device_id];if(current?.session_id&&current.session_id!==sid)throw fail('STALE_SESSION','设备已由另一会话持有，不能清理其资源');
  if(s.physical_identity){
   const props=(await this.adb.device(s.serial,['shell','getprop'],{timeout:5000,maxBytes:128*1024})).stdout;
   const prop=name=>new RegExp('\\['+name.replace(/[.]/g,'\\.')+'\\]: \\[(.*?)\\]').exec(props)?.[1]??'';
   const identity=createHash('sha256').update((prop('ro.serialno')||s.serial)+'\0'+prop('ro.product.manufacturer')+'\0'+prop('ro.product.model')).digest('hex');
   if(identity!==s.physical_identity)throw fail('IDENTITY_MISMATCH','当前ADB序号已指向其他手机，保留现场并等待原手机重新连接');
  }
  for(const resource of s.media_resources??[])await cleanupScrcpyResources(this.adb,s.serial,resource);
  s.media_resources=[];await this.store.save();
  const steps=await cleanupManaged(this,s);
  if(this.frida.has(sid)){await this.frida.get(sid).close();this.frida.delete(sid);s.frida_helper=null;await this.store.save();steps.push('frida_detached');}
  else if(s.frida_helper){await stopOldHelper(s.frida_helper);s.frida_helper=null;await this.store.save();steps.push('old_frida_helper_stopped');}

  if(s.package){
   const listed=await this.adb.device(s.serial,['shell','pm','list','packages',s.package],{timeout:15000});
   if(listed.stdout.split(/\r?\n/).includes('package:'+s.package)){
    const remote=(await this.adb.device(s.serial,['shell','pm','path',s.package])).stdout.trim().split(/\r?\n/).find(l=>l.startsWith('package:'))?.slice(8);
    if(!remote?.startsWith('/data/app/'))throw fail('PACKAGE_OWNERSHIP_CHANGED','无法证明当前应用仍为本会话安装，保留用户应用');
    const verify=path.join(this.workDir,'verify-'+sid+'.apk');
    await this.adb.device(s.serial,['pull',remote,verify],{timeout:60000});
    let actual;try{actual=createHash('sha256').update(await readFile(verify)).digest('hex');}finally{await unlink(verify).catch(()=>{});}
    if(actual!==s.sha256)throw fail('PACKAGE_OWNERSHIP_CHANGED','应用在测试期间被替换，保留用户修改并等待人工确认');
    await this.adb.device(s.serial,['shell','am','force-stop',s.package],{timeout:15000});steps.push('target_app_stopped');
    if(s.new_install){await this.adb.device(s.serial,['uninstall',s.package],{timeout:60000});const check=await this.adb.device(s.serial,['shell','pm','list','packages',s.package],{timeout:15000});if(check.stdout.split(/\r?\n/).includes('package:'+s.package))throw fail('CLEANUP_PENDING','卸载后目标包仍在设备上');steps.push('test_install_removed');}
   }else steps.push('test_app_already_absent');
  }
  for(const remote of s.remote_files??[]){if(remote==='/data/local/tmp/gatyusha-'+sid+'.xml')await this.adb.device(s.serial,['shell','rm','-f',remote],{timeout:15000});}
  for(const file of s.files??[]){if(path.resolve(file).startsWith(path.resolve(this.workDir)+path.sep)){await unlink(file).catch(e=>{if(e.code!=='ENOENT')throw e;});}}
  steps.push('temporary_files_removed');
  s.cleaned=true;s.cleanup_error=null;s.files=[];if(current?.session_id===sid)current.session_id=null;await this.store.save();return{complete:true,steps};
 }
 binding(command){const p=command.payload??{};return{operation_id:p.operation_id,device_id:p.device_id,session_id:p.session_id,runtime_generation:p.runtime_generation,fence_epoch:p.fence_epoch,control_revision:p.control_revision};}
 async execute(command){
  const p=command.payload??{},key=p.operation_id;
  if(this.calls.has(key))return this.calls.get(key);
  if(['session_stop','session_control','session_resume'].includes(command.kind))this.running.get(p.device_id)?.controller.abort();
  const previous=this.tails.get(p.device_id)??Promise.resolve();
  const job=previous.catch(()=>{}).then(()=>this.performCommand(command));this.calls.set(key,job);this.tails.set(p.device_id,job.catch(()=>{}));
  try{return await job;}finally{this.calls.delete(key);}
 }
 async performCommand(command){
  const p=command.payload??{},opid=String(p.operation_id??'');if(!opid)throw fail('INVALID_ENVELOPE');
  const cached=this.store.value.operations[opid];
  if(cached){if(cached.params_hash!==p.params_hash)throw fail('IDEMPOTENCY_CONFLICT');return cached.state==='running'?null:{...cached.result,...cached.binding};}
  if(command.query_only)return{...this.binding(command),ok:false,reason:'UNKNOWN_OUTCOME'};
  const b=this.bindings.get(p.device_id);if(!b||b.identity!==p.identity||b.transport?.serial!==p.serial)throw fail('IDENTITY_MISMATCH');
  const stop=command.kind==='session_stop',interrupt=stop||['session_control','session_resume'].includes(command.kind),existing=this.running.get(p.device_id);
  if(existing){if(!interrupt)return null;existing.controller.abort();await existing.done;}
  if(!stop&&Number(b.runtime_generation)!==Number(p.runtime_generation))throw fail('STALE_RUNTIME_GENERATION');
  const old=this.store.value.devices[p.device_id];const fence=decimal(p.fence_epoch);
  if(old&&fence<decimal(old.fence_epoch))throw fail('STALE_FENCE');
  if(old&&fence===decimal(old.fence_epoch)&&old.session_id&&old.session_id!==p.session_id)throw fail('STALE_SESSION');
  if(!Number.isFinite(Date.parse(p.deadline_at))||Date.parse(p.deadline_at)<=(this.client.serverNow?.()??Date.now()))throw fail('COMMAND_EXPIRED');
  // The server rechecks task, lease and control ownership immediately before every side effect.
  const authorized=await this.client.authorize(command.command_id);
  const canonical=v=>Array.isArray(v)?'['+v.map(canonical).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}':JSON.stringify(v);
  if(authorized.kind!==command.kind||canonical(authorized.payload)!==canonical(p))throw fail('INVALID_ENVELOPE');
  if(!stop&&b.transport?.runtime_key){
   const actual=await readRuntimeKey(this.adb,p.serial,b.transport.runtime_key.includes(':init:'));
   if(!actual||actual!==b.transport.runtime_key||actual!==p.runtime_key)throw fail('STALE_RUNTIME_GENERATION','设备已重启或同一ADB序号指向其他设备，等待心跳重新识别');
  }
  if(!stop)this.grants.set(p.session_id,{session_id:p.session_id,device_id:p.device_id,runtime_generation:p.runtime_generation,fence_epoch:p.fence_epoch,control_owner:p.control_owner,control_revision:p.control_revision,until:this.now()+Math.max(0,authorized.lease_remaining_ms)});
  const ctl=new AbortController();const op={binding:this.binding(command),params_hash:p.params_hash,state:'running',started_at:new Date().toISOString()};
  this.store.value.operations[opid]=op;
  this.store.value.devices[p.device_id]={fence_epoch:String(p.fence_epoch),session_id:p.session_id};
  if(command.kind==='session_start')this.store.value.sessions[p.session_id]={device_id:p.device_id,serial:p.serial,physical_identity:b.transport?.physical_identity??null,files:[],cleaned:false,retain_until_release:p.retain_until_release===true};
  if(this.store.value.sessions[p.session_id]&&p.retain_until_release===true)this.store.value.sessions[p.session_id].retain_until_release=true;
  await this.store.save();
  let finish;const done=new Promise(r=>finish=r);this.running.set(p.device_id,{sessionId:p.session_id,controller:ctl,owner:p.control_owner,revision:p.control_revision,done});
  const timeout=setTimeout(()=>ctl.abort(),Math.max(1,Date.parse(p.deadline_at)-(this.client.serverNow?.()??Date.now())));
  try{
   const result=await this.perform(command,ctl.signal);op.result={...result,...op.binding,completed_at:new Date().toISOString()};op.state=result.ok?'succeeded':'failed';
  }catch(e){op.result={...op.binding,ok:false,reason:e.code??'DEVICE_COMMAND_FAILED',detail:String(e.message??e).slice(0,1000),completed_at:new Date().toISOString()};op.state=['CANCELLED','ADB_TIMEOUT'].includes(e.code)?'unknown_outcome':'failed';}
  finally{clearTimeout(timeout);await this.store.save();this.running.delete(p.device_id);finish();}
  return op.result;
 }
 async perform(command,signal){
  const p=command.payload,s=p.serial;const run=(args,options={})=>this.adb.device(s,args,{signal,...options});
  const session=this.store.value.sessions[p.session_id];
  if(command.kind==='session_start'){
   for(;;){const r=await run(['shell','getprop','sys.boot_completed']);if(r.stdout.trim()==='1')return{ok:true,boot_completed:'1'};await new Promise(r=>setTimeout(r,300));signal.throwIfAborted();}
  }
  if(command.kind==='session_resume'){
   const boot=await run(['shell','getprop','sys.boot_completed']);if(boot.stdout.trim()!=='1')throw fail('DEVICE_NOT_READY','设备尚未启动完成，保留现场并等待恢复');
   let local=this.store.value.sessions[p.session_id];
   if(!local||local.cleaned){local={device_id:p.device_id,serial:p.serial,physical_identity:this.bindings.get(p.device_id)?.transport?.physical_identity??null,files:[],cleaned:false,retain_until_release:true};this.store.value.sessions[p.session_id]=local;}
   if(!p.package)return{ok:true,boot_completed:'1',application_preserved:false,note:'尚无成功安装记录，Worker可继续原安装步骤'};
   if(!/^[A-Za-z0-9_.]+$/.test(p.package)||!/^([a-f0-9]{64})$/.test(p.sha256??''))throw fail('INVALID_PACKAGE');
   const listed=await run(['shell','pm','list','packages',p.package]);if(!listed.stdout.split(/\r?\n/).includes('package:'+p.package))throw fail('APP_MISSING','测试应用已被移除，无法保证原登录数据；任务保持暂停，请先恢复原应用');
   const remote=(await run(['shell','pm','path',p.package])).stdout.trim().split(/\r?\n/).find(l=>l.startsWith('package:'))?.slice(8);
   if(!remote?.startsWith('/data/app/'))throw fail('PACKAGE_OWNERSHIP_CHANGED','应用安装来源已变化，保留现场');
   const verify=path.join(this.workDir,'resume-'+p.operation_id+'.apk');await run(['pull',remote,verify],{timeout:60000});
   let hash;try{hash=createHash('sha256').update(await readFile(verify)).digest('hex');}finally{await unlink(verify).catch(()=>{});}
   if(hash!==p.sha256)throw fail('PACKAGE_OWNERSHIP_CHANGED','应用已被替换，不能恢复旧测试上下文');
   local.package=p.package;local.sha256=p.sha256;local.new_install=local.new_install??true;local.launch_activity=p.launch_activity??local.launch_activity;local.retain_until_release=true;
   const activity=local.launch_activity;
   if(activity)await run(['shell','am','start','-W','-n',p.package+'/'+activity],{timeout:30000});
   else await run(['shell','monkey','-p',p.package,'-c','android.intent.category.LAUNCHER','1'],{timeout:30000});
   const foreground=foregroundPackage((await run(['shell','dumpsys','activity','activities'])).stdout);
   if(foreground!==p.package)throw fail('APP_NOT_FOREGROUND','应用未能恢复前台，保留现场并等待重试');
   await this.store.save();return{ok:true,boot_completed:'1',application_preserved:true,package:p.package,sha256:hash,foreground:true};
  }
  if(command.kind==='session_stop')return{ok:true,stopped:true,cleanup:await this.cleanup(p.session_id)};
  if(!session||session.cleaned)throw fail('SESSION_NOT_RUNNING');
  if(command.kind==='session_control'){
   await this.live?.stopSession(p.session_id);
   session.login_hold=p.login_hold===true;await this.store.save();
   if(this.frida.has(p.session_id)){await this.frida.get(p.session_id).close();this.frida.delete(p.session_id);session.frida_helper=null;await this.store.save();}
   return{ok:true,control_owner:p.control_owner,control_revision:p.control_revision};
  }
  if(/^(runtime_|cdp_|capture_)/.test(command.kind)){try{const result=await managedAction(this,command,signal);if(result)return result;}catch(e){if(command.kind==='capture_start'){try{await cleanupManaged(this,session);}catch(clean){session.cleanup_error=clean.code??String(clean);await this.store.save();throw clean;}}throw e;}}
  if(command.kind.startsWith('frida_')){
   if(!session.package)throw fail('APP_NOT_LAUNCHED','先安装并启动本会话目标包');
   if(!this.frida.has(p.session_id)){
    if(session.frida_helper){await stopOldHelper(session.frida_helper);session.frida_helper=null;}
    const helper=new FridaHelper(s,this.fridaPython);this.frida.set(p.session_id,helper);session.frida_helper=await helper.record();await this.store.save();
   }
   const helper=this.frida.get(p.session_id),action=command.kind.slice(6);let params={action};
   if(action==='load'){
    if(typeof p.source!=='string'||Buffer.byteLength(p.source)>65536||!p.source)throw fail('INVALID_SCRIPT');
    const pid=(await run(['shell','pidof',session.package])).stdout.trim().split(/\s+/)[0];if(!/^[0-9]+$/.test(pid))throw fail('APP_NOT_RUNNING');
    params={action,source:p.source,script_id:p.operation_id,pid:Number(pid)};
   }else if(action==='unload'){if(!/^[a-f0-9-]{36}$/.test(p.script_id))throw fail('INVALID_SCRIPT');params={action,script_id:p.script_id};}
   else if(action==='events')params={action,cursor:Number(p.cursor??0)};
   else if(action!=='probe')throw fail('UNSUPPORTED_COMMAND');
   const result=await helper.request(params,signal);
   if(!result.ok)throw fail(result.reason??'FRIDA_FAILED',result.detail);
   if(action==='events'){const artifact=await this.client.upload(command.command_id,'frida','application/json',Buffer.from(JSON.stringify(result)));return{ok:true,artifact_id:artifact.id,next_cursor:result.next_cursor,truncated:result.truncated,events:result.events.slice(-10)};}
   return result;
  }
  if(command.kind==='screenshot'){
   const r=await run(['exec-out','screencap','-p'],{binary:true,maxBytes:12*1024*1024});const a=await this.client.upload(command.command_id,'screenshot','image/png',r.stdout);return{ok:true,artifact_id:a.id};
  }
  const dump=async()=>{const remote='/data/local/tmp/gatyusha-'+p.session_id+'.xml';session.remote_files??=[];if(!session.remote_files.includes(remote)){session.remote_files.push(remote);await this.store.save();}await run(['shell','uiautomator','dump',remote]);const r=await run(['shell','cat',remote],{maxBytes:2*1024*1024});if(!r.stdout.includes('</hierarchy>'))throw fail('UI_DUMP_INVALID');return r.stdout;};
  if(command.kind==='ui_dump'){const xml=await dump();const a=await this.client.upload(command.command_id,'ui','application/xml',Buffer.from(xml));return{ok:true,artifact_id:a.id};}
  if(command.kind==='foreground'){const r=await run(['shell','dumpsys','activity','activities']);return{ok:true,package:foregroundPackage(r.stdout)};}
  if(command.kind==='logcat'){
   if(!session.package)throw fail('APP_NOT_LAUNCHED');const pid=(await run(['shell','pidof',session.package])).stdout.trim().split(/\s+/)[0];if(!/^[0-9]+$/.test(pid))throw fail('APP_NOT_RUNNING');
   const r=await run(['logcat','-d','--pid='+pid,'-t',String(Math.min(500,p.lines??200))],{maxBytes:512*1024});const bytes=Buffer.from(r.stdout);const a=await this.client.upload(command.command_id,'logcat','text/plain; charset=utf-8',bytes.length?bytes:Buffer.from('(no log entries)'));return{ok:true,artifact_id:a.id,lines:r.stdout.slice(-16000),truncated:r.stdout.length>16000};
  }
  if(command.kind==='apk_install'){
   const pkg=String(p.package??'');if(!/^[A-Za-z0-9_.]+$/.test(pkg))throw fail('INVALID_PACKAGE');
   if(session.package&&session.package!==pkg)throw fail('SESSION_APK_CHANGED','一个会话只管理一个测试包；先释放清理，再申请会话安装其他APK');
   const listed=await run(['shell','pm','list','packages',pkg]);const preexisting=listed.stdout.split(/\r?\n/).includes('package:'+pkg);
   if(preexisting&&session.package!==pkg)throw fail('PACKAGE_ALREADY_INSTALLED','手机已存在同包名应用。请使用专用测试设备或明确移除自己的测试安装后重试；不会替你卸载原应用。');
   await mkdir(this.workDir,{recursive:true,mode:0o700});const file=path.join(this.workDir,p.operation_id+'.apk');session.files.push(file);await this.store.save();
   const bytes=await this.client.download(p.artifact_token,command.command_id,Number(p.size));if(createHash('sha256').update(bytes).digest('hex')!==p.sha256)throw fail('ARTIFACT_HASH_MISMATCH');await writeFile(file,bytes,{mode:0o600});
   session.new_install=session.package===pkg?session.new_install:!preexisting;session.package=pkg;session.artifact_id=p.artifact_id;session.sha256=p.sha256;session.launch_activity=p.launch_activity??null;session.components=p.components??[];session.schemes=p.schemes??[];await this.store.save();
   await this.client.authorize(command.command_id);signal.throwIfAborted();const r=await run(['install','-r',file],{timeout:180000});if(!/^Success\s*$/m.test(r.stdout))throw fail('INSTALL_FAILED',r.stdout.slice(0,1000));
   return{ok:true,installed:true,package:pkg,sha256:p.sha256};
  }
  if(command.kind==='apk_launch'){
   if(!session.package||p.package!==session.package)throw fail('PACKAGE_NOT_OWNED','只启动本会话经过安装校验的APK');
   const activity=p.activity??session.launch_activity;
   if(activity){if(!/^[A-Za-z0-9_.$]+$/.test(activity))throw fail('INVALID_ACTIVITY');await run(['shell','am','start','-W','-n',p.package+'/'+activity]);}
   else await run(['shell','am','start','-W','-a','android.intent.action.MAIN','-c','android.intent.category.LAUNCHER','-p',p.package]);
   for(let i=0;i<20;i++){const top=foregroundPackage((await run(['shell','dumpsys','activity','activities'])).stdout);if(top===p.package)return{ok:true,launched:true,foreground:true,package:top};await new Promise(r=>setTimeout(r,300));signal.throwIfAborted();}throw fail('APP_NOT_FOREGROUND','应用未进入前台，可能崩溃或等待系统/用户确认');
  }
  if(['input_tap','input_swipe'].includes(command.kind)){
   const xml=await dump();if(createHash('sha256').update(xml).digest('hex')!==p.ui_revision)throw fail('STALE_SNAPSHOT');
   const rotation=Number(/<hierarchy[^>]*rotation="([0-3])"/.exec(xml)?.[1]??0);if(rotation!==p.rotation)throw fail('STALE_SNAPSHOT');
   const points=command.kind==='input_tap'?[p.x,p.y]:[p.x1,p.y1,p.x2,p.y2];if(points.some(v=>!Number.isInteger(v)||v<0||v>8191))throw fail('INVALID_COORDINATES');
   await this.client.authorize(command.command_id);signal.throwIfAborted();await run(['shell','input',command.kind==='input_tap'?'tap':'swipe',...points.map(String),...(command.kind==='input_swipe'?[String(p.duration??300)]:[])]);return{ok:true};
  }
  if(command.kind==='input_key'){if(!Number.isInteger(p.keycode)||p.keycode<0||p.keycode>300)throw fail('INVALID_KEYCODE');await run(['shell','input','keyevent',String(p.keycode)]);return{ok:true};}
  if(command.kind==='input_text'){
   if(typeof p.text!=='string'||!p.text||p.text.length>2000)throw fail('INVALID_TEXT');
   if(/[^\x20-\x7e]/.test(p.text))throw fail('UNICODE_IME_REQUIRED','当前设备需要安装受管输入法才能可靠输入Unicode文本');
   await run(['shell','input text '+shellQuote(p.text.replace(/ /g,'%s'))]);return{ok:true,length:p.text.length};
  }
  throw fail('UNSUPPORTED_COMMAND');
 }
}
