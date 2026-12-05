import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {TaskEngine} from '../src/domains/tasks/engine.ts';
import {AgentsService} from '../src/domains/agents/service.ts';
import {AssetsService} from '../src/domains/assets/service.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {InterceptService} from '../src/domains/intercept/service.ts';
import {startMockAnthropic} from './fixtures/mock-anthropic.ts';
import {resetPiRuntime} from '../src/pi/session-host.ts';

test('native planner resumes partial work, worker validates the same intent, and only then completes the goal',{timeout:60000},async()=>{
 const base=loadConfig();assert.match(base.database.dsn,/test/i,'use an isolated test database');
 const schema='scheduler_native_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:base.database.dsn});
 await admin.query('CREATE SCHEMA '+schema);
 const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});
 const dir=await mkdtemp(path.join(tmpdir(),'gatyusha-scheduler-native-'));let engine:TaskEngine|undefined;
 let workerRuns=0,resumeCalls=0;
 const mock=await startMockAnthropic(0,{delayMs:5,tool:body=>{
  const names=(body.tools as {name:string}[]).map(t=>t.name),messages=body.messages as any[],last=messages.at(-1);
  const result=last?.content?.some((c:any)=>c.type==='tool_result');
  const input=last?.content?.filter((c:any)=>c.type==='text').map((c:any)=>c.text).join('')??'';
  if(names.includes('prove_goal')){
   if(result)return undefined;
   const overview=JSON.parse(input.split('任务探索图概览：\n')[1].split('\n操作约束：')[0]);
   const review=JSON.parse(input.split('【本轮结案复审与未完成工作，不受摘要裁剪】\n')[1].split('\nrequired=true')[0]);
   if(review.required&&!review.unfinished_intents.length)return {name:'confirm_completion_review',input:{token:review.token,reason:'Both local fixture pages have evidence and the original request is fully covered',evidence_ids:review.goals.flatMap((g:any)=>g.evidence_ids),goal_reviews:review.goals.map((g:any)=>({goal_id:Number(g.id),request_quote:review.request_sources[0].text,acceptance:'The linked observed page results cover both pages requested by the user',evidence_ids:g.evidence_ids,unresolved_items:[]})),dispositions:[]}};
   if(review.unfinished_intents.length){resumeCalls++;return {name:'resume_intent',input:{intent_id:Number(review.unfinished_intents[0].id),reason:'The first page was saved; the second page is still required',next_step:'Index fixture page 2'}};}
   if(overview.recent_done_intents.some((n:any)=>n.state==='done'))return {name:'prove_goal',input:{goal_id:overview.goals[0].id,evidence_id:overview.recent_facts[0].id,reason:'Both fixture pages now have observed results'}};
   if(!overview.frontier_open&&!overview.running_intents.length&&!overview.done_intents_total)return {name:'add_intent',input:{summary:'Index the two local fixture pages',test_key:'two-page-fixture',hypothesis:'both fixture pages can be indexed',stop_condition:'both fixture pages have saved observations'}};
   return undefined;
  }
  if(names.includes('finish_intent')){
   if(!result){workerRuns++;return {name:'record_fact',input:{summary:workerRuns===1?'Fixture page 1 indexed':'Fixture page 2 indexed',evidence:'Deterministic local fixture page '+workerRuns,confidence:'observed'}};}
   const used=messages.flatMap(m=>m.content??[]).filter((c:any)=>c.type==='tool_use');
   if(used.at(-1)?.name==='record_fact'){
    const factId=Number(/fact recorded: (\d+)/.exec(JSON.stringify(last.content))?.[1]);
    assert.ok(factId);
    return {name:'finish_intent',input:workerRuns===1?{outcome:'partial',summary:'Only the first fixture page is saved',next_step:'Index fixture page 2',evidence_ids:[factId]}:{outcome:'complete',summary:'Both fixture pages are now indexed',acceptance:'The checkpoint contains page 1 and the current observed fact records page 2',evidence_ids:[factId]}};
   }
  }
  return undefined;
 }});
 try{
  await runMigrations(pool);await mkdir(path.join(dir,'agent'));await writeFile(path.join(dir,'agent/models.json'),'{"providers":{}}');
  const config={...base,dataDir:dir,pi:{...base.pi,agentDir:path.join(dir,'agent'),modelsPath:path.join(dir,'agent/models.json')}};
  const profile=Number((await pool.query("INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default) VALUES('scheduler fixture','anthropic','mock-1',$1,'fixture',true) RETURNING id",['http://127.0.0.1:'+(mock.server.address() as any).port])).rows[0].id);
  const dlq=path.join(dir,'events.jsonl');
  engine=new TaskEngine(pool,config,{agents:new AgentsService(pool,dlq),assets:new AssetsService(pool,dlq),findings:new FindingsService(pool,dlq),intercept:new InterceptService(pool,dlq),settingsConsumers:{get:()=>({workers:1,taskConcurrencyEnabled:false,taskConcurrencyLimit:1,trafficCapture:false}),getRebuildCount:()=>0}});
  await engine.adaptive.seed();
  const task=Number((await pool.query("INSERT INTO tasks(name,goal,status,llm_profile_id,active_llm_profile_id) VALUES('two-page fixture','Index both fixture pages','running',$1,$1) RETURNING id",[profile])).rows[0].id);
  await engine.graph.ensure(task);await engine.graph.addGoal(task,{text:'Both fixture pages are indexed'});
  await engine.launch(task);
  const end=Date.now()+40000;
  while(Date.now()<end&&(await pool.query('SELECT status FROM tasks WHERE id=$1',[task])).rows[0].status!=='done')await new Promise(r=>setTimeout(r,50));
  const taskRow=(await pool.query('SELECT status,paused FROM tasks WHERE id=$1',[task])).rows[0];
  if(taskRow.status!=='done'){
   const diagnostic={workerRuns,resumeCalls,requests:mock.state.calls.length,intents:(await pool.query("SELECT id,state,attempts,blocked_reason,last_error,payload->'worker_result' AS result FROM exploration_nodes WHERE task_id=$1 AND kind='intent'",[task])).rows,
    tools:(await pool.query('SELECT tool_key,is_error,error_text,left(result::text,800) AS result FROM tool_calls ORDER BY id')).rows,
    events:(await pool.query("SELECT event_type,payload FROM business_events WHERE business_id=$1 AND event_type IN('planner_error','planner_review_scheduled','task_error','intent_blocked') ORDER BY seq DESC LIMIT 8",[String(task)])).rows};
   assert.fail(JSON.stringify(diagnostic));
  }
  assert.equal(taskRow.status,'done');assert.equal(taskRow.paused,false);
  assert.equal(workerRuns,2);assert.equal(resumeCalls,1);
  const intents=(await pool.query("SELECT state,attempts,payload FROM exploration_nodes WHERE task_id=$1 AND kind='intent'",[task])).rows;
  assert.equal(intents.length,1,'continuation must not duplicate the direction');assert.equal(intents[0].state,'done');assert.equal(intents[0].attempts,2);
  assert.equal(intents[0].payload.worker_result.outcome,'complete');
  const results=(await pool.query("SELECT payload->>'outcome' AS outcome FROM business_events WHERE business_id=$1 AND event_type='worker_result_submitted' ORDER BY seq",[String(task)])).rows;
  assert.deepEqual(results.map(r=>r.outcome),['partial','complete']);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM business_events WHERE business_id=$1 AND event_type='intent_resumed'",[String(task)])).rows[0].n,1);
 }finally{
  await engine?.shutdown();await resetPiRuntime();mock.server.closeAllConnections();await new Promise<void>(r=>mock.server.close(()=>r()));
  await pool.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});
 }
});
