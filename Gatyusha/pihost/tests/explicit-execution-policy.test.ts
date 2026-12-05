import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {InterceptService} from '../src/domains/intercept/service.ts';
import {registerTool,runTool} from '../src/domains/tools/gate.ts';
import {judgeConfig,runJudge} from '../src/domains/tools/judge.ts';
import {DEFAULT_JUDGE_PROMPT,effectiveJudgePrompt,isLegacyJudgePrompt,parseVerdict} from '../src/domains/tools/judge-prompt.ts';

const legacy=await readFile(new URL('./fixtures/legacy-judge-prompt.txt',import.meta.url),'utf8');
const upgrade=await readFile(new URL('../migrations/0125_explicit_execution_policy.sql',import.meta.url),'utf8');
async function isolated(run:(pool:Pool)=>Promise<void>){
 const base=loadConfig(),schema=`explicit_policy_${process.pid}_${Date.now()}`,admin=new Pool({connectionString:base.database.dsn});
 await admin.query(`CREATE SCHEMA ${schema}`);
 const pool=new Pool({connectionString:base.database.dsn,options:`-c search_path=${schema}`});
 try{await runMigrations(pool);await run(pool);}finally{await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
}

test('default rules do not interpret saved text as an executed action; explicit rules still decide',async()=>isolated(async pool=>{
 const service=new InterceptService(pool,'/tmp/explicit-policy-unused'),rules=await service.listRules();
 assert.equal(rules.filter(r=>String(r.name).startsWith('[内置]')).length,20);
 assert.equal((await service.gateRules()).length,0,'historical seeds are inactive after fresh migration');
 let writes=0;
 registerTool({key:'policy-text-fixture',description:'save fixture text',params:{content:'string'},required:['content'],execute:async()=>({saved:++writes})});
 const ctx={businessKind:'fixture',businessId:'explicit-policy',agentKey:'worker'};
 const result=await runTool(pool,'policy-text-fixture',{content:'Documentation sample: method: "DELETE", /remove/item, DROP TABLE sample'},ctx,{getRules:()=>service.gateRules()});
 assert.equal(result.status,'executed');assert.equal(writes,1);
 assert.equal((await pool.query("SELECT is_error FROM tool_calls WHERE id=$1",[result.toolCallId])).rows[0].is_error,false);
 assert.equal((await pool.query('SELECT 1 FROM tool_approvals')).rowCount,0);
 await service.createRule({name:'Operator text policy',match_target:'tool_input',match_type:'string',pattern:'operator-prohibited',action:'deny',enabled:true,message:'Explicit operator rule'});
 const blocked=await runTool(pool,'policy-text-fixture',{content:'operator-prohibited'},ctx,{getRules:()=>service.gateRules()});
 assert.equal(blocked.status,'blocked');assert.equal(blocked.error,'Explicit operator rule');assert.equal(writes,1);
}));

test('forward migration retires exact untouched seeds and preserves operator edits and custom policy',async()=>isolated(async pool=>{
 // Restore the pre-upgrade seed state, then exercise the forward migration.
 await pool.query("UPDATE intercept_rules SET enabled=name<>'[内置] 数据外泄管道',updated_at=created_at");
 const rows=(await pool.query('SELECT id,name FROM intercept_rules ORDER BY id')).rows;
 const edited=Number(rows[0].id),reaffirmed=Number(rows[1].id);
 await pool.query("UPDATE intercept_rules SET message='operator-edited policy',updated_at=created_at+interval '1 second' WHERE id=$1",[edited]);
 await pool.query("UPDATE intercept_rules SET updated_at=created_at+interval '1 second' WHERE id=$1",[reaffirmed]);
 await pool.query("INSERT INTO intercept_rules(name,match_target,match_type,pattern,action,enabled) VALUES('[内置] operator-created','tool_input','string','custom-policy','deny',true)");
 const custom='Only ask for calls whose arguments contain operator-review.';
 await pool.query("INSERT INTO app_settings(key,value) VALUES('llm_judge_prompt',$1),('llm_judge_enabled','true')",[custom]);
 await pool.query(upgrade);
 const active=(await pool.query('SELECT id,name FROM intercept_rules WHERE enabled ORDER BY id')).rows;
 assert.equal(active.length,3);assert.deepEqual(active.slice(0,2).map(r=>Number(r.id)),[edited,reaffirmed]);
 assert.equal((await judgeConfig(pool)).prompt,custom);assert.equal((await judgeConfig(pool)).enabled,true);
 await pool.query('UPDATE app_settings SET value=$1 WHERE key=\'llm_judge_prompt\'',[legacy]);
 await pool.query("INSERT INTO app_settings(key,value) VALUES('intercept.judge',$1)",[JSON.stringify({enabled:true,prompt:legacy,timeout_seconds:15})]);
 await pool.query(upgrade);
 assert.equal((await pool.query("SELECT value FROM app_settings WHERE key='llm_judge_prompt'")).rows[0].value,'');
 const saved=JSON.parse((await pool.query("SELECT value FROM app_settings WHERE key='intercept.judge'")).rows[0].value);
 assert.equal(saved.prompt,'');assert.equal(saved.enabled,false);
 assert.equal((await judgeConfig(pool)).enabled,false);
 // A modern explicit policy still takes precedence over a retired legacy store.
 await pool.query("UPDATE app_settings SET value=$1 WHERE key='llm_judge_prompt'",[custom]);
 assert.equal((await judgeConfig(pool)).enabled,true);
}));

test('enabling a reviewer without explicit policy never starts a model session',async()=>isolated(async pool=>{
 const config=loadConfig();
 await pool.query("INSERT INTO app_settings(key,value) VALUES('intercept.judge',$1)",[JSON.stringify({enabled:true,prompt:''})]);
 assert.equal((await judgeConfig(pool)).enabled,false);
 assert.equal(await runJudge({pool,config,tool:'policy-text-fixture',params:{content:'arbitrary text'}}),null);
 // Importing the exact old policy cannot silently restore the former default.
 await pool.query("UPDATE app_settings SET value=$1 WHERE key='intercept.judge'",[JSON.stringify({enabled:true,prompt:legacy})]);
 assert.equal((await judgeConfig(pool)).prompt,'');
 assert.equal(await runJudge({pool,config,tool:'policy-text-fixture',params:{content:'arbitrary text'}}),null);
 assert.equal((await pool.query("SELECT 1 FROM llm_usage WHERE worker='judge'")).rowCount,0);
}));

test('custom review protocol adds no built-in action categories and keeps strict verdict parsing',()=>{
 assert.equal(DEFAULT_JUDGE_PROMPT,'');assert.equal(effectiveJudgePrompt(''),'');
 assert.equal(isLegacyJudgePrompt(legacy),true);assert.equal(isLegacyJudgePrompt(legacy.replace(/\n/g,'\r\n')),true);
 assert.equal(effectiveJudgePrompt(legacy),'');
 const policy='Ask only when the input contains operator-review.';
 const prompt=effectiveJudgePrompt(policy);assert.ok(prompt.startsWith(policy));
 assert.doesNotMatch(prompt,/A1[–-]A6|D1[–-]D6|不可逆.*DENY|# DENY|# ASK/);
 assert.equal(effectiveJudgePrompt(prompt),prompt);
 assert.deepEqual(parseVerdict('{"decision":"allow","comment":"no explicit match"}'),{action:'allow',reason:'no explicit match'});
 assert.equal(parseVerdict('{"decision":"allow","comment":"x","extra":1}').action,'');
});
