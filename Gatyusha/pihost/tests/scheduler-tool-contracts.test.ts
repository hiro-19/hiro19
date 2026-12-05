import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {ToolsService} from '../src/domains/tools/service.ts';

test('scheduler tool upgrade grants only untouched bindings and reset retains the new completion contract',async()=>{
 const dsn=loadConfig().database.dsn;assert.match(new URL(dsn).pathname,/test/i);
 const schema='scheduler_tools_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});
 await admin.query('CREATE SCHEMA '+schema);const pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
 try{
  await runMigrations(pool);
  const read=async()=> (await pool.query("SELECT agents,enabled FROM tools WHERE key='resolve_follow_up'")).rows[0];
  assert.ok((await read()).agents.includes('worker'),'fresh installation permits the responsible Worker to answer');
  const migration=await readFile(new URL('../migrations/0126_scheduler_tool_contracts.sql',import.meta.url),'utf8');
  await pool.query("UPDATE tools SET agents='[\"planner\",\"mainagent\"]',updated_at=created_at+interval '1 second' WHERE key='resolve_follow_up'");
  await pool.query(migration);assert.deepEqual((await read()).agents,['planner','mainagent'],'explicitly edited binding is preserved');
  await pool.query("UPDATE tools SET updated_at=created_at WHERE key='resolve_follow_up'");
  await pool.query(migration);assert.ok((await read()).agents.includes('worker'),'known untouched binding upgrades');
  const old='当你判断某个发现/事实证明了某个目标达成时调用：把证据节点连到目标节点，并标记目标 met。';
  await pool.query("UPDATE tool_defaults SET description=$1 WHERE key='prove_goal'",[old]);
  await pool.query("UPDATE tools SET description='operator custom tool prose' WHERE key='prove_goal'");
  await pool.query(migration);
  assert.equal((await pool.query("SELECT description FROM tools WHERE key='prove_goal'")).rows[0].description,'operator custom tool prose');
  assert.ok((await pool.query("SELECT description FROM tool_defaults WHERE key='prove_goal'")).rows[0].description.includes('逐目标复审'));
  const service=new ToolsService(pool,'');await service.reset('prove_goal');
  assert.ok((await pool.query("SELECT description FROM tools WHERE key='prove_goal'")).rows[0].description.includes('逐目标复审'),'reset cannot resurrect direct-completion prose');
 }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}
});
