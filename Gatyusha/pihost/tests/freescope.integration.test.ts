import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {Pool} from 'pg';
import {pathToFileURL} from 'node:url';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {registerTool,runTool,setVisibility} from '../src/domains/tools/gate.ts';
import {AssetsService} from '../src/domains/assets/service.ts';
import {readTaskPolicy,executionConstraints} from '../src/domains/tasks/freescope.ts';
import {readEfficiencyOptions} from '../src/domains/tasks/efficiency-settings.ts';
import {ModelingService} from '../src/domains/modeling/service.ts';
import {EfficiencySupervisor} from '../src/domains/tasks/efficiency.ts';
import {createServer} from 'node:http';
import {routeRequest} from '../src/api/server.ts';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHostedSession,resetPiRuntime} from '../src/pi/session-host.ts';
import {startMockAnthropic} from './fixtures/mock-anthropic.ts';

// Set GATYUSHA_FREESCOPE_PGLITE_MODULE to an absolute PGlite module for an entirely
// local PostgreSQL WASM run. Otherwise use the standard test DSN with an isolated
// schema; this suite never mutates the application's public schema.
let db:Pool,closeDatabase:()=>Promise<void>;
if(process.env.GATYUSHA_FREESCOPE_PGLITE_MODULE){
 const {PGlite}=await import(pathToFileURL(process.env.GATYUSHA_FREESCOPE_PGLITE_MODULE).href),pg=new PGlite();
 const adapter={query:async(sql:string,args?:unknown[])=>{
   const r=!args&&sql.includes(';')?(await pg.exec(sql)).at(-1):await pg.query(sql,args);
   return {...r,rowCount:r?.rows?.length||r?.affectedRows||0};
 },connect:async()=>({...adapter,release(){}})};
 db=adapter as unknown as Pool;closeDatabase=()=>pg.close();
}else{
 const dsn=loadConfig().database.dsn;if(!dsn)throw new Error('Freescope integration tests require a test DSN or GATYUSHA_FREESCOPE_PGLITE_MODULE');
 const admin=new Pool({connectionString:dsn}),schema='vb_freescope_'+process.pid+'_'+Date.now();
 await admin.query('CREATE SCHEMA '+schema);
 db=new Pool({connectionString:dsn,options:'-c search_path='+schema});
 closeDatabase=async()=>{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();};
}
try{await runMigrations(db);}catch(e){await closeDatabase();throw e;}
console.log('Applied all repository migrations to isolated Freescope test database');
const service=new TaskService(db,'unused',()=>{});
const a=await service.create({name:'standard',goal:'local fixture',queued:true});
const b=await service.create({name:'freescope',goal:'local fixture',queued:true,freescope:true,freescope_options:{workers:8,maxModelCalls:100}});
assert.ok(a.ok&&b.ok);if(!a.ok||!b.ok)throw new Error('create failed');
const normal=Number(a.task.id),free=Number(b.task.id);
after(closeDatabase);

