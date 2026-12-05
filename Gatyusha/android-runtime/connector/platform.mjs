import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,constants} from 'node:fs';
import {access,readFile,writeFile,mkdir,open,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {Adb,parseDevices} from './adb.mjs';
import {RedroidRuntime} from './redroid.mjs';

const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const config=s=>Object.fromEntries(s.split(/\r?\n/).filter(l=>l.includes('=')).map(l=>{const i=l.indexOf('=');return[l.slice(0,i).trim(),l.slice(i+1).trim()];}));
async function hashFile(file){const hash=createHash('sha256');for await(const b of createReadStream(file))hash.update(b);return hash.digest('hex');}
async function processIdentity(pid){try{const stat=await readFile('/proc/'+pid+'/stat','utf8');return stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];}catch{return null;}}
async function vacant(port){return new Promise(resolve=>{const s=net.createServer();s.once('error',()=>resolve(false));s.listen(port,'127.0.0.1',()=>s.close(()=>resolve(true)));});}

/** SDK paths come only from a local operator configuration, never an agent tool. */
export class PlatformRuntime {
 constructor({adb,store,client,root}){this.adb=adb;this.store=store;this.client=client;this.root=path.resolve(root);this.jobs=new Map();store.value.platform??={instances:{},jobs:{}};this.redroid=new RedroidRuntime({adb,store,root});}
 async acceleration(emulator){
  if(process.platform!=='linux')fail('PLATFORM_UNSUPPORTED','当前虚拟节点执行器需要Linux和KVM');
  try{await access('/dev/kvm',constants.R_OK|constants.W_OK);}catch{fail('KVM_UNAVAILABLE','运行节点没有可访问的/dev/kvm；请使用支持虚拟化的Linux节点');}
  await new Adb(emulator).run(['-accel-check'],{timeout:15000,maxBytes:128*1024});
 }
 async reconcile(){
  if(this.reconciling||Date.now()-(this.lastReconcile??0)<30000)return;
  this.reconciling=true;this.lastReconcile=Date.now();
  try{
   for(const instance of Object.values(this.store.value.platform.instances)){
    if(instance.runtime!=='redroid'||!instance.frida_server)continue;
    try{await this.redroid.boot(instance);}catch(e){console.error('[container-recovery]',instance.device_id,e.code??e.message);}
   }
  }finally{this.reconciling=false;}
 }
 async fingerprint(profile){
  const entries=[['config.ini',await hashFile(path.join(profile.avd_dir,'config.ini'))]];
  for(const name of ['source.properties','system.img','vendor.img','ramdisk.img','kernel-ranchu','kernel-ranchu-64','userdata.img']){
   try{entries.push([name,await hashFile(path.join(profile.image_dir,name))]);}catch(e){if(e.code!=='ENOENT')throw e;}
  }
  if(!entries.some(([name])=>name==='system.img'))fail('PROFILE_NOT_READY','镜像缺少system.img');
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
 }
 async validate({key,name,avdDir,sdkRoot,emulator,image:redroidImage,docker,fridaServer}){
  if(redroidImage)return this.redroid.validate({key,name,image:redroidImage,docker,fridaServer});
  if(!/^[a-zA-Z0-9_-]{1,80}$/.test(key))fail('INVALID_ARGUMENT','镜像key只能包含字母数字下划线与短横线');
  const avd=await realpath(avdDir),sdk=await realpath(sdkRoot),settings=config(await readFile(path.join(avd,'config.ini'),'utf8'));
  const image=await realpath(path.resolve(sdk,settings['image.sysdir.1']??''));
  const p={key,name:name??key,avd_dir:avd,sdk_root:sdk,image_dir:image,emulator:await realpath(emulator)};
  await this.acceleration(p.emulator);p.image_digest=await this.fingerprint(p);
  p.emulator_version=(await new Adb(p.emulator).run(['-version'],{timeout:10000,maxBytes:128*1024})).stdout.slice(0,500);
  const id=randomUUID();let instance;
  try{
   instance=await this.start(id,p);p.api_level=instance.sdk;p.abi=instance.abi;p.validation={boot_completed:'1',sdk:instance.sdk,abi:instance.abi,checked_at:new Date().toISOString()};return p;
  }finally{if(instance||this.store.value.platform.instances[id])await this.destroy(id);}
 }
 publicProfiles(profiles){return Object.values(profiles??{}).map(p=>({key:p.key,name:p.name,runtime:p.runtime??'emulator',api_level:p.api_level,abi:p.abi,image_digest:p.image_digest,emulator_version:p.emulator_version,validation:p.validation}));}
 async start(id,profile){
  if(profile.runtime==='redroid')return this.redroid.start(id,profile);
  const saved=this.store.value.platform.instances[id];
  if(saved){if(await processIdentity(saved.pid)!==saved.process_identity)fail('UNKNOWN_OUTCOME','虚拟机进程身份已改变，需要检查运行节点');return this.boot(saved);}
  await this.acceleration(profile.emulator);
  if(await this.fingerprint(profile)!==profile.image_digest)fail('PROFILE_CHANGED','镜像已改变，请重新validate-profile');
  const name='vb_'+id.replaceAll('-',''),avdHome=path.join(this.root,'avds'),dir=path.join(avdHome,name+'.avd');
  await mkdir(dir,{recursive:true,mode:0o700});
  const settings=config(await readFile(path.join(profile.avd_dir,'config.ini'),'utf8'));
  Object.assign(settings,{'AvdId':name,'avd.ini.displayname':name,'image.sysdir.1':profile.image_dir,'hw.sdCard':'no','disk.dataPartition.path':path.join(dir,'userdata-qemu.img')});delete settings['sdcard.path'];
  await writeFile(path.join(dir,'config.ini'),Object.entries(settings).map(([k,v])=>k+'='+v).join('\n'),{mode:0o600});
  await writeFile(path.join(avdHome,name+'.ini'),'avd.ini.encoding=UTF-8\npath='+dir+'\ntarget=android-'+(profile.api_level??settings['target']?.replace('android-','')??'34')+'\n',{mode:0o600});
  const connected=parseDevices((await this.adb.run(['devices','-l'],{timeout:10000})).stdout).map(d=>d.serial);
  let port;for(let n=5554;n<5682;n+=2)if(!connected.includes('emulator-'+n)&&await vacant(n)&&await vacant(n+1)){port=n;break;}
  if(!port)fail('NODE_CAPACITY','没有空闲模拟器端口');
  const log=await open(path.join(dir,'emulator.log'),'a',0o600);
  const child=spawn(profile.emulator,['-avd',name,'-no-window','-no-audio','-no-snapshot','-gpu','swiftshader','-port',String(port),'-data',path.join(dir,'userdata-qemu.img')],{env:{...process.env,ANDROID_HOME:profile.sdk_root,ANDROID_SDK_ROOT:profile.sdk_root,ANDROID_AVD_HOME:avdHome},stdio:['ignore',log.fd,log.fd],detached:true});
  try{await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});}finally{await log.close();}
  child.unref();const process_identity=await processIdentity(child.pid);if(!process_identity)fail('EMULATOR_EXITED','模拟器启动后立即退出，请检查运行节点日志');
  const instance={device_id:id,pid:child.pid,process_identity,serial:'emulator-'+port,dir,avd_home:avdHome,name,profile_key:profile.key};
  this.store.value.platform.instances[id]=instance;await this.store.save();
  try{return await this.boot(instance);}catch(e){await this.destroy(id).catch(()=>{});throw e;}
 }
 async boot(instance){
  if(instance.runtime==='redroid')return this.redroid.boot(instance);
  const until=Date.now()+240000;let boot='';
  while(Date.now()<until){
   if(await processIdentity(instance.pid)!==instance.process_identity)fail('EMULATOR_EXITED','模拟器进程已退出或身份变化');
   try{boot=(await this.adb.device(instance.serial,['shell','getprop','sys.boot_completed'],{timeout:5000})).stdout.trim();if(boot==='1')break;}catch{}
   await pause(1000);
  }
  if(boot!=='1')fail('EMULATOR_BOOT_TIMEOUT','模拟器没有在240秒内完成启动');
  const read=async args=>(await this.adb.device(instance.serial,args,{timeout:5000,maxBytes:128*1024})).stdout.trim();
  const sdk=Number(await read(['shell','getprop','ro.build.version.sdk'])),abi=await read(['shell','getprop','ro.product.cpu.abi']),runtime_key=await read(['shell','cat','/proc/sys/kernel/random/boot_id']);
  if(!Number.isSafeInteger(sdk)||sdk<21||!runtime_key)fail('PROFILE_NOT_READY','模拟器SDK或启动身份读取失败');
  // Same physical identity algorithm as the ordinary heartbeat probe.
  const serial=await read(['shell','getprop','ro.serialno']),manufacturer=await read(['shell','getprop','ro.product.manufacturer']),model=await read(['shell','getprop','ro.product.model']);
  return{serial:instance.serial,boot_completed:'1',sdk,abi,runtime_key,model,android:await read(['shell','getprop','ro.build.version.release']),identity:createHash('sha256').update((serial||instance.serial)+'\0'+manufacturer+'\0'+model).digest('hex')};
 }
 async destroy(id){
  const instance=this.store.value.platform.instances[id];if(!instance)return{stopped:true};
  if(instance.runtime==='redroid')return this.redroid.destroy(id);
  const current=await processIdentity(instance.pid);
  if(current&&current!==instance.process_identity)fail('UNKNOWN_OUTCOME','PID已被其他进程使用，拒绝终止');
  if(current){
   try{process.kill(-instance.pid,'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}const until=Date.now()+15000;
   while(Date.now()<until&&await processIdentity(instance.pid)===instance.process_identity)await pause(200);
   if(await processIdentity(instance.pid)===instance.process_identity){try{process.kill(-instance.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}await pause(200);}
   if(await processIdentity(instance.pid)===instance.process_identity)fail('CLEANUP_FAILED','虚拟机尚未停止');
  }
  if(path.dirname(instance.dir)!==path.join(this.root,'avds'))fail('CLEANUP_FAILED','虚拟机目录不属于当前节点');
  await rm(instance.dir,{recursive:true,force:true});await rm(path.join(instance.avd_home,instance.name+'.ini'),{force:true});delete this.store.value.platform.instances[id];await this.store.save();return{stopped:true};
 }
 execute(job,profiles){
  if(this.jobs.has(job.job_id))return this.jobs.get(job.job_id);
  const promise=this.run(job,profiles).finally(()=>this.jobs.delete(job.job_id));this.jobs.set(job.job_id,promise);return promise;
 }
 async run(job,profiles){
  const ledger=this.store.value.platform.jobs,old=ledger[job.job_id];if(old?.result)return old.result;
  if(old||job.query_only){
   // Recover by observation only. Starting a second VM would duplicate an unknown effect.
   const instance=this.store.value.platform.instances[job.device_id];
   if(old&&job.kind==='create'&&instance){
    try{const descriptor=await this.boot(instance);const result={ok:true,job_id:job.job_id,device_id:job.device_id,descriptor};ledger[job.job_id]={state:'completed',result};await this.store.save();return result;}catch{}
   }
   return{ok:false,job_id:job.job_id,device_id:job.device_id,reason:'UNKNOWN_OUTCOME'};
  }
  const grant=await this.client.request('/api/android/node-channel/device-jobs/'+job.job_id+'/authorize',{body:{}});
  if(JSON.stringify(grant.payload)!==JSON.stringify(job.payload)||grant.device_id!==job.device_id)fail('DEVICE_UNAUTHORIZED','虚拟设备作业参数与平台授权不同');
  ledger[job.job_id]={state:'running'};await this.store.save();let result;
  try{
   if(job.kind==='create'){
    const profile=profiles[job.payload.profile_key];if(!profile||profile.image_digest!==job.payload.image_digest)fail('PROFILE_CHANGED','本地镜像与平台验证版本不符');
    const descriptor=await this.start(job.device_id,profile);result={ok:true,descriptor};
   }else if(job.kind==='destroy')result={ok:true,...await this.destroy(job.device_id)};
   else fail('INVALID_ARGUMENT','不支持的虚拟设备作业');
  }catch(e){result={ok:false,reason:e.code??'VIRTUAL_RUNTIME_FAILED',detail:String(e.message).slice(0,1000)};}
  result={...result,job_id:job.job_id,device_id:job.device_id};ledger[job.job_id]={state:'completed',result};await this.store.save();return result;
 }
}
