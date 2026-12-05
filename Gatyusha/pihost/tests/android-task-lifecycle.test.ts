import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {mkdtemp,rm,writeFile,access} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {AndroidService,androidOptions} from '../src/domains/android/service.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {AndroidLiveRelay} from '../src/domains/android/live.ts';
// @ts-ignore Production connector with deterministic ADB in an isolated schema.
import {AndroidRuntime} from '../../android-runtime/connector/runtime.mjs';

const delay=()=>new Promise(r=>setTimeout(r,5));
test('task pause retains app/data; resume verifies and adopts it; offline/reboot, terminal cleanup and deletion reconcile ownership',{timeout:60000},async t=>{
 const dsn=loadConfig().database.dsn,schema='android_lifecycle_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn}),dir=await mkdtemp('/tmp/android-lifecycle-');let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=new Pool({connectionString:dsn,options:'-c search_path='+schema});const pool=db;await runMigrations(pool);
  let service=new AndroidService(pool,androidOptions({enabled:true,dataDir:dir}));
  const pairing=await service.connector.claim((await service.connector.issue()).code);let epoch=(await service.channel.connect(pairing.token,{instance_id:randomUUID(),protocol_version:2})).connection_epoch;
  let boot='owned-boot',installed=false,installs=0,uninstalls=0,launches=0,marker='',failCleanup=false;
  const apk=Buffer.from('owned signed APK fixture'),hash=createHash('sha256').update(apk).digest('hex');
  const report=()=>({state:'device',identity:createHash('sha256').update('fixture\0fixture\0phone').digest('hex'),runtime_key:boot,android:'12',sdk:31,abi:'x86_64',model:'phone',caps:{adb:{state:'supported'}}});
  const adb={device:async(_serial:string,args:string[])=>{const cmd=args.join(' ');let stdout='',code=0;
   if(cmd==='shell getprop')stdout='[ro.serialno]: [fixture]\n[ro.product.manufacturer]: [fixture]\n[ro.product.model]: [phone]\n';
   else if(cmd.includes('/proc/sys/kernel/random/boot_id'))stdout=boot;
   else if(cmd.includes('sys.boot_completed'))stdout='1';
   else if(cmd.startsWith('shell pm list packages'))stdout=installed?'package:com.example.owned\n':'';
   else if(cmd.startsWith('shell pm path'))stdout='package:/data/app/owned/base.apk\n';
   else if(args[0]==='pull')await writeFile(args[2]!,apk);
   else if(args[0]==='install'){installed=true;installs++;stdout='Success\n';}
   else if(args[0]==='uninstall'){if(failCleanup)throw Object.assign(Error('owned cleanup failure'),{code:'ADB_DISCONNECTED'});installed=false;uninstalls++;stdout='Success\n';}
   else if(cmd.includes('am start')||args.includes('monkey')){launches++;stdout='Status: ok\n';}
   else if(cmd.includes('dumpsys activity'))stdout='mResumedActivity: ActivityRecord{ u0 com.example.owned/.Main }';
   else if(cmd.startsWith('shell input text'))marker=cmd.slice(cmd.indexOf('input text ')+11).replace(/^'|'$/g,'');
   return{stdout,stderr:'',code};}};
  const store:any={value:{devices:{},sessions:{},operations:{}},save:async()=>{}};
  const client={authorize:(id:string)=>service.channel.authorize(pairing.token,id),download:async()=>apk};
  let runtime=new AndroidRuntime({adb,store,client,workDir:dir});
  const beat=async()=>{const b=await service.channel.heartbeat(pairing.token,{protocol_version:2,epoch,devices:{OWNED:report()}});runtime.update(b.bindings,b.grants);return b;};
  await beat();const device=(await service.connector.importDevice(pairing.node_id,{serial:'OWNED'})).device as any;await service.selection.set({device_id:device.id,expected_revision:(await service.selection.view()).revision});await beat();
  const drain=async()=>{const cmd=await service.channel.pull(pairing.token,epoch);if(!cmd)return false;const result=await runtime.execute(cmd);if(result)await service.channel.ack(pairing.token,cmd.command_id,result.ok?'acked':'failed',result);return true;};
  const drive=async<T>(promise:Promise<T>):Promise<T>=>{let done=false,value:T|undefined,error:any;const p=promise.then(v=>value=v,e=>error=e).finally(()=>done=true);for(let i=0;!done&&i<2000;i++){await beat();await drain();await delay();}assert.equal(done,true,'bounded node driver');await p;if(error)throw error;return value!;};
  let resumeCallbacks=0;
  const tasks=()=>new TaskService(pool,dir+'/events',()=>{},async(id,action)=>{if(action==='pause')await service.broker.cancelTask(id,undefined,'task_paused');if(action==='resume')resumeCallbacks++;if(action==='stop')await service.broker.cancelTask(id,undefined,'task_stopped');},service.broker);
  const make=async()=>{const e=(await pool.query("INSERT INTO explorations(goal) VALUES('owned lifecycle') RETURNING id")).rows[0].id;const taskId=Number((await pool.query("INSERT INTO tasks(name,goal,status,exploration_id) VALUES('owned lifecycle','local fixture','running',$1) RETURNING id",[e])).rows[0].id);const intentId=Number((await pool.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title,attempts) VALUES($1,$2,'intent','running','owned',1) RETURNING id",[taskId,e])).rows[0].id);return{taskId,intentId};};
  const setup=async()=>{const scope=await make(),actor='worker:old:'+scope.taskId+':'+scope.intentId,acquired=await service.broker.acquire({...scope,actorKey:actor,hostGeneration:'old',idempotencyKey:randomUUID()});await beat();await drain();const sid=acquired.session_id!;await beat();
   const a=await service.artifacts.put({...scope,kind:'apk',mime:'application/vnd.android.package-archive',metadata:{package:'com.example.owned',launch_activity:'com.example.owned.Main',validation_state:'validated',signature:{state:'verified'}}},apk);
   const token={token:'owned-fixture-token'};
   const cmd=(kind:string,payload:any)=>service.broker.command({...scope,sessionId:sid,actorKey:actor,hostGeneration:'old',kind,payload,idempotencyKey:randomUUID()});
   await drive(cmd('apk_install',{package:'com.example.owned',launch_activity:'com.example.owned.Main',sha256:hash,size:apk.length,artifact_token:token.token}));await drive(cmd('apk_launch',{package:'com.example.owned',activity:'com.example.owned.Main'}));return{...scope,actor,sid,cmd};};
  const f=await setup();
  await t.test('pause drains accepted receipts without destructive cleanup, denies new effects, and retains read-only video',async()=>{
   const pending=f.cmd('input_text',{text:'owned-login-state'});let cmd:any;for(let i=0;!cmd&&i<200;i++){cmd=await service.channel.pull(pairing.token,epoch);if(!cmd)await delay();}assert.ok(cmd);const receipt=await runtime.execute(cmd);assert.equal(receipt.ok,true);
   assert.equal((await tasks().control(f.taskId,'pause')).ok,true);await pool.query("UPDATE exploration_nodes SET state='open',claimed_by=NULL WHERE id=$1",[f.intentId]);
   await service.channel.ack(pairing.token,cmd.command_id,'acked',receipt);assert.equal((await pending).state,'acked');
   await pool.query("UPDATE android_device_leases SET expires_at=now()-interval '1 second' WHERE session_id=$1",[f.sid]);await beat();await service.broker.maintain();
   runtime.grants.clear();await runtime.watchdog();assert.equal(installed,true);assert.equal(uninstalls,0);assert.equal(store.value.sessions[f.sid].cleaned,false);assert.equal(marker,'owned-login-state');
   await beat();await assert.rejects(()=>f.cmd('input_key',{keycode:4}),e=>(e as any).code==='TASK_NOT_ACTIVE');
   const relay=new AndroidLiveRelay(service,{} as any);try{assert.equal((await relay.authorize(f.sid)).can_control,false);}finally{relay.close();}
  });
  await t.test('offline resume leaves task paused; successful resume launches the same app and fences/adopts the old owner',async()=>{
   await pool.query("UPDATE android_devices SET connection_state='offline' WHERE id=$1",[device.id]);const blocked=await tasks().control(f.taskId,'resume');assert.equal(blocked.ok,false);assert.equal(resumeCallbacks,0);assert.equal((await pool.query('SELECT paused FROM tasks WHERE id=$1',[f.taskId])).rows[0].paused,true);
   await beat();await drive(service.broker.resumeTask(f.taskId));const before=launches;assert.equal((await drive(tasks().control(f.taskId,'resume'))).ok,true);assert.equal(launches,before+1);assert.equal(installs,1);assert.equal(uninstalls,0);assert.equal(marker,'owned-login-state');
   await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[f.intentId]);const reused=await service.broker.acquire({...f,actorKey:'new-owner',hostGeneration:'new',idempotencyKey:randomUUID()});assert.equal(reused.session_id,f.sid);assert.equal(reused.state,'running');
   const s=(await pool.query('SELECT pause_retained,login_preserved,actor_key FROM android_sessions WHERE id=$1',[f.sid])).rows[0];assert.deepEqual(s,{pause_retained:false,login_preserved:true,actor_key:'new-owner'});await assert.rejects(()=>f.cmd('input_key',{keycode:4}),e=>(e as any).code==='DEVICE_UNAUTHORIZED');
  });
  await t.test('paused process/node restart and physical reboot preserve data until verified restoration',async()=>{
   await tasks().control(f.taskId,'pause');await pool.query("UPDATE exploration_nodes SET state='open' WHERE id=$1",[f.intentId]);
   service=new AndroidService(pool,androidOptions({enabled:true,dataDir:dir}));await service.broker.retainOnHostRecovery();runtime=new AndroidRuntime({adb,store,client,workDir:dir});epoch=(await service.channel.connect(pairing.token,{instance_id:randomUUID(),protocol_version:2})).connection_epoch;
   boot='owned-reboot';await beat();runtime.grants.clear();await runtime.watchdog();await service.broker.maintain();assert.equal(installed,true);assert.equal(uninstalls,0);
   assert.equal((await drive(tasks().control(f.taskId,'resume'))).ok,true);assert.equal(marker,'owned-login-state');assert.equal(installs,1);
   const binding=(await pool.query('SELECT s.runtime_generation=d.runtime_generation same FROM android_sessions s JOIN android_devices d ON d.id=s.device_id WHERE s.id=$1',[f.sid])).rows[0];assert.equal(binding.same,true);
  });
  await t.test('connection lease loss suspends the task and preserves its app until explicit verified resume',async()=>{
   await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[f.intentId]);await service.broker.acquire({...f,actorKey:'after-reboot',hostGeneration:'after-reboot',idempotencyKey:randomUUID()});
   await pool.query("UPDATE android_device_leases SET expires_at=now()-interval '1 second' WHERE session_id=$1",[f.sid]);runtime.grants.clear();await runtime.watchdog();await service.broker.maintain();
   assert.equal((await pool.query('SELECT paused FROM tasks WHERE id=$1',[f.taskId])).rows[0].paused,true);assert.equal(installed,true);assert.equal(uninstalls,0);
   await beat();assert.equal((await drive(tasks().control(f.taskId,'resume'))).ok,true);assert.equal(marker,'owned-login-state');
  });
  await t.test('deletion during paused retention keeps cleanup proof on failure and frees device only after retry confirmation',async()=>{
   await tasks().control(f.taskId,'pause');failCleanup=true;await assert.rejects(()=>service.prepareTaskDeletion(f.taskId),e=>(e as any).code==='CLEANUP_PENDING');await beat();await drain();
   const state=(await pool.query('SELECT state FROM android_sessions WHERE id=$1',[f.sid])).rows[0].state;assert.equal(state,'quarantined');assert.equal(installed,true);assert.equal((await pool.query('SELECT count(*)::int n FROM android_artifacts WHERE task_id=$1',[f.taskId])).rows[0].n,1);
   failCleanup=false;await service.broker.retryCleanup(f.sid);await beat();await drain();assert.equal(installed,false);assert.equal((await pool.query('SELECT state FROM android_device_leases WHERE device_id=$1',[device.id])).rows[0].state,'free');
   await service.prepareTaskDeletion(f.taskId);assert.equal((await pool.query('SELECT count(*)::int n FROM android_sessions WHERE task_id=$1',[f.taskId])).rows[0].n,0);assert.equal((await pool.query('SELECT count(*)::int n FROM android_artifacts WHERE task_id=$1',[f.taskId])).rows[0].n,0);
  });
  await t.test('legacy already-cleaned pause recreates the saved APK and session before continuing',async()=>{
   const f=await setup();await service.broker.release(f.sid,f.taskId,f.actor);await beat();await drain();assert.equal(installed,false);
   await tasks().control(f.taskId,'pause');await pool.query("UPDATE exploration_nodes SET state='open' WHERE id=$1",[f.intentId]);
   const before=installs;assert.equal((await drive(tasks().control(f.taskId,'resume'))).ok,true);assert.equal(installs,before+1);assert.equal(installed,true);
   const fresh=(await pool.query("SELECT * FROM android_sessions WHERE task_id=$1 AND state='running'",[f.taskId])).rows[0];assert.ok(fresh);assert.notEqual(fresh.id,f.sid);assert.equal(fresh.pause_retained,true);
   assert.equal((await pool.query("SELECT payload->>'data_preserved' value FROM android_events WHERE task_id=$1 AND kind='session_recreated'",[f.taskId])).rows[0].value,'false');
   await tasks().control(f.taskId,'stop');await beat();await drain();assert.equal(installed,false);
  });
  for(const terminal of ['done','failed','timeout','deleted','stopped'])await t.test(terminal+' overrides retained ownership and cleans test installation',async()=>{
   const f=await setup();await tasks().control(f.taskId,'pause');if(terminal==='stopped')await tasks().control(f.taskId,'stop');else if(terminal==='deleted')await pool.query('UPDATE tasks SET deleted_at=now() WHERE id=$1',[f.taskId]);else await pool.query('UPDATE tasks SET status=$2 WHERE id=$1',[f.taskId,terminal]);
   await service.broker.maintain();await beat();await drain();assert.equal(installed,false);assert.equal((await pool.query('SELECT state FROM android_sessions WHERE id=$1',[f.sid])).rows[0].state,'ended');
  });
 }finally{await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
