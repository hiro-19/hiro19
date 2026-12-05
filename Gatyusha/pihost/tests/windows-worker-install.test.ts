import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {WindowsService} from '../src/domains/windows/service.ts';
import {registerWindowsTools} from '../src/domains/windows/tools.ts';
import {getTool} from '../src/domains/tools/gate.ts';

test('worker completes a GUI installation through its normal lease; opening a wizard cannot count as installed',{timeout:60000},async()=>{
 const schema='windows_worker_install_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:loadConfig().database.dsn}),dir=await mkdtemp('/tmp/windows-worker-install-');let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema});await runMigrations(db);
  const w=new WindowsService(db,dir);registerWindowsTools(w);const pair=await w.claim((await w.enrollment()).code,'worker installer');const epoch=(await w.connect(pair.token,{instance_id:randomUUID(),protocol_version:1,identity:'fixture'})).epoch;
  await w.heartbeat(pair.token,{epoch,descriptor:{identity:'fixture',boot_id:'boot',desktop:{id:'2:user',interactive:true,locked:false,bounds:{x:0,y:0,width:1000,height:800}},capabilities:{desktop:{state:'supported'},administrator:{state:'supported'},installer_completion:{state:'supported'}}}});
  const device=(await w.devices())[0],x=(await db.query("INSERT INTO explorations(goal) VALUES('worker GUI installation') RETURNING id")).rows[0].id;
  const taskId=Number((await db.query("INSERT INTO tasks(name,goal,exploration_id,status,queued) VALUES('worker install','install fixture',$1,'created',true) RETURNING id",[x])).rows[0].id);
  const intentId=Number((await db.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','install') RETURNING id",[taskId,x])).rows[0].id);
  const pkg=await w.putPackage('installer.exe',Buffer.from('MZtest installer'));await w.attachTask(taskId,pkg.id,device.id);await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[taskId]);
  const scope={taskId,intentId,actorKey:`worker:${taskId}:${intentId}:fixture`,generation:'run'},ctx={taskId,intentId,workerName:'fixture',runId:'run',agentKey:'worker',businessKind:'worker',businessId:'owned'};
  const payload=(op:any,extra:any)=>({...op.payload,...extra,operation_id:op.operation_id,ok:true});
  async function next(){for(let i=0;i<100;i++){const op=await w.pull(pair.token,epoch);if(op)return op;await new Promise(r=>setTimeout(r,5));}throw Error('no queued operation');}
  await w.acquire(scope);const start=await next();await w.authorize(pair.token,start.operation_id);await w.ack(pair.token,start.operation_id,payload(start,{}));
  const install=w.command(scope,'package.install',{mode:'interactive'},'open');const opened=await next();await w.authorize(pair.token,opened.operation_id);await w.ack(pair.token,opened.operation_id,payload(opened,{installed:false,state:'installer_open',installer_pending:true}));await install;
  await getTool('windows_plan')!.execute({action:'set',items:[{key:'install',title:'Complete the actual installation',evidence_kinds:['package.install']}]},ctx);
  const falseEvidence:any=await getTool('windows_plan')!.execute({action:'update',key:'install',status:'executed',operation_ids:[opened.operation_id]},ctx);assert.equal(falseEvidence.error,'INVALID_EVIDENCE');
  const incomplete=w.command(scope,'package.complete',{keys:['new-app']},'incomplete');const incompleteOp=await next();assert.equal(incompleteOp.actor_type,'worker');await w.authorize(pair.token,incompleteOp.operation_id);await w.ack(pair.token,incompleteOp.operation_id,payload(incompleteOp,{installed:false,resources:[]}));const rejected=await incomplete;assert.equal(rejected.state,'failed');assert.equal(rejected.error,'INSTALLATION_NOT_VERIFIED');
  const forged=w.command(scope,'package.complete',{keys:['new-app']},'forged-source');const forgedOp=await next();await w.authorize(pair.token,forgedOp.operation_id);await w.ack(pair.token,forgedOp.operation_id,payload(forgedOp,{installed:true,installation_source_operation_id:randomUUID(),entry:'C:\\owned\\App.exe',entry_sha256:'a'.repeat(64),resources:[{created_by_task:true,confirmed_by_worker:true}]}));assert.equal((await forged).state,'failed','completion must refer to a real worker installation in this environment');
  const completed=getTool('windows_package')!.execute({action:'complete',keys:['new-app'],entry:'C:\\owned\\App.exe'},{...ctx,nativeToolCallId:'finish-install'});const completion=await next();assert.equal(completion.kind,'package.complete');assert.equal(completion.actor_type,'worker');assert.equal(completion.payload.keys[0],'new-app');await w.authorize(pair.token,completion.operation_id);
  await w.ack(pair.token,completion.operation_id,payload(completion,{installed:true,installation_source_operation_id:opened.operation_id,entry:'C:\\owned\\App.exe',entry_sha256:'a'.repeat(64),resources:[{key:'new-app',created_by_task:true,confirmed_by_worker:true}],installer_pending:false}));assert.equal((await completed as any).state,'succeeded');
  const evidence:any=await getTool('windows_plan')!.execute({action:'update',key:'install',status:'executed',operation_ids:[completion.operation_id]},ctx);assert.equal(evidence.ok,true);assert.equal(evidence.items[0].evidence_refs[0].kind,'package.install');
  await db.query('UPDATE tasks SET paused=true WHERE id=$1',[taskId]);await assert.rejects(()=>w.command(scope,'package.complete',{keys:['new-app']},'paused'),(e:any)=>e.code==='TASK_NOT_ACTIVE');
  const h=(await db.query('SELECT * FROM windows_handoffs WHERE task_id=$1',[taskId])).rows;assert.equal(h.length,0,'worker completion must never impersonate a human handoff');
 }finally{await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
