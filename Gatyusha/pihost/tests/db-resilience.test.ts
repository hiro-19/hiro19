import {test} from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {Pool} from 'pg';import {loadConfig} from '../src/config.ts';import {runMigrations} from '../src/db/migrate.ts';
import {recoverControl,recoverLoop,transientDatabaseError} from '../src/db/recovery.ts';
import {EventBatchWriter} from '../src/events/batch-writer.ts';import {KnowledgeInbox} from '../src/domains/tasks/knowledge-inbox.ts';
import {registerTool,runTool,bindToolReceiptJournal} from '../src/domains/tools/gate.ts';
import {appendEvent,backfillDeadLetters} from '../src/events/ledger.ts';
test('control recovery backs off, distinguishes cancellation, and aborts promptly',async()=>{
 const ctl=new AbortController(),states:boolean[]=[];let calls=0;
 assert.equal(await recoverControl(async()=>{if(++calls<3)throw Object.assign(new Error('lock'),{code:'55P03'});return 7;},ctl.signal,s=>{states.push(s);},1),7);
 assert.deepEqual(states,[true,false]);
 assert.equal(transientDatabaseError({code:'57014',message:'canceling statement due to user request'}),false);
 assert.equal(transientDatabaseError(new Error('canceling statement due to statement timeout')),true);
 const waiting=recoverControl(async()=>{throw Object.assign(new Error('lock'),{code:'55P03'});},ctl.signal,()=>{},10000);ctl.abort();await assert.rejects(waiting,/cancelled/);
});
test('adjacent deltas coalesce losslessly, with final message and block changes as ordering barriers',async()=>{
 const saved:any[]=[];const pool={query:async(_q:any,args:any[])=>{saved.push(...JSON.parse(args[0]));return {rows:[]};}} as any;
 const writer=new EventBatchWriter(pool,'/unused');
 for(let i=0;i<1000;i++)writer.append({business_kind:'worker',business_id:'t',event_type:'message_update',payload:{assistantMessageEvent:{type:'text_delta',contentIndex:0,delta:'🧪'}}});
 writer.append({business_kind:'worker',business_id:'t',event_type:'message_end',payload:{message:{content:'FINAL'}}});
 writer.append({business_kind:'worker',business_id:'t',event_type:'tool_execution_end',payload:{result:'ACTUAL_EFFECT'}});
 await writer.flush();assert.equal(saved.length,3);assert.equal(saved[0].payload.assistantMessageEvent.delta,'🧪'.repeat(1000));assert.equal(saved[0].payload.coalesced_events,1000);assert.equal(saved[1].event_type,'message_end');assert.equal(saved[2].payload.result,'ACTUAL_EFFECT');
});
test('automatic knowledge notifications coalesce but cannot start/extend a model turn',async()=>{
 const inbox=new KnowledgeInbox();let sends=0,receipts=0;
 inbox.seed('fingerprints',{revision:1,observations:[{url:'/a',product:'nginx',version:'1',observed_at:'old',observation_ids:[1]}]});
 assert.equal(inbox.offer('fingerprints',{revision:99,observations:[{url:'/a',product:'nginx',version:'1',observed_at:'new',observation_ids:[2]}]},'same',async()=>{receipts++;}),false);
 for(let i=0;i<100;i++)inbox.offer('pocs',{revision:i,candidates:[{entry_id:'poc',version:String(i)}]},'latest-'+i,async()=>{receipts++;});
 assert.equal(sends,0);await inbox.flush(async text=>{sends++;assert.equal(text,'latest-99');});assert.equal(sends,1);assert.equal(receipts,1);
 await inbox.flush(async()=>{sends++;});assert.equal(sends,1);
});
test('real DB lock interruption recovers; a successful tool is not re-executed when its audit UPDATE fails',async()=>{
 const base=loadConfig(),admin=new Pool({connectionString:base.database.dsn}),schema='db_recovery_'+process.pid+'_'+Date.now(),dir=await mkdtemp(path.join(tmpdir(),'gatyusha-db-recovery-'));
 await admin.query('CREATE SCHEMA '+schema);const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});
 const query=pool.query.bind(pool);let failAudit=false,effects=0;
 try{
  await runMigrations(pool);
  await query('CREATE TABLE lock_fixture(id integer PRIMARY KEY,v integer);INSERT INTO lock_fixture VALUES(1,0)');
  const owner=await pool.connect();await owner.query('BEGIN');await owner.query('UPDATE lock_fixture SET v=1 WHERE id=1');
  const waiter=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema,lock_timeout:50});
  const lockWork=recoverControl(()=>waiter.query('UPDATE lock_fixture SET v=v+1 WHERE id=1'),new AbortController().signal,()=>{},5);
  await new Promise(r=>setTimeout(r,120));await owner.query('COMMIT');owner.release();await lockWork;await waiter.end();
  assert.equal((await query('SELECT v FROM lock_fixture')).rows[0].v,2);
  registerTool({key:'db_receipt_effect',description:'controlled fixture',params:{},required:[],execute:async()=>({receipt:++effects})});
  pool.query=((sql:any,...args:any[])=>{if(failAudit&&String(sql).startsWith('UPDATE tool_calls SET result')){failAudit=false;return Promise.reject(Object.assign(new Error('audit lock'),{code:'55P03'}));}return (query as any)(sql,...args);}) as any;
  const dlq=path.join(dir,'events.jsonl');const durable:any[]=[];
  bindToolReceiptJournal(pool,async record=>{durable.push(record);const unavailable={query:async()=>{throw Error('offline');},connect:async()=>{throw Error('offline');}} as any;await appendEvent(unavailable,dlq,{business_kind:'worker',business_id:'fixture',event_type:'tool_result_recovery',payload:record});});
  failAudit=true;const result=await runTool(pool,'db_receipt_effect',{}, {agentKey:'worker',businessKind:'worker',businessId:'fixture'},{});
  assert.equal(result.status,'executed');assert.equal(effects,1);assert.deepEqual(result.output,{receipt:1});assert.equal(durable.length,1);
  await backfillDeadLetters(pool,dlq);
  assert.deepEqual((await query('SELECT result FROM tool_calls WHERE id=$1',[result.toolCallId])).rows[0].result,{receipt:1});
  assert.equal(effects,1);

  const raw={text:'before\0after 😀 lone \ud800 literal \\u0000'};
  let binaryEffects=0;
  registerTool({
   key:'db_receipt_binary_fixture',description:'local audit fixture',params:{},required:[],
   execute:async()=>{binaryEffects++;return raw;},
  });
  for(const interrupted of [false,true]){
   failAudit=interrupted;
   const receipt=await runTool(pool,'db_receipt_binary_fixture',{}, {
    agentKey:'worker',businessKind:'worker',businessId:'fixture',
   });
   assert.equal(receipt.status,'executed');
   assert.equal(receipt.output,raw);
   if(interrupted)assert.equal(await backfillDeadLetters(pool,dlq),1);
   const saved=(await query('SELECT result,result_encoding FROM tool_calls WHERE id=$1',[receipt.toolCallId])).rows[0];
   assert.equal(saved.result.text,'before\\u0000after 😀 lone \\ud800 literal \\u0000');
   const original=Buffer.from(saved.result_encoding.original_json_base64,'base64').toString('utf8');
   assert.deepEqual(JSON.parse(original),raw);
  }
  assert.equal(binaryEffects,2,'backfill never reruns the tool');
  for(const prefix of ['windows_','android_']){
   const toolKey=prefix+'receipt_failure_fixture',before=effects;
   registerTool({key:toolKey,description:'controlled failed capability',params:{},required:[],execute:async()=>{effects++;return {ok:false,error:'ACTION_FAILED',detail:'controlled failure'};}});
   failAudit=true;const failed=await runTool(pool,toolKey,{}, {agentKey:'worker',businessKind:'worker',businessId:'fixture'},{});
   assert.equal(failed.status,'executed');assert.equal((failed.output as any).ok,false);assert.equal(failAudit,false,'fixture interrupted receipt update');await backfillDeadLetters(pool,dlq);
   const saved=(await query('SELECT result,is_error,error_text FROM tool_calls WHERE id=$1',[failed.toolCallId])).rows[0];
   assert.equal(saved.is_error,true,'capability failure cannot become a successful audit receipt');assert.equal(saved.result.ok,false);assert.match(saved.error_text,/ACTION_FAILED/);assert.equal(effects,before+1,'failed capability effect is never replayed');
  }
 }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});

test('recovery clears waiting state before resuming the long-running control loop',async()=>{
 const states:boolean[]=[],signal=new AbortController();let passes=0;
 await recoverLoop(async()=>{if(++passes===1)throw Object.assign(new Error('lost'),{code:'08006'});assert.deepEqual(states,[true,false]);},async()=>1,signal.signal,s=>{states.push(s);});
 assert.equal(passes,2);
});
