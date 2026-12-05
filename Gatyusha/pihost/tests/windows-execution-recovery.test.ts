import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {WindowsService} from '../src/domains/windows/service.ts';
import {windowsMayComplete} from '../src/domains/windows/summary.ts';
import {EfficiencySupervisor} from '../src/domains/tasks/efficiency.ts';

test('Windows uncertain execution recovers through a bounded serial control receipt', {timeout:120000},async t=>{
 const schema='windows_recovery_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:loadConfig().database.dsn}),dir=await mkdtemp('/tmp/windows-recovery-');
 let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema});await runMigrations(db);
  async function fixture(version='1.4.5.0'){
   const w=new WindowsService(db!,dir),identity=randomUUID(),pair=await w.claim((await w.enrollment()).code,'recovery fixture');
   let epoch=(await w.connect(pair.token,{instance_id:randomUUID(),protocol_version:1,identity})).epoch;
   const beat=()=>w.heartbeat(pair.token,{epoch,descriptor:{identity,connector_version:version,boot_id:'boot',desktop:{id:'1:'+identity,interactive:true,locked:false},capabilities:{desktop:{state:'supported'}}}});
   await beat();const device=(await db!.query('SELECT * FROM windows_devices WHERE node_id=$1',[pair.node_id])).rows[0];
   const exploration=(await db!.query("INSERT INTO explorations(goal) VALUES('recovery fixture') RETURNING id")).rows[0].id;
   const taskId=Number((await db!.query("INSERT INTO tasks(name,goal,exploration_id,status,queued) VALUES('fixture','fixture',$1,'created',true) RETURNING id",[exploration])).rows[0].id);
   await w.attachTask(taskId,(await w.putPackage('fixture.exe',Buffer.from('MZfixture'))).id,device.id);await db!.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[taskId]);
   const intentId=Number((await db!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','fixture') RETURNING id",[taskId,exploration])).rows[0].id);
   const scope={taskId,intentId,actorKey:'worker:'+identity,generation:'first'},env=(await w.acquire(scope)).environment_id;
   const next=async()=>{for(let i=0;i<100;i++){const op=await w.pull(pair.token,epoch);if(op)return op;await new Promise(r=>setTimeout(r,5));}throw Error('No operation');};
   const reply=(op:any,extra:any={})=>({ok:true,operation_id:op.operation_id,...Object.fromEntries(['environment_id','device_id','runtime_generation','fence','control_revision'].map(k=>[k,op.payload[k]])),...extra});
   const start=await next();await w.authorize(pair.token,start.operation_id);await w.ack(pair.token,start.operation_id,reply(start));
   const reconnect=async()=>{epoch=(await w.connect(pair.token,{instance_id:randomUUID(),protocol_version:1,identity})).epoch;await beat();};
   const uncertain=async()=>{const call=w.command(scope,'exec',{command:'fixture cancelled diagnostic'},randomUUID());const op=await next();await w.authorize(pair.token,op.operation_id);await w.ack(pair.token,op.operation_id,reply(op,{ok:false,reason:'UNKNOWN_OUTCOME',detail:'The operation was canceled.'}));assert.equal((await call).state,'unknown_outcome');return op;};
   return {w,pair,taskId,intentId,exploration,scope,env,next,reply,reconnect,uncertain,device,beat};
  }
  await t.test('task 84 sequence: cross-epoch follow-up stays insufficient, a new control receipt unblocks completion',async()=>{
   const f=await fixture(),old=await f.uncertain();await f.reconnect();
   const call=f.w.command(f.scope,'exec',{command:'successful follow-up'},'follow-up'),later=await f.next();await f.w.authorize(f.pair.token,later.operation_id);await f.w.ack(f.pair.token,later.operation_id,f.reply(later,{execution_stopped:true}));await call;
   assert.equal((await db!.query('SELECT quiesced_at FROM windows_operations WHERE id=$1',[old.operation_id])).rows[0].quiesced_at,null,'cross-epoch success alone never releases occupancy');
   await assert.rejects(()=>f.w.acquire({...f.scope,actorKey:'next',generation:'next'}),(e:any)=>e.code==='DESKTOP_BUSY');
   await db!.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[f.intentId]);
   await db!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'goal','met','fixture met')",[f.taskId,f.exploration]);
   const supervisor=new EfficiencySupervisor(db!);assert.equal(await supervisor.finishCovered(f.taskId),false);
   const before=(await db!.query('SELECT resources,installation_review_required,installation_candidates FROM windows_environments WHERE id=$1',[f.env])).rows[0];
   const outcomes=await Promise.all([f.w.reconcileExecution(f.taskId),f.w.reconcileExecution(f.taskId)]);assert.deepEqual(outcomes.sort(),['started','waiting']);
   assert.equal((await db!.query("SELECT count(*) FROM windows_operations WHERE environment_id=$1 AND payload->>'reconcile_execution'='true'",[f.env])).rows[0].count,'1');
   const barrier=await f.next();assert.equal(barrier.kind,'environment.control');assert.equal(barrier.actor_type,'admin');assert.equal(barrier.payload.reconcile_execution,true);assert.equal(barrier.payload.end_task,undefined);assert.equal(barrier.payload.release_desktop,undefined);
   await f.w.authorize(f.pair.token,barrier.operation_id);
   await assert.rejects(()=>f.w.ack(f.pair.token,barrier.operation_id,f.reply(barrier,{control_revision:'999'})),(e:any)=>e.code==='RESULT_BINDING_MISMATCH');
   assert.equal(await windowsMayComplete(db!,f.taskId),false,'no completion before authenticated receipt');
   await db!.query('UPDATE windows_operations SET quiesced_at=now() WHERE id=$1',[old.operation_id]);
   assert.equal(await windowsMayComplete(db!,f.taskId),false,'an in-flight recovery control also gates completion if the old receipt is independently settled');
   await db!.query('UPDATE windows_operations SET quiesced_at=NULL WHERE id=$1',[old.operation_id]);
   await f.w.ack(f.pair.token,barrier.operation_id,f.reply(barrier));await f.w.ack(f.pair.token,barrier.operation_id,f.reply(barrier));
   const saved=(await db!.query('SELECT state,error_code,quiesced_at,quiescence_proof_operation_id,result FROM windows_operations WHERE id=$1',[old.operation_id])).rows[0];
   assert.equal(saved.state,'unknown_outcome');assert.equal(saved.error_code,'UNKNOWN_OUTCOME');assert.equal(saved.result.detail,'The operation was canceled.');assert.ok(saved.quiesced_at);assert.equal(saved.quiescence_proof_operation_id,barrier.operation_id);
   assert.deepEqual((await db!.query('SELECT resources,installation_review_required,installation_candidates FROM windows_environments WHERE id=$1',[f.env])).rows[0],before);
   assert.equal((await db!.query("SELECT count(*) FROM windows_events WHERE environment_id=$1 AND kind='execution_reconciled'",[f.env])).rows[0].count,'1');
   const nextIntent=Number((await db!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','next worker') RETURNING id",[f.taskId,f.exploration])).rows[0].id);
   await f.w.acquire({...f.scope,intentId:nextIntent,actorKey:'next',generation:'next'});await db!.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[nextIntent]);assert.equal(await supervisor.finishCovered(f.taskId),true);
   const report=(await db!.query('SELECT phase FROM task_reports WHERE task_id=$1',[f.taskId])).rows[0];assert.equal(report.phase,'final');
  });
  await t.test('maintenance starts recovery for a finished worker without a model call',async()=>{
   const f=await fixture();await f.uncertain();await db!.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[f.intentId]);await f.w.maintain();
   assert.equal((await db!.query("SELECT count(*) FROM windows_operations WHERE environment_id=$1 AND payload->>'reconcile_execution'='true'",[f.env])).rows[0].count,'1');
  });
  await t.test('a running diagnostic cannot be overtaken',async()=>{
   const f=await fixture();await f.uncertain();const call=f.w.command(f.scope,'exec',{command:'still running'},'running');const running=await f.next();await f.w.authorize(f.pair.token,running.operation_id);
   assert.equal(await f.w.reconcileExecution(f.taskId),'waiting');await f.w.ack(f.pair.token,running.operation_id,f.reply(running));await call;
  });
  await t.test('pause maintenance cannot revoke an in-flight or just-confirmed resume',async()=>{
   const f=await fixture();await db!.query('UPDATE tasks SET paused=true WHERE id=$1',[f.taskId]);await f.w.retainTask(db!,f.taskId);await f.w.releasePausedDesktop(f.taskId);
   const suspend=await f.next();await f.w.authorize(f.pair.token,suspend.operation_id);await f.w.ack(f.pair.token,suspend.operation_id,f.reply(suspend));await f.w.releasePausedDesktop(f.taskId);
   const resuming=f.w.resumeTask(f.taskId,true),resume=await f.next();assert.equal(resume.kind,'environment.resume');
   await f.w.releasePausedDesktop(f.taskId);assert.equal((await db!.query('SELECT control_revision FROM windows_environments WHERE id=$1',[f.env])).rows[0].control_revision,resume.payload.control_revision,'pending resume retains its revision');
   await f.w.authorize(f.pair.token,resume.operation_id);await f.w.ack(f.pair.token,resume.operation_id,f.reply(resume));await resuming;
   await f.w.releasePausedDesktop(f.taskId);const environment=(await db!.query('SELECT control_owner,desktop_released,control_revision FROM windows_environments WHERE id=$1',[f.env])).rows[0];assert.equal(environment.control_owner,'worker');assert.equal(environment.desktop_released,false);assert.equal(environment.control_revision,resume.payload.control_revision,'confirmed resume waits for TaskService to commit unpause');
   await f.w.retainTask(db!,f.taskId);await f.w.releasePausedDesktop(f.taskId);const later=await f.next();assert.equal(later.payload.release_desktop,true,'a subsequent intentional pause still releases the desktop');
   await f.w.authorize(f.pair.token,later.operation_id);await f.w.ack(f.pair.token,later.operation_id,f.reply(later));
  });
  for(const state of ['failed','expired'] as const)await t.test(state+' control confirmation produces a visible resumable pause',async()=>{
   const f=await fixture();const old=await f.uncertain();await f.w.reconcileExecution(f.taskId);
   const barrier=await f.next();if(state==='failed'){await f.w.authorize(f.pair.token,barrier.operation_id);await f.w.ack(f.pair.token,barrier.operation_id,f.reply(barrier,{ok:false,reason:'CONTROL_FAILED'}));}else await db!.query("UPDATE windows_operations SET deadline_at=now()-interval '1 second' WHERE id=$1",[barrier.operation_id]);
   let suspended=0;f.w.bind({pause:async()=>false,resume:async()=>{},suspend:()=>suspended++});assert.equal(await f.w.reconcileExecution(f.taskId),'blocked');assert.equal(suspended,1);
   const task=(await db!.query('SELECT paused,stopped_reason FROM tasks WHERE id=$1',[f.taskId])).rows[0];assert.equal(task.paused,true);assert.match(task.stopped_reason,/停止确认失败/);
   assert.equal((await db!.query('SELECT quiesced_at FROM windows_operations WHERE id=$1',[old.operation_id])).rows[0].quiesced_at,null);
   assert.equal(await f.w.reconcileExecution(f.taskId),'idle','no unbounded retry');
  });
  await t.test('paused, changed-desktop and older connectors are never automatically reclaimed',async()=>{
   const f=await fixture();await f.uncertain();await db!.query('UPDATE tasks SET paused=true WHERE id=$1',[f.taskId]);assert.equal(await f.w.reconcileExecution(f.taskId),'idle');await db!.query('UPDATE tasks SET paused=false WHERE id=$1',[f.taskId]);
   await db!.query('UPDATE windows_devices SET runtime_generation=runtime_generation+1 WHERE id=$1',[f.device.id]);assert.equal(await f.w.reconcileExecution(f.taskId),'idle');
   const legacy=await fixture('1.3.0.0');await legacy.uncertain();assert.equal(await legacy.w.reconcileExecution(legacy.taskId),'idle');
  });
 }finally{await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
