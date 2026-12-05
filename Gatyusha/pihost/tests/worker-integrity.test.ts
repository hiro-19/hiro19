import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {generalTools} from '../src/domains/tools/general.ts';
import {taskActions} from '../src/domains/tasks/action-pause.ts';
import {markWorkerBudgetBlocked,workerCompletion} from '../src/domains/tasks/worker-completion.ts';

test('background Bash drains before takeover; exhausted settlement blocks without losing evidence or consuming retries',{timeout:60000},async()=>{
 const dsn=loadConfig().database.dsn,schema='worker_integrity_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn}),dir=await mkdtemp('/tmp/worker-integrity-');let pool:Pool|undefined,session:Awaited<ReturnType<typeof generalTools>>|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const e=(await pool.query("INSERT INTO explorations(goal) VALUES('owned fixture') RETURNING id")).rows[0].id;
  const taskId=Number((await pool.query("INSERT INTO tasks(name,goal,status,exploration_id) VALUES('owned fixture','local','running',$1) RETURNING id",[e])).rows[0].id);
  const intentId=Number((await pool.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,state,attempts,payload) VALUES($1,$2,'intent','owned','running',1,'{\"checkpoint\":\"saved\"}') RETURNING id",[taskId,e])).rows[0].id);
  const ctx={businessKind:'worker',businessId:'owned-fixture',agentKey:'worker',taskId,intentId};session=await generalTools(pool,dir,ctx,{});const gate=taskActions(pool);
  for(const background of [true,false]){
   const file=background?'explicit':'timeout';
   const command=`node -e "process.stdout.write('started');setTimeout(()=>require('fs').writeFileSync('${file}','saved'),500)"`;
   const result:any=await session.tools.find(t=>t.name==='Bash')!.execute('bash-'+file,{command,run_in_background:background,timeout_ms:20});assert.match(result.content[0].text,/running in background/);
   gate.hold([taskId]);assert.equal(await gate.drained([taskId]),false);assert.ok(gate.pending([taskId]).some(a=>a.action==='background:Bash'));
   const drainDeadline=Date.now()+15000;
   while(gate.pending([taskId]).length&&Date.now()<drainDeadline)await delay(10);
   assert.equal(await gate.drained([taskId]),true);
   gate.release(taskId);
   const jobs:any=await session.tools.find(t=>t.name==='TaskList')!.execute('jobs-'+file,{}),jobId=/^(task_\d+)/m.exec(jobs.content[0].text)?.[1];
   const output:any=jobId?await session.tools.find(t=>t.name==='TaskOutput')!.execute('output-'+file,{task_id:jobId}):jobs;
   const saved=await readFile(dir+'/'+file,'utf8').catch(error=>{throw new Error('Background fixture failed: '+JSON.stringify(output)+'; '+String(error));});
   assert.equal(saved,'saved');
  }
  const budget={reason:'max_turns' as const,mainTurns:1,settlementTurns:2,settled:false};
  assert.equal(workerCompletion({stopReason:'toolUse',content:[{type:'toolCall'}]},budget),'budget_limited');
  assert.equal(workerCompletion({stopReason:'stop',content:[{type:'text'}]}),'partial','normal model stop is not intent acceptance');
  assert.equal((await markWorkerBudgetBlocked(pool,taskId,intentId,budget)).changed,true);
  const row=(await pool.query('SELECT state,attempts,payload,blocked_reason FROM exploration_nodes WHERE id=$1',[intentId])).rows[0];
  assert.equal(row.state,'blocked');assert.equal(row.attempts,1);assert.equal(row.payload.checkpoint,'saved');assert.equal(row.payload.worker_completion.outcome,'budget_limited');assert.equal(row.blocked_reason,'worker_turn_budget');
  await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[intentId]);await pool.query("UPDATE tasks SET status='failed' WHERE id=$1",[taskId]);
  assert.equal((await markWorkerBudgetBlocked(pool,taskId,intentId,budget)).changed,false,'late settlement cannot overwrite terminal task control');
 }finally{await session?.dispose();await pool?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
