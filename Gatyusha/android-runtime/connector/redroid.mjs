import {randomUUID,createHash} from 'node:crypto';
import {mkdir,rm,access,constants,readFile,realpath} from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import {Adb,readRuntimeKey,shellQuote} from './adb.mjs';

const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const vacant=port=>new Promise(resolve=>{const s=net.createServer();s.once('error',()=>resolve(false));s.listen(port,'127.0.0.1',()=>s.close(()=>resolve(true)));});

/** Only local operators supply Docker and image settings. No model-supplied Docker arguments. */
export class RedroidRuntime {
 constructor({adb,store,root}){this.adb=adb;this.store=store;this.root=path.resolve(root);store.value.platform??={instances:{},jobs:{}};}
 docker(profile){return new Adb(profile.docker??'docker');}
 async inspect(profile,name){
  const r=await this.docker(profile).run(['container','inspect',name],{allowFailure:true,maxBytes:256*1024});
  if(r.code!==0){if(/No such (object|container)/i.test(r.stderr))return null;fail('DOCKER_UNAVAILABLE',r.stderr.slice(0,500));}
  return JSON.parse(r.stdout)[0];
 }
 owned(container,instance){
  const labels=container.Config?.Labels??{};
  if(labels['io.gatyusha.android.device']!==instance.device_id||labels['io.gatyusha.android.owner']!==instance.owner||container.Image!==instance.image_id)fail('IDENTITY_MISMATCH','容器身份、所属节点或镜像已改变，拒绝操作');
 }
 async validate({key,name,image,docker='docker',fridaServer}){
  if(process.platform!=='linux')fail('PLATFORM_UNSUPPORTED','ReDroid节点需要Linux');
  if(!/^[a-zA-Z0-9_-]{1,80}$/.test(key??'')||!image||image.startsWith('-'))fail('INVALID_ARGUMENT','需要有效镜像key和本地Docker镜像');
  await access('/sys/module/binder_linux',constants.R_OK).catch(()=>fail('BINDER_UNAVAILABLE','请先安装并加载与宿主内核匹配的Binder模块'));
  const cli=new Adb(docker),info=JSON.parse((await cli.run(['image','inspect',image],{maxBytes:256*1024})).stdout)[0];
  if(!/^sha256:[a-f0-9]{64}$/.test(info?.Id??''))fail('PROFILE_NOT_READY','无法读取本地镜像内容摘要');
  const p={runtime:'redroid',key,name:name??key,docker,image_id:info.Id,image_digest:info.Id.slice(7),image_ref:info.RepoDigests?.[0]??info.Id,emulator_version:'ReDroid / '+(info.RepoDigests?.[0]??info.Id)};
  if(fridaServer){const file=await realpath(fridaServer);p.frida_server={path:file,sha256:createHash('sha256').update(await readFile(file)).digest('hex')};}
  const id=randomUUID();
  try{const instance=await this.start(id,p);p.api_level=instance.sdk;p.abi=instance.abi;p.validation={boot_completed:'1',sdk:instance.sdk,abi:instance.abi,abis:instance.abis,checked_at:new Date().toISOString()};return p;}
  finally{if(this.store.value.platform.instances[id])await this.destroy(id);}
 }
 async start(id,profile){
  let instance=this.store.value.platform.instances[id];
  if(instance){if(instance.runtime!=='redroid')fail('IDENTITY_MISMATCH','运行实例类型不同');return this.boot(instance);}
  const info=JSON.parse((await this.docker(profile).run(['image','inspect',profile.image_id],{maxBytes:256*1024})).stdout)[0];
  if(info.Id!==profile.image_id||info.Id.slice(7)!==profile.image_digest)fail('PROFILE_CHANGED','镜像内容已改变，请重新验证');
  let port;for(let n=15555;n<15655;n++)if(await vacant(n)){port=n;break;}
  if(!port)fail('NODE_CAPACITY','没有空闲容器ADB端口');
  const dir=path.join(this.root,'containers',id);await mkdir(path.join(dir,'data'),{recursive:true,mode:0o700});
  instance={runtime:'redroid',device_id:id,name:'gatyusha-android-'+id,owner:createHash('sha256').update(this.root).digest('hex'),serial:'127.0.0.1:'+port,dir,docker:profile.docker,image_id:profile.image_id,profile_key:profile.key,frida_server:profile.frida_server};
  // Save ownership before Docker starts: an interrupted create is recovered by inspection.
  this.store.value.platform.instances[id]=instance;await this.store.save();
  await this.docker(instance).run(['run','-d','--name',instance.name,'--label','io.gatyusha.android.device='+id,'--label','io.gatyusha.android.owner='+instance.owner,'--privileged','--memory','3g','--cpus','3','--restart','unless-stopped','-p',instance.serial+':5555','--mount','type=bind,src='+path.join(dir,'data')+',dst=/data',profile.image_id,'androidboot.redroid_width=720','androidboot.redroid_height=1280','androidboot.redroid_dpi=320','androidboot.redroid_gpu_mode=guest','androidboot.use_memfd=true','androidboot.redroid_fps=15'],{timeout:60000,maxBytes:128*1024});
  return this.boot(instance);
 }
 async boot(instance){
  const until=Date.now()+240000;let container;
  while(Date.now()<until){
   container=await this.inspect(instance,instance.name);if(!container)fail('EMULATOR_EXITED','本节点容器不存在');this.owned(container,instance);
   if(!container.State?.Running)fail('EMULATOR_EXITED','安卓容器已停止，请检查Docker日志');
   try{await this.adb.run(['connect',instance.serial],{timeout:5000,maxBytes:65536});const r=await this.adb.device(instance.serial,['shell','getprop','sys.boot_completed'],{timeout:5000});if(r.stdout.trim()==='1')break;}catch{}
   await pause(1000);
  }
  const read=async args=>(await this.adb.device(instance.serial,args,{timeout:10000,maxBytes:128*1024})).stdout.trim();
  if(await read(['shell','getprop','sys.boot_completed'])!=='1')fail('EMULATOR_BOOT_TIMEOUT','容器未在240秒内完成启动');
  if(instance.frida_server)await this.prepareFrida(instance);
  const sdk=Number(await read(['shell','getprop','ro.build.version.sdk'])),abi=await read(['shell','getprop','ro.product.cpu.abi']);
  const serial=await read(['shell','getprop','ro.serialno']),manufacturer=await read(['shell','getprop','ro.product.manufacturer']),model=await read(['shell','getprop','ro.product.model']);
  return{serial:instance.serial,boot_completed:'1',sdk,abi,abis:(await read(['shell','getprop','ro.product.cpu.abilist'])).split(',').filter(Boolean),runtime_key:await readRuntimeKey(this.adb,instance.serial,true),model,android:await read(['shell','getprop','ro.build.version.release']),runtime:'redroid',container_id:container.Id,identity:createHash('sha256').update((serial||instance.serial)+'\0'+manufacturer+'\0'+model).digest('hex')};
 }
 async prepareFrida(instance){
  const source=instance.frida_server;
  if(createHash('sha256').update(await readFile(source.path)).digest('hex')!==source.sha256)fail('PROFILE_CHANGED','Frida服务端文件已改变，请重新验证');
  const name='gatyusha-frida-'+source.sha256.slice(0,16),remote='/data/local/tmp/'+name;
  const run=(args,options={})=>this.adb.device(instance.serial,args,options);
  let root=(await run(['shell','id','-u'])).stdout.trim();
  if(root!=='0'){
   // This adapter only owns dedicated ReDroid containers; never root a phone.
   await run(['root']);
   for(let i=0;i<10;i++){await pause(300);try{await this.adb.run(['connect',instance.serial],{timeout:5000});root=(await run(['shell','id','-u'])).stdout.trim();if(root==='0')break;}catch{}}
  }
  if(root!=='0')fail('FRIDA_ROOT_REQUIRED','容器没有提供可用的内置root环境');
  const exists=await run(['shell','pidof',name],{allowFailure:true});
  if(!exists.stdout.trim()){
   await run(['push',source.path,remote],{timeout:60000});await run(['shell','chmod','700',remote]);
   await run(['shell','nohup '+shellQuote(remote)+' -l 127.0.0.1:27042 >'+shellQuote(remote+'.log')+' 2>&1 </dev/null &']);
   await pause(300);
  }
  if(!(await run(['shell','pidof',name],{allowFailure:true})).stdout.trim())fail('FRIDA_UNAVAILABLE','容器Frida服务端未运行');
 }
 async destroy(id){
  const instance=this.store.value.platform.instances[id];if(!instance)return{stopped:true};
  if(instance.runtime!=='redroid'||path.dirname(instance.dir)!==path.join(this.root,'containers'))fail('IDENTITY_MISMATCH','容器目录不属于当前节点');
  let container=await this.inspect(instance,instance.name);
  if(container){this.owned(container,instance);await this.docker(instance).run(['rm','-f',container.Id],{timeout:60000,maxBytes:128*1024});container=await this.inspect(instance,instance.name);if(container)fail('CLEANUP_FAILED','容器尚未移除');}
  await this.adb.run(['disconnect',instance.serial],{timeout:5000,allowFailure:true}).catch(()=>{});
  await rm(instance.dir,{recursive:true,force:true});delete this.store.value.platform.instances[id];await this.store.save();return{stopped:true};
 }
}