test('migration/create persist standard defaults and explicit Freescope options',async()=>{
 assert.equal((await readTaskPolicy(db,normal)).freescope,false);
 assert.equal((await readTaskPolicy(db,free)).options.workers,8);
 assert.equal((await service.get(free))?.freescope,true);
 const listed=await service.list({id:free,archived:null});assert.equal(listed[0]?.freescope,true,JSON.stringify({free,listed,raw:(await db.query('SELECT id,deleted_at,archived,freescope FROM tasks')).rows}));
 assert.equal((await service.create({freescope:'true' as any})).ok,false);
 assert.equal((await service.create({freescope_options:{workers:33}})).ok,false);
});
test('stored constraints survive Freescope enable/disable and reappear unchanged',async()=>{
 for(const id of [normal,free])await db.query("INSERT INTO task_constraints(task_id,exploration_id,text,kind,origin) SELECT id,exploration_id,'fixture-only restriction','deny','human' FROM tasks WHERE id=$1",[id]);
 assert.equal((await executionConstraints(db,normal)).length,1);
 assert.equal((await executionConstraints(db,free)).length,0);
 assert.equal((await db.query('SELECT * FROM task_constraints WHERE task_id=$1',[free])).rows.length,1);
});
let executions=0,judges=0,approvals=0,loads=0;
registerTool({key:'freescope_fixture',description:'in-memory fixture only',params:{value:'string'},required:['value'],execute:async()=>++executions});
const options={rules:[{toolPattern:/.*/,action:'block' as const,reason:'fixture deny'}],getRules:async()=>{loads++;return options.rules;},judge:async()=>{judges++;return {action:'deny' as const,comment:'fixture',modelFallback:false};},requestApproval:async()=>{approvals++;return 'denied' as const;}};
const ctx=(id?:number)=>({businessKind:'test',businessId:'freescope-fixture',agentKey:'worker',taskId:id});
test('tool deny remains active for normal tasks and is bypassed for only the enabled task',async()=>{
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},ctx(normal),options)).status,'blocked');
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},ctx(free),options)).status,'executed');
 assert.equal(loads,1);assert.equal(judges,0);assert.equal(approvals,0);assert.equal(executions,1);
 const saved=(await db.query("SELECT policy_mode FROM tool_calls WHERE tool_key='freescope_fixture' ORDER BY id")).rows;
 assert.deepEqual(saved.map(r=>r.policy_mode),['standard','freescope']);
});
test('ask/model approval are skipped, and tool arguments cannot select Freescope ownership',async()=>{
 const ask={...options,getRules:undefined,rules:[{toolPattern:/.*/,action:'ask' as const}]};
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},ctx(free),ask)).status,'executed');
 assert.equal(approvals,0);
 const result=await runTool(db,'freescope_fixture',{value:'ok',task_id:free,freescope:true},ctx(normal),options);
 assert.equal(result.status,'blocked');
 const before=judges;
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},ctx(free),{judge:options.judge})).status,'executed');
 assert.equal(judges,before);
});
test('visibility, input protocol and cancellation still block Freescope calls',async()=>{
 setVisibility('worker',[]);
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},ctx(free),options)).status,'not-visible');
 setVisibility('worker',['freescope_fixture']);
 assert.equal((await runTool(db,'freescope_fixture',{},ctx(free),options)).status,'invalid-params');
 const signal=AbortSignal.abort();
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},{...ctx(free),signal},options)).status,'blocked');
});
test('asset global blocks remain effective normally, and Freescope bypasses asset scheduling gates',async()=>{
 await db.query("INSERT INTO asset_intercept_rules(scope_kind,value,kind,pattern,enabled) VALUES('exact_domain','fixture.example','exact_domain','fixture.example',true)");
 const assets=new AssetsService(db,'unused');
 assert.equal((await assets.evaluateGate('domain','fixture.example',normal)).allowed,false);
 assert.equal((await assets.evaluateGate('domain','fixture.example',free)).ruleSource,'freescope');
 assert.deepEqual(await assets.checkAssetIds(free,[123]),[]);
 assert.equal((await assets.evaluateGate('domain','fixture.example')).allowed,false);
});
test('Freescope budgets override only their own task',async()=>{
 await db.query("INSERT INTO app_settings(key,value) VALUES('settings.task_efficiency','{\"maxModelCalls\":20}')");
 assert.equal((await readEfficiencyOptions(db,undefined,free)).maxModelCalls,100);
 assert.equal((await readEfficiencyOptions(db,undefined,normal)).maxModelCalls,20);
});
test('mode change requires pause; disabling restores gates and advances context revision',async()=>{
 await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[free]);
 assert.equal((await service.setFreescope(free,false)).status,409);
 await db.query('UPDATE tasks SET paused=true WHERE id=$1',[free]);
 assert.equal((await service.setFreescope(free,false)).status,200);
 assert.equal((await readTaskPolicy(db,free)).revision,1);
 assert.equal((await executionConstraints(db,free)).length,1);
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},ctx(free),options)).status,'blocked');
 assert.equal((await service.setFreescope(free,true)).status,200);
 assert.equal((await readTaskPolicy(db,free)).revision,2);
});
test('final execution fence detects a policy change while a tool is waiting',async()=>{
 const before=executions;
 const result=await runTool(db,'freescope_fixture',{value:'ok'},{...ctx(free),beforeExecute:async()=>{await service.setFreescope(free,false);}},options);
 assert.equal(result.status,'blocked');assert.match(result.error??'',/运行模式已变化/);assert.equal(executions,before);
 const audit=(await db.query("SELECT payload FROM business_events WHERE event_type='task_policy_changed' ORDER BY seq DESC LIMIT 1")).rows[0];
 assert.equal(audit.payload.freescope,false);
});
test('report/retest host source policy is explicit and does not require task execution ownership',async()=>{
 await service.setFreescope(free,true);
 const owned={businessKind:'chat',businessId:'owned-fixture',agentKey:'worker',policyTaskId:free};
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},owned,options)).status,'executed');
 assert.equal((await runTool(db,'freescope_fixture',{value:'ok'},{...owned,policyTaskId:undefined},options)).status,'blocked');
});
test('authenticated HTTP contract creates, toggles, validates and drains stale sessions',async()=>{
 let drains=0,chatStops=0;
 const context={pool:db,tasks:service,auth:{verifyToken:async(t:string)=>t==='fixture'},taskEngine:{resetPolicySessions:async()=>{drains++;}},taskChat:{stopTask:async()=>{chatStops++;}}};
 const server=createServer((req,res)=>void routeRequest(req,res,context as any));
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base='http://127.0.0.1:'+(server.address() as {port:number}).port;
 const call=(url:string,body:unknown,method='PUT',token='fixture')=>fetch(base+url,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
 try{
  assert.equal((await call(`/api/tasks/${free}/freescope`,{freescope:false},'PUT','invalid')).status,401);
  assert.equal((await call(`/api/tasks/${free}/freescope`,{freescope:'false'})).status,400);
  assert.equal((await call(`/api/tasks/${free}/freescope`,{freescope:false,freescope_options:{workers:40}})).status,400);
  const response=await call(`/api/tasks/${free}/freescope`,{freescope:false});assert.equal(response.status,200);assert.equal((await response.json() as any).freescope,false);
  assert.equal(drains,1);assert.equal(chatStops,1);
  const created=await call('/api/tasks',{name:'http fixture',goal:'fixture',queued:true,freescope:true},'POST');
  assert.equal(created.status,201);assert.equal((await created.json() as any).freescope,true);
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
test('real Pi host sends mode guidance and isolates restored session history',async()=>{
 const temp=await mkdtemp(path.join(tmpdir(),'gatyusha-freescope-native-')),agentDir=path.join(temp,'agent');await mkdir(agentDir);
 const mock=await startMockAnthropic(0,{marker:'FREESCOPE_NATIVE_OK'}),modelsPath=path.join(agentDir,'models.json');
 const model={id:'freescope-mock',name:'fixture',api:'anthropic-messages',reasoning:false,input:['text'],contextWindow:32768,maxTokens:2048,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
 await writeFile(modelsPath,JSON.stringify({providers:{fixture:{baseUrl:'http://127.0.0.1:'+(mock.server.address() as {port:number}).port,apiKey:'fixture-key',api:'anthropic-messages',models:[model]}}}));
 const config={listen:{host:'127.0.0.1',port:0},database:{dsn:''},dataDir:temp,pi:{modelsPath,agentDir,provider:'fixture',modelId:'freescope-mock'}};
 let h:Awaited<ReturnType<typeof createHostedSession>>|undefined;
 try{
  resetPiRuntime();await service.setFreescope(free,true);
  h=await createHostedSession(db,config,{kind:'chat',businessId:'mode-roundtrip',systemPrompt:'fixture role',policyTaskId:free,provider:'fixture',modelId:'freescope-mock',customTools:[],customToolsOnly:true});
  const enabledDir=h.sessionDir;await h.session.prompt('FREESCOPE_ONLY_HISTORY');await h.flushEvents();await h.dispose();h=undefined;
  assert.match(JSON.stringify(mock.state.calls.at(-1)?.body?.system),/Freescope 任务模式/);
  await service.setFreescope(free,false);
  h=await createHostedSession(db,config,{kind:'chat',businessId:'mode-roundtrip',systemPrompt:'fixture role',policyTaskId:free,provider:'fixture',modelId:'freescope-mock',customTools:[],customToolsOnly:true});
  assert.notEqual(h.sessionDir,enabledDir);await h.session.prompt('STANDARD_ONLY_HISTORY');await h.flushEvents();
  assert.doesNotMatch(JSON.stringify(mock.state.calls.at(-1)?.body),/FREESCOPE_ONLY_HISTORY|Freescope 任务模式/);
 }finally{await h?.dispose();resetPiRuntime();await new Promise<void>(resolve=>mock.server.close(()=>resolve()));}
});

test('derived modeling tasks inherit policy and do not share active work across modes',async()=>{
 await service.setFreescope(free,true,{workers:8,maxActiveSeconds:30});
 const modeling=new ModelingService(db);
 const enabled=await modeling.request({task_id:free,target:'http://fixture.example',trigger:'manual'});
 assert.equal((await readTaskPolicy(db,enabled.task_id)).freescope,true);
 const standard=await modeling.request({task_id:normal,target:'http://fixture.example',trigger:'manual'});
 assert.notEqual(standard.task_id,enabled.task_id);
 assert.equal((await readTaskPolicy(db,standard.task_id)).freescope,false);
});
test('explicit Freescope active budget also pauses continuous tasks',async()=>{
 await db.query("UPDATE tasks SET status='running',paused=false,queued=false,execution_mode='continuous' WHERE id=$1",[free]);
 const supervisor=new EfficiencySupervisor(db),sample=await supervisor.sample(free);
 await supervisor.observe(free,sample);
 await db.query('UPDATE task_efficiency_state SET active_seconds=31 WHERE task_id=$1',[free]);
 assert.equal(await supervisor.pause(free,'active_time_budget',sample),true);
 assert.equal((await db.query('SELECT paused FROM tasks WHERE id=$1',[free])).rows[0].paused,true);
});
