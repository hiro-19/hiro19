import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
test('device receipt migration accepts both fresh and already upgraded VB receipt columns',async()=>{
 const dsn=loadConfig().database.dsn,admin=new Pool({connectionString:dsn});
 try{
  for(const existing of [false,true]){
   const schema='device_receipt_upgrade_'+Date.now()+'_'+Number(existing);
   await admin.query('CREATE SCHEMA '+schema);
   const pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
   try{
    await pool.query('CREATE TABLE tool_calls(id serial PRIMARY KEY'+(existing?',result_encoding jsonb':'')+')');
    await pool.query('CREATE TABLE llm_usage(id serial PRIMARY KEY,task_id text,input_tokens bigint,output_tokens bigint,cache_read bigint,cache_write bigint)');
    await pool.query("INSERT INTO llm_usage(task_id,input_tokens,output_tokens,cache_read,cache_write) VALUES('fixture',10,4,2,1)");
    await pool.query(await readFile('migrations/0098_runtime_receipts_and_usage.sql','utf8'));
    assert.equal((await pool.query("SELECT data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name='tool_calls' AND column_name='result_encoding'",[schema])).rows[0].data_type,'jsonb');
    assert.equal((await pool.query("SELECT input_tokens FROM task_llm_usage_totals WHERE task_id='fixture'")).rows[0].input_tokens,'10');
    await pool.query("UPDATE llm_usage SET input_tokens=20 WHERE task_id='fixture'");
    assert.equal((await pool.query("SELECT input_tokens FROM task_llm_usage_totals WHERE task_id='fixture'")).rows[0].input_tokens,'20');
   }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');}
  }
 }finally{await admin.end();}
});
