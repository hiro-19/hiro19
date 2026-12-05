import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {completeAchievedTask} from '../src/domains/tasks/completion.ts';
import {EfficiencySupervisor} from '../src/domains/tasks/efficiency.ts';
import {completionOutcome,completionRevision,getCompletionReview,confirmCompletionReview,unfinishedIntents,type CompletionReviewContext} from '../src/domains/tasks/completion-review.ts';
import {TaskEngine} from '../src/domains/tasks/engine.ts';
import {AgentsService} from '../src/domains/agents/service.ts';
import {AssetsService} from '../src/domains/assets/service.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {InterceptService} from '../src/domains/intercept/service.ts';
import {startMockAnthropic} from './fixtures/mock-anthropic.ts';
import {resetPiRuntime} from '../src/pi/session-host.ts';

test('a conclusion is distinct from obtaining the requested result',()=>{
 assert.equal(completionOutcome([{state:'met'}]),'achieved');
 assert.equal(completionOutcome([{state:'open',objective_type:'coverage',resolution:{outcome:'tested_negative'}}]),'coverage_complete');
 assert.equal(completionOutcome([{state:'open',objective_type:'finding',resolution:{outcome:'tested_negative'}}]),'goal_not_achieved');
 assert.equal(completionOutcome([{state:'open',resolution:{outcome:'tested_negative'}}]),'goal_not_achieved','legacy goals cannot silently become coverage-only objectives');
 assert.equal(completionOutcome([{state:'met'},{state:'open',objective_type:'coverage',resolution:{outcome:'blocked'}}]),'conditions_missing');
});

