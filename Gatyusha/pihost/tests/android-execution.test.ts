import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {zlibSync,zipSync} from 'fflate';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {AndroidService,androidOptions} from '../src/domains/android/service.ts';
import {seedAndroidTools,registerAndroidTools} from '../src/domains/android/tools.ts';
import {assembleTools} from '../src/domains/tools/assembly.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {routeAndroid} from '../src/api/android.ts';
// @ts-ignore Native node runtime, tested with a fake ADB only.
import {AndroidRuntime} from '../../android-runtime/connector/runtime.mjs';
import {manifestFixture} from './fixtures/android-manifest.ts';

const config=loadConfig();
const dsn=process.env.GATYUSHA_ANDROID_TEST_DSN||config.database.dsn;
test('Android durable execution, native ToolGate, binary artifacts, takeover and cleanup (isolated PostgreSQL)',{skip:!dsn,timeout:60000},async()=>{
 const schema='android_execution_'+process.pid+'_'+Date.now();const admin=new Pool({connectionString:dsn});let pool:Pool|undefined;
 const dir=await mkdtemp(path.join(tmpdir(),'android-integration-'));
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:dsn,options:'-c search_path='+schema,max:10});
  await runMigrations(pool);assert.deepEqual(await runMigrations(pool),[]);
  const service=new AndroidService(pool,androidOptions({enabled:true,dataDir:dir}));await seedAndroidTools(pool);registerAndroidTools(service);
  const createTask=async()=>{const e=(await pool!.query("INSERT INTO explorations(goal) VALUES('android test') RETURNING id")).rows[0];const t=(await pool!.query("INSERT INTO tasks(name,goal,status,exploration_id,network_mode) VALUES('APK test','verify APK','running',$1,'standard') RETURNING id",[e.id])).rows[0];const n=(await pool!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,state) VALUES($1,$2,'intent','run APK','running') RETURNING id",[t.id,e.id])).rows[0];return{taskId:Number(t.id),intentId:Number(n.id)};};
  const task=await createTask(),second=await createTask();
  const code=await service.connector.issue();const pairing=await service.connector.claim(code.code);const connected=await service.channel.connect(pairing.token,{instance_id:randomUUID(),protocol_version:2});const epoch=connected.connection_epoch;
  const report={state:'device',identity:createHash('sha256').update('fixture-serial\0fixture\0fixture phone').digest('hex'),runtime_key:'boot-1',model:'fixture phone',android:'14',sdk:34,abi:'x86_64',abis:['x86_64','arm64-v8a'],transport:'usb',caps:{adb:{state:'supported'}}};
  const beat=()=>service.channel.heartbeat(pairing.token,{protocol_version:2,epoch,devices:{PHONE_B:report},discovery_ok:true});
  await beat();const imported=await service.connector.importDevice(pairing.node_id,{serial:'PHONE_B',name:'test phone'});const device=(imported.device as any).id;
  const selection=await service.selection.view();await service.selection.set({device_id:device,expected_revision:selection.revision});
  const actor='worker:w:'+task.taskId+':'+task.intentId;
  const input={...task,actorKey:actor,idempotencyKey:'acquire-once',hostGeneration:'host-1'};
  const [a,b]=await Promise.all([service.broker.acquire(input),service.broker.acquire(input)]);assert.equal(a.session_id,b.session_id);assert.equal((await pool.query('SELECT count(*)::int n FROM android_sessions')).rows[0].n,1);assert.equal((await pool.query('SELECT count(*)::int n FROM android_outbox')).rows[0].n,1);
  const sid=a.session_id!;
  await assert.rejects(()=>service.selection.set({device_id:null,expected_revision:a.selection_revision}),e=>(e as any).code==='DEVICE_SELECTION_IN_USE');
  let taps=0,installed=false,foreground=false;const apk=Buffer.from(zipSync({'AndroidManifest.xml':manifestFixture(),'classes.dex':Buffer.from('dex\n035\0')}));
  const image=png(640,640);assert.ok(image.length>1024*1024);
  const ui=()=>'<hierarchy rotation="0"><node text="'+(taps?'Verified':'Tap me')+'" resource-id="com.example.audit:id/test" clickable="true" enabled="true" bounds="[0,0][100,100]"/></hierarchy>';
  const adb={device:async(_serial:string,args:string[])=>{
   const joined=args.join(' ');
   if(joined==='shell getprop')return{stdout:'[ro.serialno]: [fixture-serial]\n[ro.product.manufacturer]: [fixture]\n[ro.product.model]: [fixture phone]\n',code:0};
   if(joined.includes('/proc/sys/kernel/random/boot_id'))return{stdout:'boot-1',code:0};
   if(joined.includes('sys.boot_completed'))return{stdout:'1',code:0};
   if(joined.startsWith('shell pm list packages'))return{stdout:installed?'package:com.example.audit\n':'',code:0};
   if(joined.startsWith('shell pm path'))return{stdout:'package:/data/app/fixture/base.apk\n',code:0};
   if(args[0]==='pull'){await writeFile(args[2]!,apk);return{stdout:'pulled',code:0};}
   if(args[0]==='install'){installed=true;return{stdout:'Success\n',code:0};}
   if(args[0]==='uninstall'){installed=false;return{stdout:'Success\n',code:0};}
   if(joined.includes('am start')||args.includes('monkey')){foreground=true;return{stdout:'Status: ok\n',code:0};}
   if(joined.includes('dumpsys activity'))return{stdout:'mResumedActivity: ActivityRecord{ u0 '+(foreground?'com.example.audit/.Main':'com.other.app/.Home')+' }',code:0};
   if(joined.includes('input tap')){taps++;return{stdout:'',code:0};}
   if(joined.includes('uiautomator'))return{stdout:'UI hierchary dumped',code:0};
   if(joined.startsWith('shell cat'))return{stdout:ui(),code:0};
   if(joined.includes('screencap'))return{stdout:image,code:0};
   if(joined.includes('pidof'))return{stdout:'1234',code:0};
   if(args[0]==='logcat')return{stdout:'I/test: verified\n',code:0};
   return{stdout:'',code:0};
  }};
  const store:any={value:{devices:{},sessions:{},operations:{}},save:async()=>{}};
  const client={serverNow:()=>Date.now(),authorize:(id:string)=>service.channel.authorize(pairing.token,id),download:async()=>apk,upload:async(id:string,kind:string,mime:string,bytes:Buffer)=>{const g=await service.channel.authorize(pairing.token,id);return service.artifacts.put({...task,sessionId:sid,deviceId:device,runtimeGeneration:g.payload.runtime_generation,operationId:g.operation_id,kind,mime},bytes);}};
  const runtime=new AndroidRuntime({adb,store,client,workDir:path.join(dir,'node-work')});const heartbeat=await beat();runtime.update(heartbeat.bindings,heartbeat.grants);
  const drain=async()=>{const cmd=await service.channel.pull(pairing.token,epoch);if(!cmd)return false;const result=await runtime.execute(cmd);if(result)await service.channel.ack(pairing.token,cmd.command_id,result.ok?'acked':'failed',result);return true;};
  assert.equal(await drain(),true);assert.equal((await pool.query('SELECT state FROM android_sessions WHERE id=$1',[sid])).rows[0].state,'running');
  const ctx:any={businessKind:'worker',businessId:'test',agentKey:'worker',...task,workerName:'w',runId:'host-1',cwd:path.join(dir,'workspace/tasks',String(task.taskId)),canExecute:async()=>true};
  const tools=await assembleTools(pool,['android_observe','android_action','android_apk','android_report','android_plan'],ctx,{rules:[]});
  let serial=0;
  const invoke=async(name:string,params:any,nativeId?:string)=>{
   const tool=tools.find(t=>t.name===name)!;let done=false,result:any,error:any;
   const execution=tool.execute(nativeId??'call-'+(++serial),params).then(v=>{result=v;},e=>{error=e;}).finally(()=>done=true);
   while(!done){await drain();await new Promise(r=>setTimeout(r,10));}await execution;if(error)throw error;return result;
  };
  // The input fixture stands in for a separately signature-verified APK. This is not a real APK/phone E2E.
  const inputArtifact=await service.artifacts.put({...task,kind:'apk',mime:'application/vnd.android.package-archive',metadata:{validation_state:'validated',signature:{state:'verified',certificates:['fixture']},package:'com.example.audit',version_code:1,min_sdk:23,abis:['arm64-v8a'],launch_activity:'com.example.audit.Main'}},apk);
  const install=await invoke('android_apk',{action:'install',artifact_id:inputArtifact.id});assert.match(JSON.stringify(install),/acked/);assert.equal(installed,true);
  assert.equal(store.value.sessions[sid].launch_activity,'com.example.audit.Main');
  await invoke('android_apk',{action:'launch',package:'com.example.audit'});assert.equal(foreground,true);
  const observation=await invoke('android_observe',{kind:'ui'});const observed=JSON.parse((observation.content[0] as any).text);assert.ok(observed.snapshot_id);assert.ok(observed.operation_id);
  const params={action:'tap_ref',snapshot_id:observed.snapshot_id,ref:'n0'};
  await invoke('android_action',params,'same-tap');await invoke('android_action',params,'same-tap');assert.equal(taps,1);
  const shot=await invoke('android_observe',{kind:'screenshot'});assert.equal(shot.content[0].type,'image');assert.ok((shot.content[0] as any).data.length>1024*1024);
  // Heartbeat probes omit on-demand keys; keep recent observations for this runtime.
  const generation=(await pool.query('SELECT runtime_generation FROM android_devices WHERE id=$1',[device])).rows[0].runtime_generation;
  await pool.query("UPDATE android_devices SET capabilities=capabilities || $2::jsonb WHERE id=$1",[device,JSON.stringify({cdp:{state:'supported',runtime_generation:generation,checked_at:new Date().toISOString()},https_capture:{state:'supported',runtime_generation:generation,checked_at:new Date().toISOString()},expired:{state:'supported',runtime_generation:generation,checked_at:new Date(Date.now()-600000).toISOString()},old_runtime:{state:'supported',runtime_generation:generation-1,checked_at:new Date().toISOString()}})]);
  await beat();const retained=(await pool.query('SELECT capabilities FROM android_devices WHERE id=$1',[device])).rows[0].capabilities;
  assert.equal(retained.cdp.state,'supported');assert.equal(retained.https_capture.state,'supported');assert.equal(retained.screenshot.state,'supported');assert.equal(retained.expired,undefined);assert.equal(retained.old_runtime,undefined);
  await invoke('android_plan',{action:'set',items:[{key:'login',title:'Login path',required:true,evidence_kinds:['input_tap']},{key:'apk_inspect',title:'APK preflight',required:true,evidence_kinds:['apk_inspect']}]});
  await invoke('android_plan',{action:'update',key:'apk_inspect',status:'executed',detail:'Verified local signature and manifest',artifact_id:inputArtifact.id});
  assert.equal((await pool.query("SELECT evidence FROM android_test_items WHERE task_id=$1 AND key='apk_inspect'",[task.taskId])).rows[0].evidence,'artifact:'+inputArtifact.id);
  await pool.query("INSERT INTO findings(task_id,name,severity) VALUES($1,'Android fixture finding','low')",[task.taskId]);
  const reportResult=await invoke('android_report',{});assert.equal(JSON.parse((reportResult.content[0] as any).text).complete,false);const reportRef=JSON.parse((reportResult.content[0] as any).text).report;assert.match((await service.artifacts.bytes(reportRef.id)).toString(),/Android fixture finding/);
  const takeover=await service.broker.control(sid,'human','1',randomUUID());
  await assert.rejects(()=>service.broker.command({...task,actorKey:actor,sessionId:sid,idempotencyKey:'after-takeover',kind:'input_key',payload:{keycode:4}}),e=>(e as any).code==='STALE_CONTROL_REVISION');
  await drain();const state=(await pool.query('SELECT control_confirmed_revision FROM android_sessions WHERE id=$1',[sid])).rows[0];assert.equal(String(state.control_confirmed_revision),takeover.control_revision);
  const queued=await service.broker.acquire({...second,actorKey:'worker:w:'+second.taskId+':'+second.intentId,idempotencyKey:'queued',hostGeneration:'host-queued'});assert.equal(queued.state,'queued');
  await service.broker.cancelTask(task.taskId);assert.equal((await pool.query('SELECT state FROM android_device_leases WHERE device_id=$1',[device])).rows[0].state,'revoking');
  const failedStop=await service.channel.pull(pairing.token,epoch);assert.equal(failedStop?.kind,'session_stop');
  await assert.rejects(()=>service.channel.ack(pairing.token,failedStop!.command_id,'acked',{...runtime.binding(failedStop),control_revision:'999',ok:true,stopped:true,cleanup:{complete:true}}),e=>(e as any).code==='DEVICE_UNAUTHORIZED');
  await service.channel.ack(pairing.token,failedStop!.command_id,'failed',{...runtime.binding(failedStop),ok:false,reason:'TEST_DISCONNECTED'});
  assert.equal((await pool.query('SELECT state FROM android_device_leases WHERE device_id=$1',[device])).rows[0].state,'quarantined');
  assert.equal(await service.broker.pump(device),null);
  await assert.rejects(()=>service.selection.set({device_id:null,expected_revision:a.selection_revision}),e=>(e as any).code==='DEVICE_SELECTION_IN_USE');
  await service.broker.retryCleanup(sid);await drain();assert.equal(installed,false);
  const next=(await pool.query('SELECT state FROM android_sessions WHERE request_id=$1',[queued.request_id])).rows[0];assert.equal(next.state,'starting');assert.equal((await pool.query('SELECT host_generation FROM android_sessions WHERE request_id=$1',[queued.request_id])).rows[0].host_generation,'host-queued');await drain();
  await service.broker.cancelTask(second.taskId);await drain();assert.equal((await pool.query('SELECT state FROM android_device_leases WHERE device_id=$1',[device])).rows[0].state,'free');
  // Binary route: the old base64 JSON limit must not affect a >1MiB PNG.
  const again=await service.broker.acquire({...task,actorKey:actor,idempotencyKey:'again',hostGeneration:'host-original'});await drain();
  const pending=service.broker.command({...task,actorKey:actor,sessionId:again.session_id!,idempotencyKey:'binary-route',kind:'screenshot',payload:{},timeoutMs:2000});
  let command:any;for(let i=0;i<50&&!command;i++){command=await service.channel.pull(pairing.token,epoch);if(!command)await new Promise(r=>setTimeout(r,10));}assert.ok(command);
  const server=createServer((req,res)=>{void routeAndroid(req,res,new URL(req.url!,'http://localhost'),{android:service,pool,tasks:new TaskService(pool!,dir,()=>{throw new Error('must not launch before upload');})} as any,(r,s,v)=>{r.writeHead(s,{'content-type':'application/json'});r.end(JSON.stringify(v));}).catch(e=>{res.statusCode=500;res.end(String(e));});});
  try{await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+(server.address() as any).port;const response=await fetch(base+'/api/android/node-channel/commands/'+command.command_id+'/artifacts',{method:'POST',headers:{authorization:'Bearer '+pairing.token,'content-type':'image/png'},body:image});assert.equal(response.status,201);const artifact=await response.json() as any;assert.equal(artifact.size,image.length);await service.channel.ack(pairing.token,command.command_id,'acked',{...runtime.binding(command),ok:true,artifact_id:artifact.id});assert.equal((await pending).state,'acked');
   const key=randomUUID(),make=()=>fetch(base+'/api/android/apk-tasks',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({goal:'fixture APK workflow',idempotency_key:key,network_mode:'standard'})});
   const made=await Promise.all([make(),make()]);assert.ok(made.every(r=>r.status===201));const outputs=await Promise.all(made.map(r=>r.json())) as any[];assert.equal(outputs[0].id,outputs[1].id);
   const paused=(await pool!.query('SELECT paused,queued,network_mode FROM tasks WHERE id=$1',[outputs[0].id])).rows[0];assert.equal(paused.paused,true);assert.equal(paused.queued,false);assert.equal(paused.network_mode,'standard');
}finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
  const changed=await service.broker.acquire({...task,actorKey:actor,idempotencyKey:'generation-changed',hostGeneration:'host-new'});assert.equal(changed.state,'stopping');await drain();assert.equal((await pool.query('SELECT state FROM android_device_leases WHERE device_id=$1',[device])).rows[0].state,'free');
  const expiring=await service.broker.acquire({...task,actorKey:actor,idempotencyKey:'expiring-start'});const delayed=await service.channel.pull(pairing.token,epoch);assert.equal(delayed?.kind,'session_start');const result=await runtime.execute(delayed);
  await pool.query("UPDATE android_device_leases SET expires_at=now()-interval '1 second' WHERE device_id=$1",[device]);
  await service.channel.ack(pairing.token,delayed!.command_id,'acked',result);assert.equal((await pool.query('SELECT state FROM android_sessions WHERE id=$1',[expiring.session_id])).rows[0].state,'quarantined');
  assert.equal((await pool.query('SELECT state FROM android_device_leases WHERE device_id=$1',[device])).rows[0].state,'quarantined');await service.broker.retryCleanup(expiring.session_id!);await drain();

 }finally{if(pool)await pool.end();if(/^android_execution_[0-9]+_[0-9]+$/.test(schema))await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
function png(w:number,h:number):Buffer{
 const table=new Uint32Array(256);for(let n=0;n<256;n++){let c=n;for(let i=0;i<8;i++)c=c&1?0xedb88320^(c>>>1):c>>>1;table[n]=c;}
 const chunk=(name:string,data:Buffer)=>{const payload=Buffer.concat([Buffer.from(name),data]);let crc=0xffffffff;for(const x of payload)crc=table[(crc^x)&255]!^(crc>>>8);const b=Buffer.alloc(data.length+12);b.writeUInt32BE(data.length);payload.copy(b,4);b.writeUInt32BE((crc^0xffffffff)>>>0,b.length-4);return b;};
 const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=6;const rows:Buffer[]=[];for(let y=0;y<h;y++)rows.push(Buffer.concat([Buffer.from([0]),randomBytes(w*4)]));return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',Buffer.from(zlibSync(Buffer.concat(rows)))),chunk('IEND',Buffer.alloc(0))]);
}
