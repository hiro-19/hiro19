import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {TaskEngine} from '../src/domains/tasks/engine.ts';
import {AgentsService} from '../src/domains/agents/service.ts';
import {AssetsService} from '../src/domains/assets/service.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {InterceptService} from '../src/domains/intercept/service.ts';
import {SkillsService} from '../src/domains/skills/service.ts';
import {McpService} from '../src/domains/mcp/service.ts';
import {completeAchievedTask} from '../src/domains/tasks/completion.ts';
import {resetPiRuntime} from '../src/pi/session-host.ts';
import {startMockAnthropic} from './fixtures/mock-anthropic.ts';

async function until(check:()=>Promise<boolean>,message:string){
 const end=Date.now()+35000;
 while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,30));}
 assert.fail(message);
}

test('native planner can dispose an unclaimable queue after goal completion and must review all unfinished work before done',{timeout:60000},async()=>{
 const base=loadConfig(),dsn=process.env.GATYUSHA_POC_TEST_DSN??base.database.dsn;
 assert.match(new URL(dsn).pathname,/test/i,'native completion regression requires a dedicated test database');
 const schema='completion_queue_native_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});
 const dir=await mkdtemp(path.join(tmpdir(),'gatyusha-completion-queue-'));let pool:Pool|undefined,engine:TaskEngine|undefined,mock:Awaited<ReturnType<typeof startMockAnthropic>>|undefined;
 let queued=0,proof=0,workerRequests=0;
 const rounds:{required:boolean;token?:string;unfinished:number[];goalsMet:boolean;open:number[]}[]=[];
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});await runMigrations(pool);
  await mkdir(path.join(dir,'agent'));await mkdir(path.join(dir,'skills'));await writeFile(path.join(dir,'agent/models.json'),'{"providers":{}}');
  // No specialist can add unrelated fixture work, and this test never opens a target endpoint.
  await pool.query("UPDATE strategic_settings SET config=jsonb_set(config,'{enabled}','false')");
  await pool.query("UPDATE agents SET max_turns=12,run_seconds=30 WHERE key='planner'");
  mock=await startMockAnthropic(0,{marker:'QUEUE_REVIEW_FIXTURE_COMPLETE',delayMs:10,tool:body=>{
   const names=((body.tools??[]) as {name:string}[]).map(t=>t.name);
   if(names.includes('finish_intent')){workerRequests++;return undefined;}
   if(!names.includes('stop_queued_intent'))return undefined;
   const blocks=((body.messages??[]) as {content?:any[]}[]).flatMap(m=>m.content??[]),used=blocks.filter(b=>b.type==='tool_use');
   if(used.length)return undefined;
   const text=String(blocks.find(b=>b.type==='text'&&String(b.text).includes('【本轮结案复审与未完成工作，不受摘要裁剪】'))?.text??'');
   const review=JSON.parse(text.split('【本轮结案复审与未完成工作，不受摘要裁剪】\n')[1]!.split('\n')[0]!);
   const overview=JSON.parse(text.split('任务探索图概览：\n')[1]!.split('\n操作约束：')[0]!);
   rounds.push({required:review.required,token:review.token,unfinished:review.unfinished_intents.map((n:any)=>Number(n.id)),goalsMet:overview.goals.every((g:any)=>g.state==='met'),open:overview.open_intents.map((n:any)=>Number(n.id))});
   if(!review.required)return {name:'stop_queued_intent',input:{intent_id:queued,reason:'The synthetic prerequisite is unavailable; preserve this queued work for explicit final review'}};
   return {name:'confirm_completion_review',input:{token:review.token,reason:'The accepted local fixture goal is proven; both remaining synthetic jobs are unnecessary and have been individually reviewed',evidence_ids:[proof],goal_reviews:review.goals.map((g:any)=>({goal_id:Number(g.id),request_quote:review.request_sources[0].text,acceptance:'The linked local observation satisfies the complete fixture acceptance request',evidence_ids:[proof],unresolved_items:[]})),dispositions:review.unfinished_intents.map((n:any)=>({intent_id:Number(n.id),action:'abandon',reason:'The synthetic prerequisite is unavailable and the proven fixture goal needs no further work'}))}};
  }});
  const profile=Number((await pool.query("INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default) VALUES('completion queue native','anthropic','mock-1',$1,'fixture',true) RETURNING id",['http://127.0.0.1:'+(mock.server.address() as {port:number}).port])).rows[0].id);
  const config={...base,dataDir:dir,pi:{...base.pi,agentDir:path.join(dir,'agent'),modelsPath:path.join(dir,'agent/models.json')}},dlq=path.join(dir,'dlq');
  engine=new TaskEngine(pool,config,{agents:new AgentsService(pool,dlq),assets:new AssetsService(pool,dlq),findings:new FindingsService(pool,dlq),intercept:new InterceptService(pool,dlq),skills:new SkillsService(pool,dlq,path.join(dir,'skills')),mcp:new McpService(pool,dlq),settingsConsumers:{get:()=>({workers:1,taskConcurrencyEnabled:false,taskConcurrencyLimit:1,trafficCapture:false}),getRebuildCount:()=>0}});
  await engine.adaptive.seed();
  const taskId=Number((await pool.query("INSERT INTO tasks(name,description,goal,status,llm_profile_id,active_llm_profile_id,worker_limit,timeout_seconds) VALUES('completion queue fixture','isolated state transitions only','local fixture acceptance','running',$1,$1,1,90) RETURNING id",[profile])).rows[0].id);
  await engine.graph.ensure(taskId);const goal=await engine.graph.addGoal(taskId,{text:'local fixture acceptance'});
  const prerequisite=await engine.graph.addIntent(taskId,{summary:'unavailable synthetic prerequisite'});
  await pool.query("UPDATE exploration_nodes SET state='blocked',attempts=1,blocked_reason='fixture_unavailable' WHERE id=$1",[prerequisite]);
  queued=await engine.graph.addIntent(taskId,{summary:'synthetic queue waiting on unavailable prerequisite',depends_on:[prerequisite]});
  proof=await engine.graph.recordFact(taskId,{summary:'local fixture acceptance is observed',confidence:'observed',evidence:'deterministic isolated acceptance observation'});
  const proved=await engine.graph.proveGoal(taskId,goal,proof);assert.equal(proved.completed,false,'all goals met must not cancel unfinished work');
  assert.equal(await completeAchievedTask(pool,taskId),false,'the direct completion gate refuses an active unclaimable queue');
  await engine.bootstrap(taskId);
  await until(async()=>(await pool!.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0]?.status==='done','Planner was never given a chance to dispose and review the unclaimable queue');
  assert.equal(workerRequests,0,'neither the blocked prerequisite nor its dependent work may start a Worker');
  assert.ok(rounds.length>=2,'queue disposition and final review require separate current-state planning rounds');
  assert.equal(rounds[0]!.required,false);assert.equal(rounds[0]!.goalsMet,true);assert.ok(rounds[0]!.open.includes(queued),'all-met closing branch still invoked Planner with the unclaimable queue');
  const review=rounds.find(r=>r.required);assert.ok(review?.token);assert.deepEqual(review!.unfinished,[prerequisite,queued]);
  const calls=(await pool.query("SELECT tool_key,is_error,native_tool_call_id FROM tool_calls WHERE business_id=$1 AND tool_key IN('stop_queued_intent','confirm_completion_review') ORDER BY id",['task-'+taskId])).rows;
  assert.deepEqual(calls.map(c=>c.tool_key),['stop_queued_intent','confirm_completion_review']);assert.ok(calls.every(c=>!c.is_error&&c.native_tool_call_id));
  const intents=(await pool.query("SELECT id,state,attempts,claimed_by,payload->'completion_disposition' AS disposition FROM exploration_nodes WHERE id=ANY($1::bigint[]) ORDER BY id",[[prerequisite,queued]])).rows;
  assert.deepEqual(intents.map(n=>n.state),['blocked','stopped']);assert.equal(intents[1].attempts,0);assert.equal(intents[1].claimed_by,null);assert.ok(intents.every(n=>n.disposition.action==='abandon'&&n.disposition.review_token===review!.token));
  const events=(await pool.query("SELECT event_type,payload FROM business_events WHERE business_kind='task' AND business_id=$1 AND event_type IN('intent_deferred','completion_review_confirmed','task_done') ORDER BY seq",[String(taskId)])).rows;
  assert.deepEqual(events.map(e=>e.event_type),['intent_deferred','completion_review_confirmed','task_done'],'done is committed only after queue disposal and explicit review');
  assert.deepEqual(events[1].payload.dispositions.map((d:any)=>d.intent_id),[prerequisite,queued]);
 }finally{
  await engine?.shutdown();await resetPiRuntime();
  if(mock){mock.server.closeAllConnections();await new Promise<void>(resolve=>mock!.server.close(()=>resolve()));}
  await pool?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});
 }
});
