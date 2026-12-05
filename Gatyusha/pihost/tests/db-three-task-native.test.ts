import assert from 'node:assert/strict';import {test} from 'node:test';import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';import path from 'node:path';import {tmpdir} from 'node:os';import {createServer} from 'node:http';import {Pool} from 'pg';import {loadConfig} from '../src/config.ts';import {runMigrations} from '../src/db/migrate.ts';import {TaskService} from '../src/domains/tasks/service.ts';import {TaskEngine} from '../src/domains/tasks/engine.ts';import {AgentsService} from '../src/domains/agents/service.ts';import {SkillsService} from '../src/domains/skills/service.ts';import {McpService} from '../src/domains/mcp/service.ts';import {AssetsService} from '../src/domains/assets/service.ts';import {FindingsService} from '../src/domains/findings/service.ts';import {InterceptService} from '../src/domains/intercept/service.ts';import {registerPlatformTools,chatToolsFor} from '../src/domains/tools/platform.ts';import {createHostedSession,resetPiRuntime,type HostedSession} from '../src/pi/session-host.ts';import {startMockAnthropic} from './fixtures/mock-anthropic.ts';
import {LlmService} from '../src/domains/llm/service.ts';
test('three real TaskEngines worker groups survive control faults and never replay completed HTTP effects after audit failure',async()=>{
 const base=loadConfig(),schema='db_three_native_'+process.pid+'_'+Date.now(),dir=await mkdtemp(path.join(tmpdir(),'gatyusha-three-db-')),admin=new Pool({connectionString:base.database.dsn});
 await admin.query('CREATE SCHEMA '+schema);const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});
 let effects=0,auditFaults=0,controlFaults=0,completionFaults=0,armed=false;const raw=pool.query.bind(pool);
 const endpoint=createServer((_req,res)=>{effects++;setTimeout(()=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({receipt:effects}));},200);});
 const mock=await startMockAnthropic(0,{marker:'DONE',delayMs:20,tool:body=>{
  const tools=(body.tools as any[]??[]).map(t=>t.name),messages=body.messages as any[]??[],used=messages.flatMap(m=>m.content??[]).filter(c=>c.type==='tool_use');
  if(tools.includes('http_request')&&!used.length)return {name:'http_request',input:{url:'http://127.0.0.1:'+(endpoint.address() as any).port+'/effect',method:'GET'}};
  return undefined;
 }});
 let engine:TaskEngine|undefined;
 try{
  await runMigrations(pool);await mkdir(path.join(dir,'agent'));const config={...base,dataDir:dir,storage:{enabled:false},pi:{...base.pi,agentDir:path.join(dir,'agent'),modelsPath:path.join(dir,'agent/models.json')}};
  await writeFile(config.pi.modelsPath,'{"providers":{}}');await new Promise<void>(r=>endpoint.listen(0,'127.0.0.1',r));
  await raw("INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default) VALUES('three-task-fixture','anthropic','mock-1',$1,'fixture',true)",['http://127.0.0.1:'+(mock.server.address() as any).port]);
  await raw("UPDATE agents SET enabled=false WHERE key='modeler'");
  const runtime=await new LlmService(pool,path.join(dir,'dlq'),config.pi.modelsPath).compileToPiRuntime();if('error'in runtime)throw Error(runtime.error);config.pi.provider=runtime.provider;config.pi.modelId=runtime.modelId;resetPiRuntime();
  const dlq=path.join(dir,'dlq'),agents=new AgentsService(pool,dlq),assets=new AssetsService(pool,dlq),findings=new FindingsService(pool,dlq),intercept=new InterceptService(pool,dlq);
  engine=new TaskEngine(pool,config,{agents,assets,findings,intercept,settingsConsumers:{get:()=>({workers:3,taskConcurrencyEnabled:true,taskConcurrencyLimit:3,trafficCapture:false}),getRebuildCount:()=>0}});
  const tasks=new TaskService(pool,dlq,()=>{}),ids:number[]=[];
  for(let i=0;i<3;i++){
   const result=await tasks.create({name:'isolated concurrent '+i,goal:'controlled loopback fixture',queued:true});assert.ok(result.ok);const id=Number(result.task.id);ids.push(id);
   await engine.graph.ensure(id);await engine.graph.addGoal(id,{text:'controlled independent checks'});
   for(let j=0;j<3;j++)await engine.graph.addIntent(id,{summary:'controlled effect '+j+' for '+id,test_key:'fixture-'+id+'-'+j,hypothesis:'one fixture response',stop_condition:'one response'});
  }
  pool.query=((sql:any,...args:any[])=>{
   const text=String(sql);
   if(armed&&text.startsWith('UPDATE tool_calls SET result')&&auditFaults<3){auditFaults++;return Promise.reject(Object.assign(new Error('injected audit lock timeout'),{code:'55P03'}));}
   if(armed&&text.startsWith("UPDATE exploration_nodes n SET state='done'")&&completionFaults<3){completionFaults++;return Promise.reject(Object.assign(new Error('completion write lock timeout'),{code:'55P03'}));}
   if(armed&&text.startsWith('SELECT status,paused FROM tasks')&&controlFaults<3){controlFaults++;return Promise.reject(Object.assign(new Error('timeout exceeded when trying to connect'),{code:'08006'}));}
   return (raw as any)(sql,...args);
  }) as any;
  armed=true;await Promise.all(ids.map(id=>engine!.bootstrap(id)));
  const until=Date.now()+45000;let done=0;
  while(Date.now()<until){done=Number((await raw("SELECT count(*) FROM exploration_nodes WHERE task_id=ANY($1::bigint[]) AND kind='intent' AND state='done'",[ids])).rows[0].count);if(done===9)break;await new Promise(r=>setTimeout(r,100));}
  assert.equal(done,9);assert.equal(effects,9,'no target effect replay');assert.equal(auditFaults,3);assert.equal(controlFaults,3);assert.equal(completionFaults,3);
  assert.equal(Number((await raw("SELECT count(*) FROM tasks WHERE id=ANY($1::bigint[]) AND status='failed'",[ids])).rows[0].count),0);
  console.log(JSON.stringify({tasks:3,workersPerTask:3,completedIntents:done,networkEffects:effects,injectedControlFaults:controlFaults,injectedCompletionFaults:completionFaults,injectedPostEffectAuditFaults:auditFaults}));
 }finally{armed=false;await engine?.shutdown();resetPiRuntime();endpoint.closeAllConnections();await new Promise<void>(r=>endpoint.close(()=>r()));mock.server.closeAllConnections();await new Promise<void>(r=>mock.server.close(()=>r()));await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
