import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {AgentsService} from '../src/domains/agents/service.ts';
import {AssetsService} from '../src/domains/assets/service.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {InterceptService} from '../src/domains/intercept/service.ts';
import {SkillsService} from '../src/domains/skills/service.ts';
import {McpService} from '../src/domains/mcp/service.ts';
import {TaskEngine} from '../src/domains/tasks/engine.ts';
import {resetPiRuntime} from '../src/pi/session-host.ts';
import {startMockAnthropic} from './fixtures/mock-anthropic.ts';
async function until(fn:()=>Promise<boolean>,label:string){const end=Date.now()+45000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,50));}assert.fail(label);}
test('native Pi workers hand off capability, explore authenticated delta and independently accept/reject local findings',async()=>{
 const base=loadConfig(),schema='adaptive_native_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:base.database.dsn}),dir=await mkdtemp(path.join(tmpdir(),'gatyusha-adaptive-native-'));
 await admin.query('CREATE SCHEMA '+schema);
 const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});await runMigrations(pool);
 await mkdir(path.join(dir,'agent'));await mkdir(path.join(dir,'skills'));await writeFile(path.join(dir,'agent/models.json'),'{"providers":{}}');
 const requests:{url:string;auth:boolean}[]=[];let heldClosed=false;
 const endpoint=createServer((req,res)=>{
  const u=new URL(req.url!,'http://fixture'),auth=req.headers.authorization==='Bearer isolated-fixture';
  requests.push({url:req.url!,auth});if(u.pathname==='/held'){res.on('close',()=>{heldClosed=true;});return;}res.setHeader('content-type','application/json');
  if(u.pathname==='/protected'||u.pathname==='/menu'){res.statusCode=auth?200:401;res.end(JSON.stringify(auth?{principal:'alpha',menus:['/leaky','/secure'],new_operations:['records.read']}:{error:'unauthorized'}));return;}
  if(!auth){res.statusCode=401;res.end('anonymous denied');return;}
  if(u.searchParams.get('id')==='missing'){res.statusCode=404;res.end('negative control absent');return;}
  if(u.pathname==='/secure'&&u.searchParams.get('id')==='other'){res.statusCode=403;res.end('other owner denied');return;}
  res.end(u.searchParams.get('id')==='other'?'PRIVATE_OTHER':'OWN_BASELINE');
 });await new Promise<void>(r=>endpoint.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+(endpoint.address() as any).port;
 let sourceIntent=0;
 const mock=await startMockAnthropic(0,{marker:'ADAPTIVE_NATIVE_COMPLETE',delayMs:15,tool:body=>{
  const messages=body.messages as any[],blocks=messages.flatMap(m=>Array.isArray(m.content)?m.content:[]),used=blocks.filter(b=>b.type==='tool_use'),results=blocks.filter(b=>b.type==='tool_result');
  const result=(name:string,index=-1)=>{const calls=used.filter(b=>b.name===name),call=calls.at(index),r=results.find(b=>b.tool_use_id===call?.id);return typeof r?.content==='string'?r.content:JSON.stringify(r?.content??'');};
  const facts=results.flatMap(r=>[...(JSON.stringify(r.content).matchAll(/fact recorded: (\d+)/g))].map(m=>Number(m[1])));
  const first=blocks.find(b=>b.type==='text'&&String(b.text).includes('当前结构化交接包：'));
  if(!first)return undefined;
  const packet=JSON.parse(String(first.text).split('当前结构化交接包：\n')[1]!);
  const payload=packet.intent.payload,step=used.length;
  const req=(route:string)=>({name:'http_request',input:{url:origin+route,headers:{authorization:'Bearer isolated-fixture'}}});
  if(payload.hold_capability)return step?undefined:req('/held');
  if(Number(packet.intent.id)===sourceIntent){
   return [
    req('/protected'),
    {name:'record_fact',input:{summary:'NATIVE protected identity alpha verified',confidence:'observed',evidence:result('http_request')}},
    {name:'publish_capability',input:{kind:'identity',scope_url:origin+'/',principal:'alpha',description:'protected identity and resource verified',evidence_id:facts[0]}},
    {name:'report_finding',input:{name:'NATIVE true access flaw',vulnclass:'authorization',severity:'medium',summary:'controlled positive claim',evidence:'verify /leaky?id=other',url:origin+'/leaky?id=other'}},
    {name:'report_finding',input:{name:'NATIVE false access claim',vulnclass:'authorization',severity:'medium',summary:'controlled negative claim',evidence:'verify /secure?id=other',url:origin+'/secure?id=other'}},
    {name:'finish_intent',input:{outcome:'complete',summary:'local source fixture completed',acceptance:'protected response and registered local findings are saved',evidence_ids:facts}}
   ][step];
  }
  if(payload.scheduling_class==='unlock')return [
   req('/menu'),
   {name:'record_fact',input:{summary:'NATIVE authenticated delta contains records.read and two APIs',confidence:'observed',evidence:result('http_request')}},
   req('/leaky?id=mine'),
   {name:'record_fact',input:{summary:'NATIVE new operation baseline observed',confidence:'observed',evidence:result('http_request')}},
   req('/leaky?id=missing'),
   {name:'record_fact',input:{summary:'NATIVE new operation negative control observed',confidence:'observed',evidence:result('http_request')}},
   {name:'finish_intent',input:{outcome:'complete',summary:'local capability delta completed',acceptance:'menu, baseline and negative control are observed',evidence_ids:facts}}
  ][step];
  if(payload.verification_id){
   assert.ok(!(body.tools as any[]).some(t=>t.name==='report_finding'),'review session must not recursively report finding');
   const context=result('verification_context'),route=context.includes('NATIVE false access claim')?'/secure':'/leaky';
   const verdict=route==='/leaky'?'verified':'not_reproduced';
   return [
    {name:'verification_context',input:{}},
    req(route+'?id=mine'),
    {name:'record_fact',input:{summary:'NATIVE independent baseline '+route,confidence:'observed',evidence:result('http_request')}},
    req(route+'?id=other'),
    {name:'record_fact',input:{summary:'NATIVE independent proof '+route,confidence:'observed',evidence:result('http_request')}},
    req(route+'?id=missing'),
    {name:'record_fact',input:{summary:'NATIVE independent control '+route,confidence:'observed',evidence:result('http_request')}},
    {name:'submit_finding_verification',input:{verdict,summary:verdict==='verified'?'Baseline and unauthorized other object disclosure reproduced, missing-object control differs':'Fresh fixture returns 403 for other owner; source claim not reproduced',proof_ids:facts,baseline_id:facts[0],proof_id:facts[1],control_id:facts[2]}},
    {name:'finish_intent',input:{outcome:'complete',summary:'independent local fixture reviewed',acceptance:'fresh baseline, proof and control support the submitted verdict',evidence_ids:facts}}
   ][step];
  }
  return undefined;
 }});
 const config={...base,dataDir:dir,pi:{...base.pi,agentDir:path.join(dir,'agent'),modelsPath:path.join(dir,'agent/models.json')}},dlq=path.join(dir,'dlq');
 const profile=Number((await pool.query("INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default) VALUES('adaptive native','anthropic','mock-1',$1,'fixture',true) RETURNING id",['http://127.0.0.1:'+(mock.server.address() as any).port])).rows[0].id);
 const engine=new TaskEngine(pool,config,{agents:new AgentsService(pool,dlq),assets:new AssetsService(pool,dlq),findings:new FindingsService(pool,dlq),intercept:new InterceptService(pool,dlq),skills:new SkillsService(pool,dlq,path.join(dir,'skills')),mcp:new McpService(pool,dlq),settingsConsumers:{get:()=>({workers:3,taskConcurrencyEnabled:false,taskConcurrencyLimit:3,trafficCapture:false}),getRebuildCount:()=>0}});
 try{
  await engine.adaptive.seed();
  const tid=Number((await pool.query("INSERT INTO tasks(name,description,goal,status,kind,llm_profile_id,active_llm_profile_id,worker_limit,timeout_seconds) VALUES('adaptive native','only loopback fixture','verify local fixture only','running','pentest',$1,$1,3,120) RETURNING id",[profile])).rows[0].id);
  await engine.graph.ensure(tid);await engine.graph.addGoal(tid,{text:'local evidence coverage, keep task open for assertions'});
  sourceIntent=await engine.graph.addIntent(tid,{summary:'NATIVE_IDENTITY_SOURCE',priority:8});
  await engine.bootstrap(tid);
  await until(async()=>(await pool.query("SELECT count(*)::int n FROM finding_verifications WHERE task_id=$1 AND state IN('verified','not_reproduced')",[tid])).rows[0].n===2,'two independent native verdicts');
  await until(async()=>!!(await pool.query("SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND payload->>'scheduling_class'='unlock' AND state='done'",[tid])).rowCount,'authenticated delta finishes and releases slot');
  const jobs=(await pool.query('SELECT f.name,v.state,v.source_intent_id,v.review_intent_id,v.proof_ids FROM finding_verifications v JOIN findings f ON f.id=v.finding_id WHERE v.task_id=$1 ORDER BY f.id',[tid])).rows;
  assert.deepEqual(jobs.map(j=>j.state),['verified','not_reproduced']);
  assert.ok(jobs.every(j=>Number(j.source_intent_id)===sourceIntent&&Number(j.review_intent_id)!==sourceIntent&&j.proof_ids.length===3));
  assert.ok(requests.some(r=>r.url==='/menu'&&r.auth));
  const audit=(await pool.query("SELECT tool_key,is_error,native_tool_call_id FROM tool_calls WHERE business_kind='worker' AND run_id=$1",['task-'+tid])).rows;
  assert.ok(audit.some(a=>a.tool_key==='publish_capability'&&!a.is_error));
  assert.equal(audit.filter(a=>a.is_error).length,0,JSON.stringify(audit.filter(a=>a.is_error)));
  assert.ok(audit.every(a=>a.native_tool_call_id));
  assert.ok(new Set((await pool.query("SELECT claimed_by FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND claimed_by IS NOT NULL",[tid])).rows.map(r=>r.claimed_by)).size>=2,'separate worker leases used');
  const capability=(await engine.adaptive.state(tid)).capabilities[0];
  const invalidator=await engine.graph.addIntent(tid,{summary:'independent session expiry observation'});
  await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[invalidator]);
  const held=await engine.graph.addIntent(tid,{summary:'held authenticated operation',requires_capabilities:[Number(capability.id)]});
  await pool.query("UPDATE exploration_nodes SET payload=payload||$2::jsonb WHERE id=$1",[held,JSON.stringify({hold_capability:true})]);
  await until(async()=>requests.some(r=>r.url==='/held'),'dependent operation actually starts');
  const expiry=await engine.graph.recordFact(tid,{summary:'native fixture session expired',evidence:'controlled expiry event',confidence:'observed'},'worker',invalidator);
  await engine.adaptive.invalidate({taskId:tid,intentId:invalidator,agentKey:'worker',businessKind:'worker',businessId:'fixture-expiry'},{capability_id:capability.id,evidence_id:expiry,reason:'controlled session expiry'});
  await until(async()=>heldClosed,'invalidated capability aborts in-flight HTTP request');
  await until(async()=>(await pool.query('SELECT state FROM exploration_nodes WHERE id=$1',[held])).rows[0].state==='stopped','invalidated worker releases its slot without retry');
  console.log('NATIVE_RECEIPT',JSON.stringify({http_requests:requests.length,independent_verdicts:jobs.map(j=>j.state),audited_tools:audit.length}));
 }finally{
  await engine.shutdown();resetPiRuntime();endpoint.closeAllConnections();mock.server.closeAllConnections();
  await Promise.all([new Promise<void>(r=>endpoint.close(()=>r())),new Promise<void>(r=>mock.server.close(()=>r()))]);await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});
 }
});
