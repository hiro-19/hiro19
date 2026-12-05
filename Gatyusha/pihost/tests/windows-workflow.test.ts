import {test} from 'node:test';import assert from 'node:assert/strict';import {Pool}from'pg';import {randomUUID}from'node:crypto';
import {mkdtemp,rm}from'node:fs/promises';import {loadConfig}from'../src/config.ts';import {runMigrations}from'../src/db/migrate.ts';
import {DesktopQueue}from'../src/domains/windows/desktop-queue.ts';import {WindowsError}from'../src/domains/windows/contracts.ts';
import {executionDiagnostics}from'../src/domains/windows/execution-diagnostics.ts';import {launchInstallationCandidate}from'../src/domains/windows/installation-handoff.ts';
import {WindowsService}from'../src/domains/windows/service.ts';import {registerWindowsTools}from'../src/domains/windows/tools.ts';import {getTool}from'../src/domains/tools/gate.ts';

test('desktop wait is FIFO, bounded, cancellable, and cannot bypass a held lease',async()=>{
 const q=new DesktopQueue(),order:number[]=[];let busy=true;const ctl=new AbortController();
 const first=q.acquire(1,async()=>{if(busy)throw new WindowsError('DESKTOP_BUSY','busy');order.push(1);return {ok:true};},undefined,1000);
 const cancelled=q.acquire(1,async()=>{order.push(99);return {};},ctl.signal,1000);ctl.abort();await assert.rejects(cancelled);
 const second=q.acquire(1,async()=>{order.push(2);return {};},undefined,1000);busy=false;await first;await second;assert.deepEqual(order,[1,2]);
 const waiting=await q.acquire(1,async()=>{throw new WindowsError('DESKTOP_BUSY','unknown receipt');},undefined,0);assert.equal(waiting.state,'waiting');assert.equal(waiting.ok,true);
 await assert.rejects(()=>q.acquire(1,async()=>{throw new WindowsError('TASK_PAUSED','paused');}),e=>(e as WindowsError).code==='TASK_PAUSED');
});
test('PowerShell errors are decoded without claiming that a zero exit code passed the checks',()=>{
 const raw='#< CLIXML\r\n<Objs><S S="Error">文件被占用_x000D__x000A_</S><S S="Error">FullyQualifiedErrorId : IO &lt;read&gt;_x000D__x000A_</S></Objs>';
 const d=executionDiagnostics({ok:true,exit_code:0,stderr:raw});assert.equal(d.has_error_records,true);assert.equal(d.diagnostic_status,'partial');assert.match(d.stderr_text,/文件被占用\r\n/);assert.match(d.stderr_text,/IO <read>/);assert.equal(d.checks_succeeded,null);
 assert.equal(executionDiagnostics({ok:true,exit_code:0,stderr:'warning only'}).has_error_records,false);
 assert.equal(executionDiagnostics({ok:false,reason:'UNKNOWN_OUTCOME'}).diagnostic_status,'unknown');
 assert.equal(executionDiagnostics({ok:true,exit_code:0,stderr:'<S S="Error">_x0000__xD800_</S>'}).stderr_text,'\\u0000\\ud800');
 assert.equal(executionDiagnostics({ok:false,exit_code:1,stderr:''}).diagnostic_status,'failed');assert.equal(raw.includes('_x000D_'),true);
});
test('automatic registration selects only an unambiguous application candidate',()=>{
 const a={key:'new-app',location:'"C:\\Apps\\Example\\1.0"',display_icon:'"C:\\Apps\\Example\\App.exe",0'};
 assert.equal(launchInstallationCandidate([a],'c:\\apps\\example\\App.exe')?.key,'new-app');
 assert.equal(launchInstallationCandidate([a],'C:\\Windows\\System32\\cmd.exe'),undefined);
 assert.equal(launchInstallationCandidate([a,a],'C:\\Apps\\Example\\App.exe'),undefined);
 assert.equal(launchInstallationCandidate([a])?.entry,'C:\\Apps\\Example\\App.exe');
 assert.equal(launchInstallationCandidate([a],'C:\\Apps\\Example\\1.0\\..\\..\\other.exe'),undefined);
});
test('cross-worker installation completion, receipt validation and atomic plan updates',{timeout:180000},async t=>{
 const dsn=loadConfig().database.dsn,admin=new Pool({connectionString:dsn}),schema='windows_workflow_'+Date.now(),dir=await mkdtemp('/tmp/windows-workflow-');let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=new Pool({connectionString:dsn,options:'-c search_path='+schema});await runMigrations(db);
  const w=new WindowsService(db,dir);registerWindowsTools(w);const pair=await w.claim((await w.enrollment()).code,'flow fixture'),epoch=(await w.connect(pair.token,{instance_id:randomUUID(),protocol_version:1,identity:'flow'})).epoch;
  await w.heartbeat(pair.token,{epoch,descriptor:{identity:'flow',boot_id:'boot',desktop:{id:'desk',interactive:true,locked:false,bounds:{x:0,y:0,width:1000,height:800}},capabilities:{desktop:{state:'supported'},administrator:{state:'supported'},installer_completion:{state:'supported'}}}});
  const device=(await w.devices())[0],x=(await db.query("INSERT INTO explorations(goal) VALUES('flow') RETURNING id")).rows[0].id;
  const taskId=Number((await db.query("INSERT INTO tasks(name,goal,exploration_id,status,queued) VALUES('flow','flow',$1,'created',true) RETURNING id",[x])).rows[0].id);
  const intents=(await db.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','installer'),($1,$2,'intent','running','continuation') RETURNING id",[taskId,x])).rows;
  const first=Number(intents[0].id),second=Number(intents[1].id),scope=(id:number)=>({taskId,intentId:id,actorKey:`worker:${taskId}:${id}:flow`,generation:'run'});
  const ctx=(id:number,key=randomUUID())=>({taskId,intentId:id,workerName:'flow',runId:'run',agentKey:'worker',businessKind:'worker',businessId:'flow',nativeToolCallId:key});
  const pkg=await w.putPackage('setup.exe',Buffer.from('MZ fixture'));await w.attachTask(taskId,pkg.id,device.id);await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[taskId]);
  async function next(){for(let i=0;i<200;i++){const op=await w.pull(pair.token,epoch);if(op)return op;await new Promise(r=>setTimeout(r,10));}throw Error('no operation');}
  const receipt=(op:any,extra:any={})=>({...op.payload,...extra,operation_id:op.operation_id,ok:true});
  const env=(await w.acquire(scope(first))).environment_id;const start=await next();await w.authorize(pair.token,start.operation_id);await w.ack(pair.token,start.operation_id,receipt(start));
  const install=w.command(scope(first),'package.install',{mode:'interactive'},'install');const source=await next();await w.authorize(pair.token,source.operation_id);
  const entry='C:\\Apps\\Example\\App.exe',candidate={key:'new-app',location:'C:\\Apps\\Example',display_icon:entry,name:'Example'};
  await w.ack(pair.token,source.operation_id,receipt(source,{installed:false,installer_pending:true,installation_candidates:[candidate]}));await install;
  const release=await w.release(scope(first));assert.equal(release.installation_handoff?.installer_pending,true);await w.acquire(scope(second));
  await t.test('an obsolete generation cannot release the current lease',async()=>{
   const result=await w.release({...scope(second),generation:'old'});assert.equal(result.released,false);assert.equal((await db!.query('SELECT actor_key FROM windows_desktop_leases WHERE environment_id=$1',[env])).rows[0].actor_key,scope(second).actorKey);
  });
  await t.test('ambiguous candidates and failed source verification never launch a process',async()=>{
   const before=Number((await db!.query("SELECT count(*) FROM windows_operations WHERE task_id=$1 AND kind='process'",[taskId])).rows[0].count);
   const bad:any=await getTool('windows_process')!.execute({action:'launch',path:'C:\\Windows\\System32\\cmd.exe'},ctx(second));assert.equal(bad.error,'INSTALLATION_REVIEW_REQUIRED');
   const pending=getTool('windows_process')!.execute({action:'launch',path:entry},ctx(second));const complete=await next();assert.equal(complete.kind,'package.complete');await w.authorize(pair.token,complete.operation_id);
   await w.ack(pair.token,complete.operation_id,{...receipt(complete),ok:false,reason:'INSTALLATION_PROVENANCE_UNVERIFIED'});const failed:any=await pending;assert.equal(failed.state,'failed');
   assert.equal(Number((await db!.query("SELECT count(*) FROM windows_operations WHERE task_id=$1 AND kind='process'",[taskId])).rows[0].count),before);
  });
  await t.test('launch first completes the original installer under the next worker lease',async()=>{
   const pending=getTool('windows_process')!.execute({action:'launch',path:entry},ctx(second));const complete=await next();assert.equal(complete.kind,'package.complete');assert.equal(complete.payload.entry,entry);await w.authorize(pair.token,complete.operation_id);
   await w.ack(pair.token,complete.operation_id,receipt(complete,{installed:true,installer_pending:false,installation_source_operation_id:source.operation_id,entry,entry_sha256:'a'.repeat(64),resources:[{created_by_task:true,confirmed_by_worker:true,key:'new-app'}]}));
   const launch=await next();assert.equal(launch.kind,'process');await w.authorize(pair.token,launch.operation_id);await w.ack(pair.token,launch.operation_id,receipt(launch,{pid:123}));const result:any=await pending;assert.equal(result.ok,true);assert.equal(result.installation_completion.operation_id,complete.operation_id);
  });
  await t.test('late execution receipt exposes diagnostics without changing the raw signed result',async()=>{
   const raw='#< CLIXML\r\n<Objs><S S="Error">file locked_x000D__x000A_</S></Objs>';
   const pending=w.command(scope(second),'exec',{command:'diagnostic fixture'},'diagnostics');const op=await next();await w.authorize(pair.token,op.operation_id);await w.ack(pair.token,op.operation_id,receipt(op,{exit_code:0,stderr:raw}));
   const result=await pending;assert.equal(result.diagnostics?.has_error_records,true);assert.equal(result.diagnostics?.diagnostic_status,'partial');assert.equal(result.result.stderr,raw);
   const queried:any=await getTool('windows_operation')!.execute({operation_id:op.operation_id},ctx(second));assert.equal(queried.operation.diagnostics.stderr_text,'file locked\r\n');
   assert.equal((await db!.query('SELECT result FROM windows_operations WHERE id=$1',[op.operation_id])).rows[0].result.stderr,raw);
  });
  await t.test('batch plan update validates ownership and rolls back all changes on an invalid receipt',async()=>{
   const exec=w.command(scope(second),'exec',{command:'fixture'},'evidence');const op=await next();await w.authorize(pair.token,op.operation_id);await w.ack(pair.token,op.operation_id,receipt(op,{exit_code:0}));await exec;
   const tool=getTool('windows_plan')!;await tool.execute({action:'set',items:[{key:'one',title:'one',evidence_kinds:['exec']},{key:'two',title:'two',evidence_kinds:['exec']}]},ctx(second));
   const invalid:any=await tool.execute({action:'update',items:[{key:'one',status:'executed',operation_ids:[op.operation_id]},{key:'two',status:'executed',operation_ids:[source.operation_id]}]},ctx(second));assert.equal(invalid.error,'INVALID_EVIDENCE');assert.equal(invalid.details.key,'two');
   assert.deepEqual((await db!.query('SELECT DISTINCT status FROM windows_test_items WHERE task_id=$1',[taskId])).rows,[{status:'pending'}]);
   const valid:any=await tool.execute({action:'set',items:[{key:'one',title:'one',evidence_kinds:['exec'],status:'executed',operation_ids:[op.operation_id]}]},ctx(second));assert.equal(valid.items.find((i:any)=>i.key==='one').status,'executed');
   const missing:any=await tool.execute({action:'update',key:'two',status:'executed',operation_ids:[]},ctx(second));assert.equal(missing.details.key,'two');assert.deepEqual(missing.details.missing_kinds,['exec']);assert.equal(missing.details.batch_rolled_back,true);
  });
  await t.test('action tools acquire automatically and status never grants a lease',async()=>{
   await w.release(scope(second));const status:any=await getTool('windows_session')!.execute({action:'status'},ctx(second));assert.equal(status.desktop_control.held_by_this_worker,false);
   const action=getTool('windows_exec')!.execute({command:'read-only fixture',timeout_ms:120000},ctx(second));const op=await next();await w.authorize(pair.token,op.operation_id);await w.ack(pair.token,op.operation_id,receipt(op,{exit_code:0}));assert.equal((await action as any).state,'succeeded');
   assert.equal((await w.workerControl(scope(second))).held_by_this_worker,true);
   const controller=new AbortController();controller.abort();
   await assert.rejects(()=>w.acquire({...scope(second),signal:controller.signal}));
  });
 }finally{await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
