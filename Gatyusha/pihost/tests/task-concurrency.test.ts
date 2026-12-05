import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {TaskEngine} from '../src/domains/tasks/engine.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {AgentsService} from '../src/domains/agents/service.ts';
import {AssetsService} from '../src/domains/assets/service.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {InterceptService} from '../src/domains/intercept/service.ts';
import {SettingsService} from '../src/domains/settings/service.ts';
import {SettingsConsumers} from '../src/domains/settings/consumers.ts';
import {AuthService} from '../src/auth/service.ts';
import {routeRequest} from '../src/api/server.ts';

test('authenticated settings control admission above three, preserve running work on reduction and restore the default',async()=>{
 const base=loadConfig();assert.match(new URL(base.database.dsn).pathname,/test/i);
 const schema='task_concurrency_'+Date.now(),admin=new Pool({connectionString:base.database.dsn});await admin.query('CREATE SCHEMA '+schema);
 const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});
 const dir=await mkdtemp(path.join(tmpdir(),'gatyusha-task-capacity-')),config={...base,dataDir:dir},dlq=path.join(dir,'dlq');
 let engine:TaskEngine|undefined,server:ReturnType<typeof createServer>|undefined;
 const until=async(check:()=>boolean|Promise<boolean>)=>{const end=Date.now()+6000;while(Date.now()<end){if(await check())return;await new Promise(r=>setTimeout(r,10));}assert.fail('capacity change did not reach admission');};
 try{
  await runMigrations(pool);const settings=new SettingsService(pool,dlq),consumers=new SettingsConsumers(pool,settings,dlq);await consumers.load();
  const auth=new AuthService(pool,path.join(dir,'jwt.key')),login=await auth.init('isolated-capacity-test-password');assert.equal(login.ok,true);if(!login.ok)throw Error('fixture init failed');
  engine=new TaskEngine(pool,config,{agents:new AgentsService(pool,dlq),assets:new AssetsService(pool,dlq),findings:new FindingsService(pool,dlq),intercept:new InterceptService(pool,dlq),settingsConsumers:consumers});
  // Exercise real HTTP settings, admission, queue and leases without target or model traffic.
  (engine as any).ready=async()=>true;(engine as any).startDeadlineCoordinator=()=>{};(engine as any).startCodeIntel=()=>{};
  (engine as any).supervise=async(run:any)=>{await pool.query("UPDATE tasks SET status='running',queued=false,first_run_at=COALESCE(first_run_at,now()) WHERE id=$1",[run.taskId]);await new Promise<void>(r=>{if(run.abort.signal.aborted)r();else run.abort.signal.addEventListener('abort',()=>r(),{once:true});});};
  const tasks=new TaskService(pool,dlq,()=>{}),ids:number[]=[];
  for(let i=0;i<7;i++){const t=await tasks.create({name:'capacity fixture '+i,queued:true});assert.ok(t.ok);ids.push(Number(t.task.id));}
  await engine.pumpQueue();await until(()=>engine!.slots.size===3);
  server=createServer((req,res)=>void routeRequest(req,res,{pool,config,auth,settings,settingsConsumers:consumers,taskEngine:engine} as any));
  await new Promise<void>(r=>server!.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+(server.address() as any).port+'/api/settings';
  const put=async(body:unknown,authorized=true)=>{const response=await fetch(url,{method:'PUT',headers:{'content-type':'application/json',...(authorized?{authorization:'Bearer '+login.token}:{})},body:JSON.stringify(body)});return {status:response.status,body:await response.json()};};
  assert.equal((await put({task_concurrency_enabled:true,task_concurrency_limit:6},false)).status,401);
  for(const invalid of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1,true,'bad']){
   assert.equal((await put({task_concurrency_enabled:true,task_concurrency_limit:invalid})).status,400);
   assert.equal((await settings.payload()).task_concurrency_enabled,false,'invalid input must not partially enable the setting');
  }
  const raised=await put({task_concurrency_enabled:true,task_concurrency_limit:6});assert.equal(raised.status,200);assert.equal(raised.body.task_concurrency_limit,6);
  await until(()=>engine!.slots.size===6&&ids.slice(0,6).every(id=>engine!.isRunning(id)));assert.equal(engine.isRunning(ids[6]!),false);
  const restored=new SettingsConsumers(pool,settings,dlq);assert.equal((await restored.load()).taskConcurrencyLimit,6,'higher values survive reload');
  const wrap=await engine.acquireTaskSession(ids[0]!,new AbortController().signal);
  assert.equal((await put({task_concurrency_limit:2})).status,200);assert.equal(engine.slots.size,6);assert.ok(ids.slice(0,6).every(id=>engine!.isRunning(id)),'no running task is interrupted');
  const finish=async(id:number)=>{await pool.query("UPDATE tasks SET status='done',queued=false WHERE id=$1",[id]);engine!.abort(id);await engine!.drain(id);await engine!.pumpQueue();};
  await finish(ids[0]!);assert.equal(engine.slots.size,6,'wrap-up shares its task lease');wrap();
  for(const id of ids.slice(1,4))await finish(id);assert.equal(engine.slots.size,2);assert.equal(engine.isRunning(ids[6]!),false,'wait while at the reduced limit');
  await finish(ids[4]!);await until(()=>engine!.isRunning(ids[6]!));assert.equal(engine.slots.size,2);
  const disabled=await put({task_concurrency_enabled:false});assert.equal(disabled.status,200);assert.equal(engine.slots.capacity,3);
  const a=await tasks.create({name:'default third',queued:true}),b=await tasks.create({name:'default fourth',queued:true});assert.ok(a.ok&&b.ok);
  await engine.pumpQueue();await until(()=>engine!.isRunning(Number(a.task.id)));assert.equal(engine.isRunning(Number(b.task.id)),false);assert.equal(engine.slots.size,3);
  const chat=await tasks.create({name:'independent pentest conversation',queued:true});assert.ok(chat.ok);
  const chatId=Number(chat.task.id);await pool.query("UPDATE tasks SET queue_mode='pentest_chat',status='running' WHERE id=$1",[chatId]);
  let chatEntered=false;const chatLease=engine.acquireConversationTask(chatId,new AbortController().signal).then(release=>{chatEntered=true;return release;});
  await new Promise(r=>setTimeout(r,20));assert.equal(chatEntered,false,'chat uses the same occupied primary slots');
  assert.equal((await put({task_concurrency_enabled:true,task_concurrency_limit:4})).status,200);
  const releaseChat=await chatLease;assert.equal(engine.slots.size,4);assert.equal(engine.isRunning(Number(b.task.id)),false);
  const chatTurn=await engine.acquireTaskSession(chatId,new AbortController().signal);releaseChat();assert.equal(engine.slots.size,4,'chat turn and wrap-up count once');
  chatTurn();await until(()=>engine!.isRunning(Number(b.task.id)));assert.equal(engine.slots.size,4);
 }finally{server?.closeAllConnections();if(server)await new Promise<void>(r=>server!.close(()=>r()));await engine?.shutdown();await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