function goalReviews(review:CompletionReviewContext,evidence:number){return review.goals.map(goal=>({goal_id:Number(goal.id),request_quote:String(review.request_sources[0]?.text??''),acceptance:'The cited controlled observation accounts for this requested result',evidence_ids:[evidence],unresolved_items:[]}));}
const dsn=process.env.GATYUSHA_POC_TEST_DSN??loadConfig().database.dsn;
test('completion decisions preserve unfinished work and require a fresh explicit review',{skip:!dsn,timeout:60000},async t=>{
 assert.match(new URL(dsn).pathname,/test/i,'completion regression requires a dedicated test database');
 const schema='completion_review_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const graph=new ExplorationService(pool),supervisor=new EfficiencySupervisor(pool);
  async function task(){
   const id=Number((await pool!.query("INSERT INTO tasks(name,goal,status) VALUES('completion fixture','synthetic acceptance test','running') RETURNING id")).rows[0].id);
   await graph.ensure(id);return id;
  }
  async function fixture(outcome='blocked',objective_type='coverage'){
   const id=await task(),goal=await graph.addGoal(id,{text:'controlled result',objective_type}),fact=await graph.recordFact(id,{summary:'controlled observation',confidence:'observed',evidence:'synthetic response marker'});
   await graph.resolveGoal(id,goal,fact,outcome,'controlled fixture observation, no external action');
   return {id,goal,fact};
  }
  await t.test('direct completion refuses zero goals, open goals and active work',async()=>{
   const id=await task();assert.equal(await completeAchievedTask(pool!,id),false);
   const goal=await graph.addGoal(id,{text:'result'});assert.equal(await completeAchievedTask(pool!,id),false);
   const intent=await graph.addIntent(id,{summary:'unfinished fixture work'});const fact=await graph.recordFact(id,{summary:'Observed controlled result',confidence:'observed',evidence:'Controlled fixture marker'});await graph.proveGoal(id,goal,fact);
   assert.equal(await completeAchievedTask(pool!,id),false);
   assert.equal((await pool!.query('SELECT state FROM exploration_nodes WHERE id=$1',[intent])).rows[0].state,'open','goal_met cannot cancel unfinished active work');
   await pool!.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[intent]);assert.equal(await completeAchievedTask(pool!,id),false,'all-met needs an explicit final review');
   const review=await getCompletionReview(pool!,id);assert.equal(review.required,true);await confirmCompletionReview(pool!,id,{token:review.token!,reason:'The original controlled request has been fully reviewed',evidence_ids:[fact],goal_reviews:goalReviews(review,fact)});assert.equal(await completeAchievedTask(pool!,id),true);
  });
  await t.test('positive completion reviews each requested goal and rejects unrelated or inferred support',async()=>{
   const id=await task(),first=await graph.addGoal(id,{text:'first controlled result'}),second=await graph.addGoal(id,{text:'second controlled result'});
   await pool!.query('UPDATE tasks SET original_request=$2::jsonb WHERE id=$1',[id,JSON.stringify({kind:'direct',text:'Check both controlled results and account for outstanding questions.'})]);
   const observed=await graph.recordFact(id,{summary:'Both controlled results observed',confidence:'observed',evidence:'Two deterministic fixture markers'});
   await graph.proveGoal(id,first,observed);await graph.proveGoal(id,second,observed);
   assert.equal(await supervisor.finishCovered(id),false,'met state cannot bypass final acceptance');
   await pool!.query("INSERT INTO task_completion_reviews(task_id,token,revision,status,snapshot,confirmation) VALUES($1,'11111111-1111-4111-8111-111111111111',$2,'confirmed','{}',$3::jsonb)",[id,(await completionRevision(pool!,id)).replace('goal-review-v2:',''),JSON.stringify({reason:'Old unstructured review',evidence_ids:[observed],outcome:'achieved'})]);
   assert.equal(await completeAchievedTask(pool!,id),false,'a saved review from the old contract cannot skip goal acceptance');
   const review=await getCompletionReview(pool!,id);assert.equal(review.required,true);
   assert.notEqual(review.token,'11111111-1111-4111-8111-111111111111');
   const input={token:review.token!,reason:'Both requested fixture results and outstanding questions were reviewed',evidence_ids:[observed],goal_reviews:goalReviews(review,observed)};
   await assert.rejects(confirmCompletionReview(pool!,id,{...input,goal_reviews:input.goal_reviews.slice(0,1)}),/逐项目标/);
   await assert.rejects(confirmCompletionReview(pool!,id,{...input,goal_reviews:[input.goal_reviews[0]!,input.goal_reviews[0]!]}),/逐项目标/);
   await assert.rejects(confirmCompletionReview(pool!,id,{...input,goal_reviews:input.goal_reviews.map(g=>({...g,request_quote:'The model invented a smaller deliverable'}))}),/原始请求/);
   await assert.rejects(confirmCompletionReview(pool!,id,{...input,goal_reviews:input.goal_reviews.map(g=>({...g,unresolved_items:['One fixture branch is unanswered']}))}),/未解决事项/);
   const unrelated=await graph.recordFact(id,{summary:'An unrelated local marker',confidence:'observed',evidence:'Independent marker'});
   const next=await getCompletionReview(pool!,id),nextInput={...input,token:next.token!,goal_reviews:goalReviews(next,observed)};
   await assert.rejects(confirmCompletionReview(pool!,id,{...nextInput,goal_reviews:nextInput.goal_reviews.map(g=>({...g,evidence_ids:[unrelated]}))}),/关联该目标/);
   const inferred=await graph.recordFact(id,{summary:'A proposed interpretation',confidence:'inferred',evidence:'Unverified hypothesis'});
   await pool!.query("INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) SELECT exploration_id,$2,'proves',id FROM exploration_nodes WHERE id=ANY($1::bigint[])",[[first,second],inferred]);
   const latest=await getCompletionReview(pool!,id);
   await assert.rejects(confirmCompletionReview(pool!,id,{...input,token:latest.token!,evidence_ids:[inferred],goal_reviews:goalReviews(latest,inferred)}),/observed/);
   await confirmCompletionReview(pool!,id,{...input,token:latest.token!,goal_reviews:goalReviews(latest,observed)});
   assert.equal(await supervisor.finishCovered(id),true);
   const done=(await pool!.query("SELECT payload FROM business_events WHERE business_kind='task' AND business_id=$1 AND event_type='task_done'",[String(id)])).rows[0].payload;
   assert.equal(done.review.goal_reviews.length,2);assert.equal(done.review.goal_reviews[0].request_reference,'task.original_request');
  });
  await t.test('blocked goals wait for review, then suspend without claiming success',async()=>{
   const f=await fixture(),intent=await graph.addIntent(f.id,{summary:'work stopped before completion'});
   await pool!.query("UPDATE exploration_nodes SET state='stopped',attempts=1 WHERE id=$1",[intent]);
   assert.equal(await supervisor.finishCovered(f.id),false);
   const review=await getCompletionReview(pool!,f.id);assert.equal(review.required,true);assert.equal(review.unfinished_intents.length,1);
   await assert.rejects(confirmCompletionReview(pool!,f.id,{token:review.token!,reason:'No permitted successor remains after review',evidence_ids:[f.fact],goal_reviews:goalReviews(review,f.fact)}),/未完成意图/);
   const result=await confirmCompletionReview(pool!,f.id,{token:review.token!,reason:'The required fixture dependency is unavailable',evidence_ids:[f.fact],goal_reviews:goalReviews(review,f.fact),dispositions:[{intent_id:intent,action:'abandon',reason:'The fixture dependency is not available'}]});
   assert.equal(result.outcome,'conditions_missing');assert.equal(await supervisor.finishCovered(f.id),true);
   const row=(await pool!.query('SELECT status,paused,completed_at,stopped_reason FROM tasks WHERE id=$1',[f.id])).rows[0];
   assert.equal(row.status,'running');assert.equal(row.paused,true);assert.equal(row.completed_at,null);assert.equal(row.stopped_reason,'conditions_missing');
   assert.equal((await pool!.query('SELECT phase FROM task_reports WHERE task_id=$1',[f.id])).rows[0].phase,'draft');
   await pool!.query('UPDATE tasks SET paused=false WHERE id=$1',[f.id]);assert.equal(await supervisor.finishCovered(f.id),false,'resume does not reuse the previous confirmation');
   assert.notEqual((await getCompletionReview(pool!,f.id)).token,review.token);
  });
  await t.test('fresh evidence invalidates both the challenge and a later confirmation',async()=>{
   const f=await fixture('tested_negative'),first=await getCompletionReview(pool!,f.id);
   await graph.recordFact(f.id,{summary:'new unresolved observation',evidence:'new synthetic marker'});
   await assert.rejects(confirmCompletionReview(pool!,f.id,{token:first.token!,reason:'The controlled checks have completed',evidence_ids:[f.fact],goal_reviews:goalReviews(first,f.fact)}),/过期|变化/);
   const second=await getCompletionReview(pool!,f.id);assert.notEqual(first.token,second.token);
   await confirmCompletionReview(pool!,f.id,{token:second.token!,reason:'The controlled checks have completed',evidence_ids:[f.fact],goal_reviews:goalReviews(second,f.fact)});
   await graph.recordFact(f.id,{summary:'late observation while the model was reviewing',evidence:'late synthetic marker'});
   assert.equal(await supervisor.finishCovered(f.id),false,'a stale confirmation cannot close a changed task');
   const third=await getCompletionReview(pool!,f.id);await confirmCompletionReview(pool!,f.id,{token:third.token!,reason:'The latest controlled observations are reviewed',evidence_ids:[f.fact],goal_reviews:goalReviews(third,f.fact)});
   assert.equal(await supervisor.finishCovered(f.id),true);assert.equal((await pool!.query('SELECT stopped_reason FROM tasks WHERE id=$1',[f.id])).rows[0].stopped_reason,'coverage_complete');
  });
  await t.test('proof relations invalidate both outstanding challenges and confirmed reviews without node changes',async()=>{
   const f=await fixture('tested_negative'),extra=await graph.recordFact(f.id,{summary:'Independent supporting marker',confidence:'observed',evidence:'Another controlled marker'});
   const first=await getCompletionReview(pool!,f.id),before=await completionRevision(pool!,f.id);
   await pool!.query("INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) SELECT exploration_id,$2,'resolves',id FROM exploration_nodes WHERE id=$1",[f.goal,extra]);
   assert.notEqual(await completionRevision(pool!,f.id),before,'adding a supporting relationship changes the decision inputs');
   await assert.rejects(confirmCompletionReview(pool!,f.id,{token:first.token!,reason:'The controlled observations have been fully reviewed',evidence_ids:[f.fact],goal_reviews:goalReviews(first,f.fact)}),/过期|变化/);
   const second=await getCompletionReview(pool!,f.id);await confirmCompletionReview(pool!,f.id,{token:second.token!,reason:'The current supporting relationships have been reviewed',evidence_ids:[f.fact],goal_reviews:goalReviews(second,f.fact)});
   await pool!.query("DELETE FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='resolves'",[extra,f.goal]);
   assert.equal(await supervisor.finishCovered(f.id),false,'removing an edge alone invalidates an accepted review');
   const third=await getCompletionReview(pool!,f.id);await confirmCompletionReview(pool!,f.id,{token:third.token!,reason:'The remaining goal support and current observations were reviewed',evidence_ids:[f.fact],goal_reviews:goalReviews(third,f.fact)});
   assert.equal(await supervisor.finishCovered(f.id),true);
  });
  await t.test('messages, shared reasoning, execution evidence and the human request invalidate old reviews',async()=>{
   const f=await fixture('tested_negative'),intent=await graph.addIntent(f.id,{summary:'completed synthetic work'});
   await pool!.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[intent]);
   const asset=Number((await pool!.query("INSERT INTO assets(type,url) VALUES('service','http://192.0.2.8/fixture') RETURNING id")).rows[0].id);
   const changes=[
    ()=>pool!.query("UPDATE tasks SET original_request=$2::jsonb WHERE id=$1",[f.id,JSON.stringify({text:'A newly clarified human request'})]),
    ()=>pool!.query("INSERT INTO activity(exploration_id,worker,kind,summary,detail) SELECT exploration_id,'user','user','A further fixture requirement','Account for the later human clarification' FROM tasks WHERE id=$1",[f.id]),
    ()=>pool!.query("INSERT INTO team_messages(task_id,sender,recipient,body) VALUES($1,'mainagent','planner','New unresolved fixture question')",[f.id]),
    ()=>pool!.query("INSERT INTO task_capabilities(task_id,kind,context_key,scope_url,description,evidence_id,source_intent_id) VALUES($1,'endpoint','fixture','http://192.0.2.8/fixture','Synthetic capability',$2,$3)",[f.id,f.fact,intent]),
    ()=>pool!.query("INSERT INTO task_assertions(task_id,context_key,subject,predicate,value,fact_id,intent_id) VALUES($1,'fixture','result','supported','true',$2,$3)",[f.id,f.fact,intent]),
    ()=>pool!.query("INSERT INTO task_conflicts(task_id,fact_a,fact_b) VALUES($1,$2,$2)",[f.id,f.fact]),
    ()=>pool!.query("INSERT INTO asset_test_evidence(task_id,asset_id,fact_id,receipt_id,receipt) VALUES($1,$2,$3,991,'{\"synthetic\":true}')",[f.id,asset,f.fact]),
   ];
   for(const change of changes){
    const review=await getCompletionReview(pool!,f.id),before=await completionRevision(pool!,f.id);
    assert.equal(await completionRevision(pool!,f.id),before,'review bookkeeping itself does not change the decision revision');
    await change();assert.notEqual(await completionRevision(pool!,f.id),before);
    await assert.rejects(confirmCompletionReview(pool!,f.id,{token:review.token!,reason:'The latest controlled observations have been reviewed',evidence_ids:[f.fact],goal_reviews:goalReviews(review,f.fact)}),/过期|变化/);
   }
  });
  await t.test('a negative finding objective remains unachieved after review',async()=>{
   const f=await fixture('tested_negative','finding'),review=await getCompletionReview(pool!,f.id);
   await confirmCompletionReview(pool!,f.id,{token:review.token!,reason:'The required result was not obtained in the fixture',evidence_ids:[f.fact],goal_reviews:goalReviews(review,f.fact)});
   assert.equal(await supervisor.finishCovered(f.id),true);
   const row=(await pool!.query('SELECT status,paused,stopped_reason FROM tasks WHERE id=$1',[f.id])).rows[0];assert.equal(row.status,'running');assert.equal(row.paused,true);assert.equal(row.stopped_reason,'goal_not_achieved');
  });
  await t.test('a pending follow-up survives goal completion and cannot be abandoned by a generic review',async()=>{
   const f=await fixture('tested_negative');
   await pool!.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up}',$2::jsonb),content_version=content_version+1 WHERE id=$1",[f.fact,JSON.stringify({question:'Why did the controlled response differ?',next_step:'Check the remaining fixture branch',state:'pending'})]);
   const review=await getCompletionReview(pool!,f.id);assert.equal(review.pending_follow_ups.length,1);assert.equal(review.required,true);
   await assert.rejects(confirmCompletionReview(pool!,f.id,{token:review.token!,reason:'No more fixture execution is necessary',evidence_ids:[f.fact],goal_reviews:goalReviews(review,f.fact)}),/待跟进问题/);
   await graph.proveGoal(f.id,f.goal,f.fact);
   assert.equal(await completeAchievedTask(pool!,f.id),false,'met goals do not erase an explicit unanswered question');
   assert.equal((await getCompletionReview(pool!,f.id)).required,true);
   await pool!.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up,state}','\"dispatched\"'::jsonb),content_version=content_version+1 WHERE id=$1",[f.fact]);
   const assigned=await getCompletionReview(pool!,f.id);assert.equal(assigned.pending_follow_ups.length,1,'assignment does not answer the question');
   await assert.rejects(confirmCompletionReview(pool!,f.id,{token:assigned.token!,reason:'All fixture work was assigned to another worker',evidence_ids:[f.fact],goal_reviews:goalReviews(assigned,f.fact)}),/待跟进问题/);
   await pool!.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up,state}','\"resolved\"'::jsonb),content_version=content_version+1 WHERE id=$1",[f.fact]);
   assert.equal(await completeAchievedTask(pool!,f.id),false,'resolving a follow-up still requires final review');
   const finalReview=await getCompletionReview(pool!,f.id);await confirmCompletionReview(pool!,f.id,{token:finalReview.token!,reason:'The original result and resolved question have been reviewed',evidence_ids:[f.fact],goal_reviews:goalReviews(finalReview,f.fact)});
   assert.equal(await completeAchievedTask(pool!,f.id),true);
  });
  await t.test('all goals met does not bypass unfinished work; abandonment expires on the next attempt',async()=>{
   const f=await fixture(),intent=await graph.addIntent(f.id,{summary:'budget-limited fixture work'});
   await pool!.query("UPDATE exploration_nodes SET state='exhausted',attempts=1 WHERE id=$1",[intent]);await graph.proveGoal(f.id,f.goal,f.fact);
   assert.equal(await completeAchievedTask(pool!,f.id),false);
   const review=await getCompletionReview(pool!,f.id);await confirmCompletionReview(pool!,f.id,{token:review.token!,reason:'The remaining fixture work is no longer necessary',evidence_ids:[f.fact],goal_reviews:goalReviews(review,f.fact),dispositions:[{intent_id:intent,action:'abandon',reason:'The independent result already satisfies this fixture'}]});
   assert.equal((await unfinishedIntents(pool!,f.id)).length,0);
   await pool!.query('UPDATE exploration_nodes SET attempts=attempts+1 WHERE id=$1',[intent]);assert.equal(await completeAchievedTask(pool!,f.id),false,'an old abandonment cannot waive a new attempt');
   const next=await getCompletionReview(pool!,f.id);await confirmCompletionReview(pool!,f.id,{token:next.token!,reason:'The latest fixture attempt has been reviewed',evidence_ids:[f.fact],goal_reviews:goalReviews(next,f.fact),dispositions:[{intent_id:intent,action:'abandon',reason:'The synthetic result needs no further fixture execution'}]});
   assert.equal(await completeAchievedTask(pool!,f.id),true);
  });
  await t.test('an immediate resume after a blocked review commit is not lost while the host handles suspension',{timeout:20000},async()=>{
   const dir=await mkdtemp(path.join(tmpdir(),'gatyusha-completion-resume-'));
   await mkdir(path.join(dir,'agent'));await writeFile(path.join(dir,'agent/models.json'),'{"providers":{}}');
   const base=loadConfig(),config={...base,dataDir:dir,pi:{...base.pi,agentDir:path.join(dir,'agent'),modelsPath:path.join(dir,'agent/models.json')}};
   const mock=await startMockAnthropic(0,{delayMs:5,tool:()=>undefined});
   const profile=Number((await pool!.query("INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default) VALUES('resume fixture','anthropic','mock-1',$1,'fixture',TRUE) RETURNING id",['http://127.0.0.1:'+(mock.server.address() as {port:number}).port])).rows[0].id);
   const dlq=path.join(dir,'events.jsonl'),engine=new TaskEngine(pool!,config,{agents:new AgentsService(pool!,dlq),assets:new AssetsService(pool!,dlq),findings:new FindingsService(pool!,dlq),intercept:new InterceptService(pool!,dlq),settingsConsumers:{get:()=>({workers:1,taskConcurrencyEnabled:true,taskConcurrencyLimit:1,trafficCapture:false}),getRebuildCount:()=>0}});
   try{
    const f=await fixture();await pool!.query('UPDATE tasks SET llm_profile_id=$2,active_llm_profile_id=$2,modeling_initialized=true WHERE id=$1',[f.id,profile]);
    const review=await getCompletionReview(pool!,f.id);await confirmCompletionReview(pool!,f.id,{token:review.token!,reason:'The controlled fixture has a missing prerequisite',evidence_ids:[f.fact],goal_reviews:goalReviews(review,f.fact)});
    const finish=engine.efficiency.finishCovered.bind(engine.efficiency);let resumed=false;
    engine.efficiency.finishCovered=async taskId=>{
     const result=await finish(taskId);
     if(result&&taskId===f.id&&!resumed&&(await pool!.query('SELECT paused FROM tasks WHERE id=$1',[f.id])).rows[0].paused){
      // Commit the same state change as the resume API at the narrow boundary
      // between the real suspension transaction and its host-side handling.
      resumed=true;await pool!.query('UPDATE tasks SET paused=false WHERE id=$1',[f.id]);engine.resume(f.id);
     }
     return result;
    };
    await engine.launch(f.id);
    const end=Date.now()+15000;
    while(Date.now()<end&&(!resumed||!mock.state.calls.length))await new Promise(r=>setTimeout(r,20));
    assert.equal(resumed,true,'the real blocked-review transaction must have run');
    assert.ok(mock.state.calls.length>0,'the resumed task must reach a new native planner model call');
    assert.equal(engine.isRunning(f.id),true,'a running database row must retain a live coordinator');
    assert.equal((await pool!.query('SELECT paused FROM tasks WHERE id=$1',[f.id])).rows[0].paused,false);
   }finally{
    await engine.shutdown();await resetPiRuntime();mock.server.closeAllConnections();await new Promise<void>(r=>mock.server.close(()=>r()));await rm(dir,{recursive:true,force:true});
   }
  });
 }finally{await pool?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});
