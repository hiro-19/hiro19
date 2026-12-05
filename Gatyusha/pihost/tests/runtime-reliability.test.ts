import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {prepareDatabaseJson,postgresJson} from '../src/db/json.ts';
import {registerTool,runTool,bindToolReceiptJournal} from '../src/domains/tools/gate.ts';
import {appendEvent,backfillDeadLetters} from '../src/events/ledger.ts';
import {EfficiencySupervisor} from '../src/domains/tasks/efficiency.ts';
import {capabilityCompletionReady} from '../src/domains/tasks/completion-wait.ts';
import {completeAchievedTask} from '../src/domains/tasks/completion.ts';
import {requestDiscoveryFinish,finishDiscoveryIfReady} from '../src/domains/tasks/continuous.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {WindowsService} from '../src/domains/windows/service.ts';

// Every mutation and forced lock below is confined to an isolated test schema.
test('runtime reliability: exact receipts, bounded DB work and recoverable completion waits',{timeout:120000},async t=>{
 const cfg=loadConfig(),schema='reliable_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:cfg.database.dsn}),dir=await mkdtemp('/tmp/gatyusha-reliable-');let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=new Pool({connectionString:cfg.database.dsn,options:'-c search_path='+schema,lock_timeout:100,statement_timeout:10000});await runMigrations(db);
  async function task(){const x=(await db!.query("INSERT INTO explorations(goal) VALUES('fixture') RETURNING id")).rows[0].id;return Number((await db!.query("INSERT INTO tasks(name,goal,exploration_id,status,queued) VALUES('fixture','fixture',$1,'running',false) RETURNING id",[x])).rows[0].id);}
  await t.test('binary-text output is returned unchanged, with lossless raw evidence and safe JSONB',async()=>{
   const raw={content:[{type:'text',text:'before\0after 😀 literal \\u0000 lone \ud800'}],nested:Object.fromEntries([['key\0','a\udc00'],['key\\u0000','literal']]),at:new Date('2026-11-23T00:00:00Z'),bytes:Buffer.from([0,1])};let effects=0;
   registerTool({key:'reliability_unicode',description:'fixture',params:{},required:[],execute:async()=>{effects++;return raw;}});
   const r=await runTool(db!,'reliability_unicode',{}, {businessKind:'worker',businessId:'reliable-raw',agentKey:'worker'});assert.equal(r.status,'executed');assert.equal(r.output,raw);assert.equal(effects,1);
   const row=(await db!.query('SELECT result,result_encoding,is_error FROM tool_calls WHERE id=$1',[r.toolCallId])).rows[0];assert.equal(row.is_error,false);assert.match(row.result.content[0].text,/before\\u0000after 😀/);assert.equal(row.result.nested['key\\u0000'],'a\\udc00');assert.equal(row.result.nested['key\\u0000#2'],'literal');assert.deepEqual(JSON.parse(Buffer.from(row.result_encoding.original_json_base64,'base64').toString()),JSON.parse(JSON.stringify(raw)));
   assert.equal(prepareDatabaseJson({text:'中文 😀 literal \\u0000'}).encoding,null);
   assert.deepEqual(JSON.parse(postgresJson({nul:'\0',lone:'\ud800',literal:'\\u0000',emoji:'😀'})),{nul:'�',lone:'�',literal:'\\u0000',emoji:'😀'});
  });
  await t.test('a real post-effect row lock goes to the journal, then backfills without replay',async()=>{
   const owner=await db!.connect(),dlq=path.join(dir,'receipts.jsonl');let effects=0;
   bindToolReceiptJournal(db!,record=>appendEvent(db!,dlq,{business_kind:'worker',business_id:'reliable-lock',event_type:'tool_result_recovery',payload:record}).then(()=>{}));
   registerTool({key:'reliability_lock',description:'fixture',params:{},required:[],execute:async()=>{effects++;await owner.query('BEGIN');await owner.query("SELECT id FROM tool_calls WHERE business_id='reliable-lock' FOR UPDATE");return {text:'actual\0receipt\ud800'};}});
   let result:any;
   try{result=await runTool(db!,'reliability_lock',{}, {businessKind:'worker',businessId:'reliable-lock',agentKey:'worker'});assert.equal(result.status,'executed');assert.equal(effects,1);assert.ok((await readFile(dlq,'utf8')).includes('original_json_base64'));}finally{await owner.query('ROLLBACK');owner.release();}
   await backfillDeadLetters(db!,dlq);const row=(await db!.query('SELECT result,result_encoding FROM tool_calls WHERE id=$1',[result.toolCallId])).rows[0];assert.equal(row.result.text,'actual\\u0000receipt\\ud800');assert.deepEqual(JSON.parse(Buffer.from(row.result_encoding.original_json_base64,'base64').toString()),{text:'actual\0receipt\ud800'});assert.equal(effects,1);assert.equal(await backfillDeadLetters(db!,dlq),0);
  });
  await t.test('usage totals stay exact across concurrent inserts, edits, archive deletion and rollback',async()=>{
   const id=await task(),other=await task();await db!.query("INSERT INTO llm_usage(task_id,model,input_tokens,output_tokens,cache_read,cache_write) SELECT $1,'fixture',1,2,3,4 FROM generate_series(1,5000)",[String(id)]);
   const supervisor=new EfficiencySupervisor(db!);let s=await supervisor.sample(id);assert.equal(s.calls,5000);assert.equal(s.output,10000);assert.equal(s.total,50000);
   await db!.query('UPDATE llm_usage SET task_id=$2,input_tokens=9 WHERE id=(SELECT min(id) FROM llm_usage WHERE task_id=$1)',[String(id),String(other)]);
   assert.equal((await supervisor.sample(id)).calls,4999);assert.equal((await supervisor.sample(other)).total,18);
   await Promise.all(Array.from({length:30},()=>db!.query("INSERT INTO llm_usage(task_id,model,output_tokens) VALUES($1,'concurrent',7)",[String(other)])));
   const c=await db!.connect();try{await c.query('BEGIN');await c.query('INSERT INTO llm_usage(task_id,output_tokens) VALUES($1,999)',[String(other)]);await c.query('ROLLBACK');}finally{c.release();}
   s=await supervisor.sample(other);assert.equal(s.calls,31);assert.equal(s.output,212);
   await db!.query('DELETE FROM llm_usage WHERE task_id=$1',[String(id)]);s=await supervisor.sample(id);assert.equal(s.calls,0);assert.equal(s.output,0);assert.equal(s.total,0);
  });
  async function uncertainTask(){
   const id=await task(),w=new WindowsService(db!,dir),identity=randomUUID(),pair=await w.claim((await w.enrollment()).code,'completion fixture'),connection=await w.connect(pair.token,{instance_id:randomUUID(),protocol_version:1,identity});
   await w.heartbeat(pair.token,{epoch:connection.epoch,descriptor:{identity,boot_id:'boot',connector_version:'1.4.5.0',desktop:{id:'1:'+identity,interactive:true,locked:false},capabilities:{desktop:{state:'supported'}}}});
   const device=(await db!.query('SELECT id FROM windows_devices WHERE node_id=$1',[pair.node_id])).rows[0];await db!.query("UPDATE tasks SET status='created',queued=true WHERE id=$1",[id]);await w.attachTask(id,(await w.putPackage('fixture.exe',Buffer.from('MZfixture'))).id,device.id);await db!.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[id]);
   const x=(await db!.query('SELECT exploration_id FROM tasks WHERE id=$1',[id])).rows[0].exploration_id;
   const intent=Number((await db!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','fixture') RETURNING id",[id,x])).rows[0].id),scope={taskId:id,intentId:intent,actorKey:'worker:'+identity,generation:'first'},env=await w.acquire(scope);
   const next=async()=>{for(let i=0;i<100;i++){const op=await w.pull(pair.token,connection.epoch);if(op)return op;await new Promise(r=>setTimeout(r,5));}throw Error('no command');};
   const reply=(op:any,extra:any={})=>({ok:true,operation_id:op.operation_id,...Object.fromEntries(['environment_id','device_id','runtime_generation','fence','control_revision'].map(k=>[k,op.payload[k]])),...extra});
   const start=await next();await w.authorize(pair.token,start.operation_id);await w.ack(pair.token,start.operation_id,reply(start));const call=w.command(scope,'exec',{command:'uncertain fixture'},'unknown'),op=await next();await w.authorize(pair.token,op.operation_id);await w.ack(pair.token,op.operation_id,reply(op,{ok:false,reason:'UNKNOWN_OUTCOME'}));await call;
   await db!.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[intent]);await db!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'goal','met','met')",[id,x]);
   return {id,intent,x,op:op.operation_id,env:env.environment_id};
  }
  for(const route of ['supervisor','goal','continuous'])await t.test(route+' completion waits persist and pause with a draft instead of spinning or claiming success',async()=>{
   const f=await uncertainTask();let complete:()=>Promise<boolean>;
   if(route==='supervisor')complete=()=>new EfficiencySupervisor(db!).finishCovered(f.id);
   else if(route==='goal')complete=()=>completeAchievedTask(db!,f.id);
   else{await db!.query("UPDATE tasks SET execution_mode='continuous' WHERE id=$1",[f.id]);const fact=Number((await db!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'fact','confirmed','actual fixture evidence') RETURNING id",[f.id,f.x])).rows[0].id);await requestDiscoveryFinish(db!,f.id,'所有授权入口均已检查，剩余环境条件不足，保存已有真实证据与未完成范围。',[fact],[{area:'fixture',outcome:'blocked',reason:'missing device receipt'}]);complete=()=>finishDiscoveryIfReady(db!,f.id);}
   assert.equal(await complete(),false);const before=(await db!.query('SELECT started_at FROM task_completion_wait WHERE task_id=$1',[f.id])).rows[0].started_at;assert.ok(before);
   assert.equal(await complete(),false);assert.equal((await db!.query('SELECT started_at FROM task_completion_wait WHERE task_id=$1',[f.id])).rows[0].started_at.getTime(),before.getTime());
   await db!.query("UPDATE task_completion_wait SET started_at=now()-interval '301 seconds' WHERE task_id=$1",[f.id]);assert.equal(await complete(),false);
   const state=(await db!.query('SELECT status,paused,stopped_reason FROM tasks WHERE id=$1',[f.id])).rows[0];assert.equal(state.status,'running');assert.equal(state.paused,true);assert.match(state.stopped_reason,/Windows操作结束确认超过5分钟/);assert.equal((await db!.query('SELECT phase FROM task_reports WHERE task_id=$1',[f.id])).rows[0].phase,'draft');
   assert.equal((await db!.query('SELECT quiesced_at FROM windows_operations WHERE id=$1',[f.op])).rows[0].quiesced_at,null,'deadline does not fabricate a stopped proof');
   assert.equal((await db!.query("SELECT count(*) FROM business_events WHERE business_id=$1 AND event_type='task_completion_blocked'",[String(f.id)])).rows[0].count,'1');
  });
  await t.test('independent finding verification blocks completion without consuming the device cleanup timeout',async()=>{
   const id=await task(),finding=Number((await db!.query("INSERT INTO findings(name,task_id) VALUES('merge verification fixture',$1) RETURNING id",[id])).rows[0].id);
   await db!.query("INSERT INTO finding_verifications(finding_id,task_id,evidence_version,state) VALUES($1,$2,1,'pending')",[finding,id]);
   await db!.query("INSERT INTO task_completion_wait(task_id,started_at,blockers) VALUES($1,now()-interval '1 hour','[]')",[id]);
   assert.equal(await capabilityCompletionReady(db!,id),false);
   assert.equal((await db!.query('SELECT 1 FROM task_completion_wait WHERE task_id=$1',[id])).rowCount,0);
   assert.equal((await db!.query('SELECT paused FROM tasks WHERE id=$1',[id])).rows[0].paused,false);
   await db!.query("UPDATE finding_verifications SET state='needs_evidence' WHERE finding_id=$1",[finding]);
   assert.equal(await capabilityCompletionReady(db!,id),true);
  });
  await t.test('real work and pending approval reset the idle wait; explicit resume grants a new wait budget',async()=>{
   const f=await uncertainTask(),s=new EfficiencySupervisor(db!);await s.finishCovered(f.id);await db!.query("UPDATE task_completion_wait SET started_at=now()-interval '1 hour' WHERE task_id=$1",[f.id]);await db!.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[f.intent]);assert.equal(await s.finishCovered(f.id),false);assert.equal((await db!.query('SELECT 1 FROM task_completion_wait WHERE task_id=$1',[f.id])).rowCount,0);
   await db!.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[f.intent]);await s.finishCovered(f.id);await db!.query("UPDATE task_completion_wait SET started_at=now()-interval '1 hour' WHERE task_id=$1",[f.id]);
   const call=Number((await db!.query("INSERT INTO tool_calls(business_kind,business_id,tool_key,params) VALUES('worker',$1,'fixture','{}') RETURNING id",['task-'+f.id+'-approval'])).rows[0].id);await db!.query("INSERT INTO tool_approvals(tool_call_id,status) VALUES($1,'pending')",[call]);assert.equal(await s.finishCovered(f.id),false);assert.equal((await db!.query('SELECT 1 FROM task_completion_wait WHERE task_id=$1',[f.id])).rowCount,0);await db!.query("UPDATE tool_approvals SET status='approved' WHERE tool_call_id=$1",[call]);
   await s.finishCovered(f.id);await db!.query("UPDATE task_completion_wait SET started_at=now()-interval '1 hour' WHERE task_id=$1",[f.id]);await s.finishCovered(f.id);assert.equal((await db!.query('SELECT paused FROM tasks WHERE id=$1',[f.id])).rows[0].paused,true);
   const tasks=new TaskService(db!,path.join(dir,'dlq'),()=>{});assert.equal((await tasks.control(f.id,'resume')).ok,true);assert.equal((await db!.query('SELECT 1 FROM task_completion_wait WHERE task_id=$1',[f.id])).rowCount,0);await s.finishCovered(f.id);assert.equal((await db!.query('SELECT paused FROM tasks WHERE id=$1',[f.id])).rows[0].paused,false);
   await db!.query('UPDATE windows_operations SET quiesced_at=now() WHERE id=$1',[f.op]);assert.equal(await s.finishCovered(f.id),true);assert.equal((await db!.query('SELECT phase FROM task_reports WHERE task_id=$1',[f.id])).rows[0].phase,'final');
  });
 }finally{await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
