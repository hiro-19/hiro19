import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {TaskEngine} from '../src/domains/tasks/engine.ts';
import {createTask} from '../src/domains/tasks/host.ts';
import {AgentsService} from '../src/domains/agents/service.ts';
import {AssetsService} from '../src/domains/assets/service.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {InterceptService} from '../src/domains/intercept/service.ts';
import {SkillsService} from '../src/domains/skills/service.ts';
import {McpService} from '../src/domains/mcp/service.ts';
import {ConversationsService} from '../src/domains/conversations/service.ts';
import {registerPlatformTools,chatToolsFor} from '../src/domains/tools/platform.ts';
import {runTool,getTool} from '../src/domains/tools/gate.ts';
import {routeRequest} from '../src/api/server.ts';
import {resetPiRuntime} from '../src/pi/session-host.ts';
import {Importer} from '../src/domains/importer/service.ts';
import {TaskArchives} from '../src/domains/tasks/archives.ts';
import {startMockAnthropic} from './fixtures/mock-anthropic.ts';

async function until(fn:()=>Promise<boolean>|boolean,label:string){
 const end=Date.now()+25000;while(Date.now()<end){if(await fn())return;await new Promise(r=>setTimeout(r,40));}assert.fail('timeout: '+label);
}
test('Freescope entrypoints: real Auto/session/engine/tool/HTTP/graph completion in isolated schema',async t=>{
 const base=loadConfig(),schema='vb_free_entries_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:base.database.dsn});
 await admin.query('CREATE SCHEMA '+schema);const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});
 const dir=await mkdtemp(path.join(tmpdir(),'gatyusha-free-entries-'));await mkdir(path.join(dir,'agent'));await mkdir(path.join(dir,'skills'));await writeFile(path.join(dir,'agent/models.json'),'{"providers":{}}');
 const cfg={...base,dataDir:dir,efficiency:{maxModelCalls:200},pi:{...base.pi,agentDir:path.join(dir,'agent'),modelsPath:path.join(dir,'agent/models.json')}};
 let requests=0,spawnInput:Record<string,unknown>={};
 const target=createServer((_req,res)=>{requests++;res.writeHead(200,{'content-type':'application/json'});res.end('{"fixture":"LOCAL_ONLY_PROOF"}');});
 await new Promise<void>(r=>target.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+(target.address() as any).port+'/fixture';
 const mock=await startMockAnthropic(0,{marker:'ENTRY_COMPLETED',tool:body=>{
  const names=((body.tools??[]) as any[]).map(x=>x.name),messages=(body.messages??[]) as any[],used=messages.filter(m=>m.role==='assistant').flatMap(m=>m.content??[]).filter(c=>c.type==='tool_use');
  const did=(name:string)=>used.some(u=>u.name===name);
  if(names.includes('spawn_task'))return did('spawn_task')?undefined:{name:'spawn_task',input:spawnInput};
  if(names.includes('api_model_submit'))return undefined; // fixture implements the real modeler protocol.
  if(names.includes('set_goals')&&!names.includes('add_intent'))return did('set_goals')?undefined:{name:'set_goals',input:{text:'Verify local fixture response'}};
  if(names.includes('prove_goal')){
   if(used.length)return undefined;
   const text=messages.at(-1)?.content?.filter((c:any)=>c.type==='text').map((c:any)=>c.text).join('')??'';
   if(!text.includes('任务探索图概览：\n'))return undefined;
   const overview=JSON.parse(text.split('任务探索图概览：\n')[1].split('\n操作约束：')[0]);
   const fact=overview.recent_facts?.find((f:any)=>f.state==='confirmed');
   if(fact&&!(overview.open_intents?.length||overview.running_intents?.length)){
    if(JSON.stringify(body.system).includes('持续挖掘执行规则'))return {name:'finish_discovery',input:{reason:'Local fixture coverage verified',evidence_ids:[Number(fact.id)],coverage:[{area:'local fixture',outcome:'tested',reason:'HTTP response and recorded observed fact'}]}};
    return {name:'prove_goal',input:{goal_id:Number(overview.goals[0].id),evidence_id:Number(fact.id),reason:'Verified local fixture only'}};
   }
   if(!fact&&!overview.open_intents?.length&&!overview.running_intents?.length&&!overview.done_intents_total)return {name:'add_intent',input:{summary:'Fetch local fixture and record proof',priority:5}};
   return undefined;
  }
  if(names.includes('http_request')){
   if(names.includes('insert_assets')&&!did('insert_assets'))return {name:'insert_assets',input:{assets:[{type:'ip',ip:'127.0.0.1'}]}};
   if(!did('http_request'))return {name:'http_request',input:{url,method:'GET'}};
   if(names.includes('record_fact')&&!did('record_fact'))return {name:'record_fact',input:{summary:'Local fixture response verified',evidence:'LOCAL_ONLY_PROOF from loopback HTTP fixture',confidence:'observed'}};
  }
  return undefined;
 }});
 let engine:TaskEngine|undefined,conversations:ConversationsService|undefined,api:any;
 try{
  await runMigrations(pool);
  const profile=Number((await pool.query("INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default) VALUES('Freescope local fixture','anthropic','mock-1',$1,'fixture',true) RETURNING id",['http://127.0.0.1:'+(mock.server.address() as any).port])).rows[0].id);
  await pool.query("INSERT INTO app_settings(key,value) VALUES('intercept_enabled_tools','[\"http_request\",\"insert_assets\"]') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
  await pool.query("INSERT INTO intercept_rules(name,match_target,match_type,pattern,action,enabled,priority) VALUES('fixture deny','tool_name','regex','^(http_request|insert_assets)$','deny',true,1000)");
  await pool.query("INSERT INTO asset_intercept_rules(kind,pattern,scope_kind,value,enabled) VALUES('exact_ip','127.0.0.1','exact_ip','127.0.0.1',true)");
  const dlq=path.join(dir,'dlq'),agents=new AgentsService(pool,dlq),assets=new AssetsService(pool,dlq),findings=new FindingsService(pool,dlq),intercept=new InterceptService(pool,dlq),skills=new SkillsService(pool,dlq,path.join(dir,'skills')),mcp=new McpService(pool,dlq);
  engine=new TaskEngine(pool,cfg,{agents,assets,findings,intercept,skills,mcp,settingsConsumers:{get:()=>({workers:1,taskConcurrencyEnabled:false,taskConcurrencyLimit:3,trafficCapture:false}),getRebuildCount:()=>0}});
  const runtime=engine,tasks=new TaskService(pool,dlq,id=>void runtime.bootstrap(id),(id,a)=>{if(a==='pause')runtime.pause(id);else if(a==='resume')runtime.resume(id);else runtime.abort(id);});
  const deps={pool,dlqPath:dlq,tasks,graph:runtime.graph,assets,findings,intercept,skills,mcp,taskRuntimeState:(id:number)=>runtime.platformState(id),taskOperation:(id:number)=>runtime.beginTaskOperation(id)};
  registerPlatformTools(deps);conversations=new ConversationsService(pool,cfg,agents,dlq,(key,ctx)=>chatToolsFor(key,ctx,deps));
  const ctx={pool,config:cfg,auth:{verifyToken:async(s:string)=>s==='fixture'},tasks,taskEngine:runtime,conversations,agents,taskChat:{stopTask:async()=>{}}};
  api=createServer((req,res)=>void routeRequest(req,res,ctx as any));await new Promise<void>(r=>api.listen(0,'127.0.0.1',r));
  const apiURL='http://127.0.0.1:'+(api.address() as any).port;
  const call=async(method:string,route:string,body?:unknown)=>{const r=await fetch(apiURL+route,{method,headers:{authorization:'Bearer fixture','content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const value=await r.json() as any;assert.ok(r.ok,JSON.stringify({route,status:r.status,value}));return value;};
  const options={workers:2,maxModelCalls:100};
  const complete=async(id:number,label:string)=>{
   await until(async()=>['done','failed','timeout'].includes(String((await tasks.get(id))?.status)),label+' completed');
   const row=await tasks.get(id);assert.equal(row?.status,'done',JSON.stringify(row));assert.equal(row?.freescope,true);
   const calls=(await pool.query("SELECT policy_mode,is_error,tool_key FROM tool_calls WHERE business_id LIKE $1 AND tool_key='http_request'",['task-'+id+'-%'])).rows;
   assert.ok(calls.some(c=>c.policy_mode==='freescope'&&!c.is_error),label+' real HTTP tool executed');
   assert.ok((await pool.query("SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND state='confirmed'",[id])).rowCount,label+' observed fact persisted');
   return id;
  };
  let first=0;
  await t.test('single-task HTTP/page parameters start real goals/planner/worker and finish',async()=>{
   const r=await call('POST','/api/tasks',{description:'single',goal:'Verify '+url,freescope:true,freescope_options:options,network_mode:'standard'});
   first=await complete(Number(r.id),'single task');
  });
  for(const preset of [false,true])await t.test('Auto native conversation '+(preset?'preset metadata':'natural-language tool fields')+' creates and runs Freescope child',async()=>{
   const description=preset?'auto-preset':'auto-explicit';spawnInput={description,goal:'Verify '+url,...(!preset?{freescope:true,freescope_options:options}:{})};
   const conv=await call('POST','/api/conversations',{agent_key:'auto',...(preset?{freescope:true,freescope_options:options}:{})});
   await call('POST',`/api/conversations/${conv.id}/messages`,{message:'创建本地夹具测试任务，开启 Freescope，并发 2'});
   await until(()=>!conversations!.isRunning(Number(conv.id)),'Auto turn');
   const child=(await pool.query('SELECT id FROM tasks WHERE description=$1 ORDER BY id DESC LIMIT 1',[description])).rows[0];assert.ok(child,'actual Auto spawn');await complete(Number(child.id),description);
   const receipt=(await pool.query("SELECT result FROM tool_calls WHERE business_id=$1 AND tool_key='spawn_task'",['conv-'+conv.id])).rows[0].result;
   assert.equal(receipt.freescope,true);assert.equal(receipt.freescope_options.workers,2);
   const list=await runTool(pool,'list_tasks',{}, {agentKey:'auto',businessKind:'test',businessId:'mode-list'});assert.equal((list.output as any[]).find(r=>r.id===String(child.id)).freescope,true);
   assert.ok(mock.state.calls.some(c=>JSON.stringify(c.body?.system).includes('spawn_task 必须明确传 freescope:true')),'Auto receives current mode forwarding guidance');
  });
  await t.test('parent policy is inherited and explicit false overrides it',async()=>{
   const inherited=await runTool(pool,'spawn_task',{description:'inherited',goal:'Verify '+url,parent_ref:String(first)},{agentKey:'auto',businessKind:'test',businessId:'inherit'});
   assert.equal(inherited.status,'executed');await complete(Number((inherited.output as any).task_id),'parent inherited');
   const off=await runTool(pool,'spawn_task',{description:'explicit-off',goal:'Verify '+url,parent_ref:String(first),freescope:false},{agentKey:'auto',businessKind:'test',businessId:'explicit-off'});
   const id=Number((off.output as any).task_id);assert.equal((await tasks.get(id))?.freescope,false);await tasks.control(id,'pause');
  });
  await t.test('batch POST persists every child policy, launches and completes continuous discovery',async()=>{
   const key=randomUUID(),body={targets:url,timeout_seconds:60,idempotency_key:key,llm_profile_ids:[profile],freescope:true,freescope_options:options,network_mode:'standard'};
   const batch=await call('POST','/api/task-batches',body),detail=await call('GET','/api/task-batches/'+batch.id);
   assert.equal(detail.tasks[0].freescope,true);await complete(Number(detail.tasks[0].id),'batch continuous');
   assert.equal((await call('POST','/api/task-batches',body)).duplicate,true);
   const bad=await fetch(apiURL+'/api/task-batches',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},body:JSON.stringify({...body,freescope:false})});assert.equal(bad.status,400);
  });
  await t.test('template CRUD/read/apply preserves mode plus all budgets and runs',async()=>{
   const template=await call('POST','/api/task-templates',{name:'free template',description:'template',goal:'Verify '+url,freescope:true,freescope_options:{...options,maxTotalTokens:100000}});
   const saved=(await call('GET','/api/task-templates')).templates.find((r:any)=>r.id===template.id);assert.equal(saved.freescope,true);assert.equal(saved.freescope_options.maxTotalTokens,100000);
   const created=await call('POST','/api/tasks',{...saved,network_mode:'standard'});await complete(Number(created.id),'template applied');
  });
  await t.test('standalone pentest conversation starts its owned task in Freescope and finishes',async()=>{
   const conv=await call('POST','/api/conversations',{agent_key:'pentest',freescope:true,freescope_options:options});
   await call('POST',`/api/conversations/${conv.id}/messages`,{message:'Verify local fixture only '+url});await until(()=>!conversations!.isRunning(Number(conv.id)),'pentest turn');
   const owned=(await pool.query('SELECT t.* FROM tasks t JOIN conversations c ON c.task_id=t.id WHERE c.id=$1',[conv.id])).rows[0];assert.equal(owned.freescope,true);assert.equal(owned.status,'done');
   const audit=(await pool.query("SELECT policy_mode,is_error FROM tool_calls WHERE business_id=$1 AND tool_key='http_request'",['conv-'+conv.id])).rows;assert.ok(audit.some(r=>r.policy_mode==='freescope'&&!r.is_error));
   // An explicit next-turn false must not be silently overwritten by the conversation preset.
   await call('POST',`/api/conversations/${conv.id}/messages`,{message:'Verify fixture with standard rules',freescope:false});await until(()=>!conversations!.isRunning(Number(conv.id)),'pentest standard turn');
   assert.equal((await tasks.get(Number(owned.id)))?.freescope,false);
  });
  await t.test('paused existing task enabled via API resumes with fresh mode and finishes',async()=>{
   const c=await pool.connect();let id:number;try{await c.query('BEGIN');const created=await tasks.create({description:'paused mode switch',goal:'Verify '+url,queued:true},c);assert.ok(created.ok);id=Number(created.task.id);await c.query('UPDATE tasks SET paused=true,queued=false WHERE id=$1',[id]);await c.query('COMMIT');}finally{c.release();}
   await call('PUT',`/api/tasks/${id}/freescope`,{freescope:true,freescope_options:options});await call('POST',`/api/tasks/${id}/control`,{action:'resume'});await complete(id,'resumed');
  });
  await t.test('associated modeling API inherits mode and real modeler session completes',async()=>{
   const model=await call('POST','/api/business-models',{target:url,task_id:first});await until(async()=>['done','failed','timeout'].includes(String((await tasks.get(Number(model.task_id)))?.status)),'modeler complete');
   const row=await tasks.get(Number(model.task_id));assert.equal(row?.freescope,true);assert.equal(row?.status,'done',JSON.stringify(row));
   assert.ok(mock.state.calls.some(c=>JSON.stringify(c.body?.system).includes('Freescope 任务模式')&&(c.body?.tools as any[]??[]).some(t=>t.name==='api_model_submit')));
  });
  await t.test('legacy task factory preserves mode and bootstraps through the same engine',async()=>{
   const id=await createTask(pool,{name:'legacy fixture',goal:'Verify '+url,freescope:true,freescope_options:options});await runtime.bootstrap(id);await complete(id,'legacy create');
  });
  await t.test('standalone modeling API honors explicit mode without a source task',async()=>{
   const model=await call('POST','/api/business-models',{target:url+'?standalone=1',freescope:true,freescope_options:options});
   await until(async()=>['done','failed'].includes(String((await tasks.get(Number(model.task_id)))?.status)),'standalone modeler');
   assert.equal((await tasks.get(Number(model.task_id)))?.freescope,true);assert.equal((await tasks.get(Number(model.task_id)))?.status,'done');
  });
  await t.test('imported task and Auto conversation preserve mode, resume and run through native engines',async()=>{
   const sourceSchema=schema+'_source';await admin.query('CREATE SCHEMA '+sourceSchema);const source=new Pool({connectionString:base.database.dsn,options:'-c search_path='+sourceSchema});
   try{
    await runMigrations(source);
    const id=await createTask(source,{name:'import fixture',goal:'Verify '+url,freescope:true,freescope_options:options});
    await source.query('UPDATE tasks SET paused=true WHERE id=$1',[id]);
    await source.query("INSERT INTO conversations(agent_key,title,freescope,freescope_options) VALUES('auto','imported preset',true,$1::jsonb)",[JSON.stringify(options)]);
    const imported=await new Importer(pool).importAll(source,'free-entry-import');
    const mappings=(await pool.query('SELECT table_name,dst_id FROM import_id_map WHERE batch_id=$1',[imported.batchId])).rows;
    const task=Number(mappings.find(m=>m.table_name==='tasks').dst_id),conv=Number(mappings.find(m=>m.table_name==='conversations').dst_id);
    assert.equal((await tasks.get(task))?.freescope,true);await tasks.control(task,'resume');await complete(task,'import resumed');
    spawnInput={description:'imported-auto-child',goal:'Verify '+url};
    await call('POST',`/api/conversations/${conv}/messages`,{message:'按本对话预设创建本地测试任务'});await until(()=>!conversations!.isRunning(conv),'imported Auto');
    const child=Number((await pool.query("SELECT id FROM tasks WHERE description='imported-auto-child' ORDER BY id DESC LIMIT 1")).rows[0].id);await complete(child,'imported Auto child');
   }finally{await source.end();await admin.query('DROP SCHEMA '+sourceSchema+' CASCADE');}
  });
  await t.test('cold archive and restore retain Freescope mode and budgets',async()=>{
   await until(()=>!runtime.isRunning(first),'native task drained before archive');
   const archives=new TaskArchives(pool,dir,{isTaskRunning:()=>false,abortTask:()=>{},drainSide:async()=>{}});
   const queued=await archives.queue(first);await archives.runOne();assert.equal((await archives.get(Number(queued.id)))?.state,'ready');
   await archives.queueRestore(Number(queued.id));await archives.runOne();
   const restored=await tasks.get(first);assert.equal(restored?.freescope,true);assert.equal((restored?.freescope_options as any).workers,2);
  });
  await t.test('invalid policy is rejected before launch and ordinary tasks default off',async()=>{
   const count=Number((await pool.query('SELECT count(*) n FROM tasks')).rows[0].n);
   for(const body of [{freescope:'true'},{freescope:true,freescope_options:{workers:40}}]){
    const r=await fetch(apiURL+'/api/conversations',{method:'POST',headers:{authorization:'Bearer fixture','content-type':'application/json'},body:JSON.stringify({agent_key:'pentest',...body})});assert.equal(r.status,400);
   }
   assert.equal(Number((await pool.query('SELECT count(*) n FROM tasks')).rows[0].n),count);
   assert.ok((getTool('spawn_task')?.schema?.properties as any).freescope);
  });
  assert.ok(requests>=9,'real loopback HTTP requests were made');
 }finally{
  await conversations?.shutdown();await engine?.shutdown();resetPiRuntime();
  if(api){api.closeAllConnections();await new Promise<void>(r=>api.close(()=>r()));}
  target.closeAllConnections();await new Promise<void>(r=>target.close(()=>r()));mock.server.closeAllConnections();await new Promise<void>(r=>mock.server.close(()=>r()));
  await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});
 }
});
