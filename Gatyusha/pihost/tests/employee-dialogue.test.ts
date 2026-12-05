import {interruptedSession} from '../../web/src/lib/activity-outcome.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {employeePrompt,dialogueMarker,employeePersonas,upgradeEmployeeDialogue} from '../src/domains/agents/employee-dialogue.ts';
import {teamMemberId,teamMemberName,visibleTeamActivity} from '../../web/src/lib/team-workspace.ts';
import {workerEmployeeName} from '../../web/src/lib/agent-presentation.ts';
import {teamSpeechPhase} from '../../web/src/lib/team-speech.ts';

test('additive speech guidance preserves operational text and templates; visible identity never changes ownership', () => {
 const baseline=JSON.parse(readFileSync(new URL('../src/domains/agents/prompt-defaults.json',import.meta.url),'utf8'));
 for(const [key,original] of Object.entries({...baseline.prompts,...baseline.custom}) as [string,string][]) {
  const next=employeePrompt(key,original);assert.equal(next.slice(0,original.length),original);
  assert.equal(employeePrompt(key,next),next);assert.equal(next.split(dialogueMarker).length,2);
  assert.deepEqual(next.match(/\{\{[^}]*\}\}/g),original.match(/\{\{[^}]*\}\}/g));
 }
 assert.deepEqual(employeePersonas,JSON.parse(readFileSync(new URL('../../web/src/lib/employee-personas.json',import.meta.url),'utf8')));
 const names=Array.from({length:30},(_,i)=>workerEmployeeName('work#'+(i+1)));
 assert.equal(new Set(names).size,30);
 assert.equal(teamMemberId(124,'work#2'),'124:worker:2');assert.equal(teamMemberId(125,'work#2'),'125:worker:2');
 assert.equal(teamMemberName({source_worker:'work#2',kind:'worker'},[]),names[1]);
 assert.equal(teamMemberName({source_worker:'work#2',kind:'worker'},[{key:'worker',name:'自定义成员'} as any]),'自定义成员 · 2');
 assert.equal(visibleTeamActivity({kind:'thinking'} as any),false);
 assert.equal(teamSpeechPhase({kind:'thinking',summary:'研判：内部推演'}),null);
 assert.equal(teamSpeechPhase({kind:'text',summary:'这里讨论读图：但不是阶段标题'}),null);
 assert.equal(teamSpeechPhase({kind:'text',summary:'研判：已有证据尚不足以确认。'})?.key,'decision');
 assert.equal(teamSpeechPhase({kind:'tool_use',tool:'record_fact',summary:''})?.label,'正在写回');
 assert.equal(teamSpeechPhase({kind:'tool_result',tool:'record_fact',summary:'执行失败'})?.label,'写回返回');
});

test('one-time upgrade versions prompts and names atomically, preserving controls and later user edits',async () => {
 const pool=new Pool({connectionString:loadConfig().database.dsn}),db=await pool.connect();
 try {
  await db.query(`CREATE TEMP TABLE agents(key text PRIMARY KEY,name text,current_prompt_id bigint,updated_at timestamptz,run_seconds int,max_turns int,enabled boolean,llm_profile_id bigint);
   CREATE TEMP TABLE agent_prompts(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,agent_key text,version int,prompt text,note text,updated_by text);
   CREATE TEMP TABLE app_settings(key text PRIMARY KEY,value text);
   INSERT INTO agents VALUES('worker','原执行人员',NULL,now(),900,128,true,42),('planner','原规划人员',NULL,now(),600,20,true,NULL),('custom','客户自定义',NULL,now(),300,17,false,NULL);
   INSERT INTO agent_prompts(agent_key,version,prompt) VALUES('worker',1,'原流程：claim_intent → record_fact → 完成。limit=3，Goal={{.Goal}}'),('planner',1,'原规划：priority 8-10，保留 JSON 与调用条件。'),('custom',1,'客户自定义正文');`);
  const fixturePool={connect:async()=>({query:db.query.bind(db),release:()=>{}})} as any;
  const controls=(await db.query('SELECT key,run_seconds,max_turns,enabled,llm_profile_id FROM agents ORDER BY key')).rows;
  const before=(await db.query('SELECT agent_key,prompt FROM agent_prompts')).rows;
  const changed=await upgradeEmployeeDialogue(fixturePool);assert.equal(changed.length,2);
  for(const original of before){
   const current=(await db.query('SELECT prompt FROM agent_prompts WHERE agent_key=$1 ORDER BY version DESC LIMIT 1',[original.agent_key])).rows[0].prompt;
   assert.ok(current.startsWith(original.prompt));if(original.agent_key==='custom')assert.equal(current,original.prompt);
  }
  assert.deepEqual((await db.query('SELECT key,run_seconds,max_turns,enabled,llm_profile_id FROM agents ORDER BY key')).rows,controls);
  assert.equal((await db.query("SELECT name FROM agents WHERE key='worker'")).rows[0].name,employeePersonas.roles.worker.name);
  await db.query("UPDATE agents SET name='用户后来改名' WHERE key='worker'");
  assert.deepEqual(await upgradeEmployeeDialogue(fixturePool),[]);
  assert.equal((await db.query("SELECT name FROM agents WHERE key='worker'")).rows[0].name,'用户后来改名');
  assert.equal(Number((await db.query('SELECT count(*) n FROM agent_prompts')).rows[0].n),5);
 } finally {db.release();await pool.end();}
});

test('session interruption display does not hide tool or network errors',()=>{
 assert.equal(interruptedSession({kind:'result',summary:'Request was aborted'}),true);
 assert.equal(interruptedSession({kind:'result',summary:'This operation was aborted'}),true);
 assert.equal(interruptedSession({kind:'tool_result',summary:'AbortError: The operation was aborted'}),false);
 assert.equal(interruptedSession({kind:'result',summary:'HTTP 500: request failed'}),false);
 assert.equal(interruptedSession({kind:'result',summary:'Request was aborted due to proxy authentication failure'}),false);
});
