import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readdir,readFile} from 'node:fs/promises';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';

test('Gatyusha published baseline upgrades without rewriting tasks, findings or Worker limits',async()=>{
 const config=loadConfig();assert.match(new URL(config.database.dsn).pathname,/test/i);
 const schema='gatyusha_upgrade_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:config.database.dsn});
 await admin.query('CREATE SCHEMA '+schema);
 const pool=new Pool({connectionString:config.database.dsn,options:'-c search_path='+schema});
 try{
  await pool.query('CREATE TABLE schema_migrations(name text primary key,applied_at timestamptz default now())');
  const root=new URL('../migrations/',import.meta.url);
  for(const file of(await readdir(root)).filter(n=>n.endsWith('.sql')&&Number(n.slice(0,4))<=81).sort()){
   await pool.query(await readFile(new URL(file,root),'utf8'));
   await pool.query('INSERT INTO schema_migrations(name) VALUES($1)',[file]);
  }
  const task=(await pool.query("INSERT INTO tasks(name,goal,status,paused) VALUES('upgrade fixture','controlled fixture','running',true) RETURNING id")).rows[0];
  await pool.query("INSERT INTO findings(task_id,name,severity) VALUES($1,'existing evidence','high')",[task.id]);
  await pool.query("UPDATE agents SET max_turns=17,run_seconds=731 WHERE key='worker'");
  const before=(await pool.query('SELECT id,name,status,paused FROM tasks ORDER BY id')).rows;
  const applied=await runMigrations(pool);
  assert.ok(applied.includes('0120_team_collaboration.sql'));
  assert.ok(applied.every(name=>Number(name.slice(0,4))>81));
  assert.deepEqual((await pool.query('SELECT id,name,status,paused FROM tasks ORDER BY id')).rows,before);
  assert.equal((await pool.query('SELECT count(*)::int n FROM findings')).rows[0].n,1);
  assert.deepEqual((await pool.query("SELECT max_turns,run_seconds,web_search,interactive_shell FROM agents WHERE key='worker'")).rows[0],{max_turns:17,run_seconds:731,web_search:true,interactive_shell:true});
  assert.equal((await pool.query("SELECT value FROM app_settings WHERE key='settings.workers'")).rows[0].value,'6');
  assert.deepEqual(await runMigrations(pool),[]);
 }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}
});
