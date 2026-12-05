import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {mkdtemp,rm,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {AndroidService,androidOptions} from '../src/domains/android/service.ts';
import {registerAndroidTools,seedAndroidTools} from '../src/domains/android/tools.ts';
import {getTool,runTool} from '../src/domains/tools/gate.ts';
import {finishAchievedTask} from '../src/domains/tasks/completion.ts';
import {androidTaskSummary,androidReportSection} from '../src/domains/android/summary.ts';
import {networkScope} from '../src/domains/network/context.ts';
import {targetSpawn,checkTaskFile} from '../src/domains/network/sandbox.ts';
// @ts-ignore Connector native ESM.
import {cleanupManaged,managedAction} from '../../android-runtime/connector/managed-actions.mjs';
const dsn=loadConfig().database.dsn;
test('Android evidence, shared samples, errors and completion integrity (isolated PostgreSQL)',{skip:!dsn,timeout:60000},async t=>{
 const schema='android_integrity_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});
 const dir=await mkdtemp(path.join(tmpdir(),'android-integrity-'));let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const db=pool,service=new AndroidService(db,androidOptions({enabled:true,dataDir:dir}));await seedAndroidTools(db);registerAndroidTools(service);
  const task=async()=>{const eid=(await db.query("INSERT INTO explorations(goal) VALUES('APK fixture') RETURNING id")).rows[0].id;const id=Number((await db.query("INSERT INTO tasks(name,goal,status,exploration_id) VALUES('APK fixture','owned APK','running',$1) RETURNING id",[eid])).rows[0].id);
   const intents=(await db.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,state) VALUES($1,$2,'intent','own test','running'),($1,$2,'intent','second worker','running') RETURNING id",[id,eid])).rows.map(r=>Number(r.id));return{id,eid,intents};};
  const ctx=(id:number,intent:number):any=>({agentKey:'worker',businessKind:'worker',businessId:'task-'+id+'-intent-'+intent,taskId:id,intentId:intent,workerName:'test',nativeToolCallId:randomUUID()});
  const invoke=(key:string,p:any,c:any)=>getTool(key)!.execute(p,c) as Promise<any>;
  await t.test('same APK can be revalidated by another intent and a launch receipt cannot prove JS evaluation',async()=>{
   const a=await task(),[one,two]=a.intents as [number,number];
   const bytes=Buffer.from('content fixture, separate cryptographic signature tests cover actual APK validation');
   const metadata={validation_state:'validated',signature:{state:'verified'},package:'com.example.owned'};
   const art=await service.artifacts.put({taskId:a.id,intentId:one,kind:'apk',mime:'application/vnd.android.package-archive',metadata},bytes);
   assert.equal((await service.artifacts.put({taskId:a.id,intentId:two,kind:'apk',mime:'application/vnd.android.package-archive',metadata},bytes)).id,art.id);
   const c=ctx(a.id,two);assert.equal((await invoke('android_apk',{action:'inspect',artifact_id:art.id},c)).ok,true);
   await invoke('android_plan',{action:'set',items:[{key:'apk',title:'preflight',evidence_kinds:['apk_inspect']},{key:'bridge',title:'JS evaluate',evidence_kinds:['cdp_evaluate']}]},c);
   assert.equal((await invoke('android_plan',{action:'update',key:'apk',status:'executed',detail:'shared signed fixture',artifact_id:art.id},c)).ok,true);
   const device=randomUUID(),sid=randomUUID(),op=randomUUID();await db.query("INSERT INTO android_devices(id,kind,name,stable_identity) VALUES($1,'phone','fixture',$2)",[device,device]);
   await db.query("INSERT INTO android_sessions(id,device_id,task_id,intent_id,selection_revision,actor_key,state) VALUES($1,$2,$3,$4,1,'fixture','running')",[sid,device,a.id,two]);
   const operation=async(id:string,kind:string)=>db.query("INSERT INTO android_operations(id,session_id,device_id,kind,actor_type,actor_id,idempotency_key,params_hash,state,fence_epoch,control_revision) VALUES($1,$2,$3,$4,'worker','fixture',$5,'hash','succeeded',1,1)",[id,sid,device,kind,id]);
   await operation(op,'apk_launch');const bad=await invoke('android_plan',{action:'update',key:'bridge',status:'executed',detail:'fake unrelated receipt',operation_id:op},c);assert.equal(bad.ok,false);assert.match(bad.message,/证据类型不匹配/);
   const actual=randomUUID();await operation(actual,'cdp_evaluate');assert.equal((await invoke('android_plan',{action:'update',key:'bridge',status:'executed',detail:'actual evaluation',operation_id:actual},c)).ok,true);
   const revised=await invoke('android_plan',{action:'set',items:[{key:'bridge',title:'Capture proof instead',evidence_kinds:['capture_read']}]},c);
   const changed=revised.items.find((i:any)=>i.key==='bridge');assert.equal(changed.status,'pending');assert.equal(changed.evidence,null);assert.deepEqual(changed.evidence_refs,[]);
  });
  await t.test('business errors are durable errors, not successful audit entries',async()=>{
   const a=await task();const c=ctx(a.id,a.intents[0]!);const response=await runTool(db,'android_apk',{action:'inspect',artifact_id:randomUUID()},c,{rules:[]});
   assert.equal(response.status,'executed');const record=(await db.query('SELECT is_error,error_text,result FROM tool_calls WHERE id=$1',[(response as any).toolCallId])).rows[0];assert.equal(record.is_error,true);assert.equal(record.result.ok,false);assert.match(record.error_text,/ARTIFACT_NOT_FOUND/);
  });
  await t.test('latest reuses registered task sample and inspect records intent ownership',async()=>{
   const a=await task();const artifact=await service.artifacts.put({taskId:a.id,intentId:a.intents[0]!,kind:'apk',mime:'application/vnd.android.package-archive',metadata:{validation_state:'validated',signature:{state:'verified'}}},Buffer.from('another fixture'));
   const got=await invoke('android_apk',{action:'inspect',latest:true},ctx(a.id,a.intents[1]!));assert.equal(got.ok,true);assert.equal(got.artifact.id,artifact.id);assert.equal((await db.query('SELECT 1 FROM android_apk_validations WHERE task_id=$1 AND intent_id=$2',[a.id,a.intents[1]])).rowCount,1);
   const caps=await invoke('android_capabilities',{},ctx(a.id,a.intents[1]!));assert.equal(caps.task.apks[0].artifact_id,artifact.id);
  });
  await t.test('completion waits for running workers and cleanup; missing receipt becomes an explicit blocked gap',async()=>{
   const a=await task();await db.query("INSERT INTO android_test_items(task_id,intent_id,key,title,required) VALUES($1,$2,'capture','real capture',true)",[a.id,a.intents[0]]);
   const client=await db.connect();try{
    assert.equal(await finishAchievedTask(client,a.id),false);assert.equal((await db.query('SELECT status FROM tasks WHERE id=$1',[a.id])).rows[0].status,'running');
    assert.equal((await db.query('SELECT completion_requested FROM android_task_state WHERE task_id=$1',[a.id])).rows[0].completion_requested,true);
    await db.query("UPDATE exploration_nodes SET state='done' WHERE task_id=$1 AND kind='intent'",[a.id]);assert.equal(await finishAchievedTask(client,a.id),true);
   }finally{client.release();}
   const summary=await androidTaskSummary(db,a.id);assert.equal(summary.coverage_complete,false);assert.equal(summary.items[0].status,'blocked');
   const markdown=(await db.query('SELECT markdown FROM task_reports WHERE task_id=$1',[a.id])).rows[0].markdown;assert.match(markdown,/安卓动态测试与清理/);assert.match(markdown,/未提交符合要求/);assert.doesNotMatch(markdown,/必需项覆盖：计划项已执行/);
  });
  await t.test('failed sessions without complete cleanup prevent completion and report truthful state',async()=>{
   const a=await task();await db.query("UPDATE exploration_nodes SET state='done' WHERE task_id=$1",[a.id]);const device=randomUUID();await db.query("INSERT INTO android_devices(id,kind,name,stable_identity) VALUES($1,'phone','cleanup fixture',$2)",[device,device]);
   await db.query("INSERT INTO android_sessions(id,device_id,task_id,intent_id,selection_revision,state,cleanup_result) VALUES($1,$2,$3,$4,1,'failed','{}')",[randomUUID(),device,a.id,a.intents[0]]);
   const client=await db.connect();try{assert.equal(await finishAchievedTask(client,a.id),false);}finally{client.release();}
   assert.match(await androidReportSection(db,a.id),/尚未完成/);
  });
  await t.test('read-only planner and goals roles receive capability tool',async()=>{const agents=(await db.query("SELECT agents FROM tools WHERE key='android_capabilities'")).rows[0].agents;assert.ok(agents.includes('planner'));assert.ok(agents.includes('goals'));});
 }finally{if(pool)await pool.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
test('managed resources restore only owned state and reject changed certificate contents',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'android-resources-'));let proxy='127.0.0.1:12345',certificate:Buffer|undefined=Buffer.from('own certificate'),reverse=true,forward=true;
 const calls:string[][]=[];const adb={device:async(_serial:string,args:string[])=>{calls.push(args);const k=args.join(' ');let stdout:any='',code=0;
  if(k==='shell settings get global http_proxy')stdout=proxy;
  else if(k.startsWith('shell settings put global http_proxy '))proxy=args.at(-1)!;
  else if(k==='shell settings delete global http_proxy')proxy='null';
  else if(k.startsWith('shell cat /system/')){stdout=certificate??Buffer.alloc(0);code=certificate?0:1;}
  else if(k.startsWith('shell rm -f /system/'))certificate=undefined;
  else if(k.startsWith('shell test -e /system/'))code=certificate?0:1;
  else if(k.startsWith('reverse --remove'))reverse=false;
  else if(k==='reverse --list')stdout=reverse?'host tcp:12345 tcp:12345':'';
  else if(k.startsWith('forward --remove'))forward=false;
  else if(k==='forward --list')stdout=forward?'OWNED tcp:19222 localabstract:owned':'';
  return{stdout,code,stderr:''};}};
 const runtime:any={adb,store:{save:async()=>{}}};const session:any={serial:'OWNED',forwards:[19222],capture:{dir,previous_proxy:':0',proxy_value:proxy,proxy_changed:true,reverse_port:12345,ca_remote:'/system/cert.0',ca_sha256:createHash('sha256').update(certificate).digest('hex')}};
 await cleanupManaged(runtime,session);assert.equal(proxy,':0');assert.equal(certificate,undefined);assert.equal(reverse,false);assert.equal(forward,false);assert.equal(session.capture,null);
 const absent=await mkdtemp(path.join(tmpdir(),'android-proxy-absent-'));proxy='127.0.0.1:12345';session.capture={dir:absent,previous_proxy:'null',proxy_value:proxy,proxy_changed:true};await cleanupManaged(runtime,session);assert.equal(proxy,'null');
 const dir2=await mkdtemp(path.join(tmpdir(),'android-changed-ca-'));session.capture={dir:dir2,ca_remote:'/system/cert.0',ca_sha256:'original'};certificate=Buffer.from('external replacement');await assert.rejects(()=>cleanupManaged(runtime,session),e=>(e as any).code==='CLEANUP_PENDING');assert.ok(certificate);await rm(dir2,{recursive:true,force:true});
});
test('cleanup keeps the journal when proxy restoration or port removal has no effect',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'android-cleanup-refused-'));
 try{
  const session:any={serial:'OWNED',forwards:[19222],capture:{dir,previous_proxy:':0',proxy_value:'127.0.0.1:12345',proxy_changed:true}};
  const runtime:any={store:{save:async()=>{}},adb:{device:async(_serial:string,args:string[])=>({code:0,stdout:args.join(' ')==='shell settings get global http_proxy'?'127.0.0.1:12345':args.join(' ')==='forward --list'?'OWNED tcp:19222 localabstract:owned':'',stderr:''})}};
  await assert.rejects(()=>cleanupManaged(runtime,session),e=>(e as any).code==='CLEANUP_PENDING');assert.ok(session.capture.proxy_changed);
  session.capture=null;await assert.rejects(()=>cleanupManaged(runtime,session),e=>(e as any).code==='CLEANUP_PENDING');assert.deepEqual(session.forwards,[19222]);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('managed intent cannot address a different app or execute arbitrary shell',async()=>{
 let effects=0;const runtime:any={store:{value:{sessions:{owned:{package:'com.example.owned',components:[{name:'com.example.owned.Main',type:'activity'}]}}}},adb:{device:async()=>{effects++;return{stdout:'',stderr:'',code:0};}},client:{upload:async()=>({id:'proof'})}};
 await assert.rejects(()=>managedAction(runtime,{kind:'runtime_intent',payload:{session_id:'owned',component:'com.other.app.Main',uri:'https://example.invalid'}},new AbortController().signal),e=>(e as any).code==='COMPONENT_NOT_OWNED');assert.equal(effects,0);
 const good=await managedAction(runtime,{kind:'runtime_intent',payload:{session_id:'owned',component:'com.example.owned.Main',uri:'https://example.invalid/?q=$(id)'}},new AbortController().signal);assert.equal(good.ordinary_app_verified,false);assert.equal(good.caller_uid,2000);assert.equal(effects,1);
});
test('APK shell isolation wraps absolute binaries and only shares its own task directory',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'android-shell-'));try{
  const child=path.join(dir,'i1');await mkdir(child);
  await networkScope.run({taskId:1,mode:'standard',isolated:true,workdir:dir,unixSocket:'/tmp/owned.sock',route:{proxy:'http://127.0.0.1:18888',caFile:''}},async()=>{
   const wrapped=targetSpawn({command:'/tmp/android-host/platform-tools/adb devices',cwd:child,env:{PATH:'/usr/bin'}});assert.match(wrapped.command,/unshare/);assert.match(wrapped.command,/--net/);assert.match(wrapped.command,/shell-sandbox.py/);checkTaskFile(child,path.join(dir,'shared.apk'));assert.throws(()=>checkTaskFile(child,'/root/.local/share/gatyusha-agent/config.json'));
  });
 }finally{await rm(dir,{recursive:true,force:true});}
});
