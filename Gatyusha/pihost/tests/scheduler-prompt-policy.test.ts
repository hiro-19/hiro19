import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {relaxSchedulerPrompt,upgradeKnownSchedulerPrompt,upgradeSchedulerPrompts} from '../src/domains/agents/scheduler-prompt.ts';
import {AgentsService,promptDefaults} from '../src/domains/agents/service.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {employeePrompt,upgradeEmployeeDialogue} from '../src/domains/agents/employee-dialogue.ts';
import {teamPrompt,upgradeTeamDialogue} from '../src/domains/agents/team-dialogue.ts';

test('default-source transformer replaces exact shipped clauses and is idempotent',()=>{
 const custom='用户要求：本任务只读取订单；不得修改任何订单。';
 const original=custom+'\n使用一次 add_intent 提交筛选后的新方向，intents 数组最多包含 4 个最高价值意图，禁止拆成多次逐条调用。\n最后一个未完成目标被证明后，系统自动完成整个任务；完成判定通过逐个 prove_goal 驱动。';
 const upgraded=relaxSchedulerPrompt(original);
 assert.ok(upgraded.startsWith(custom));
 assert.ok(!upgraded.includes('最多包含 4 个'));assert.ok(!upgraded.includes('系统自动完成整个任务'));
 assert.ok(upgraded.includes('逐项复审'));assert.equal(relaxSchedulerPrompt(upgraded),upgraded);
 assert.equal(relaxSchedulerPrompt(custom),custom);
});

test('shipped planning and worker prompts permit necessary continuation and require evidenced closure',()=>{
 const planner=promptDefaults.prompts.planner!,worker=promptDefaults.prompts.worker!;
 assert.ok(!planner.includes('禁止自行探测'));assert.ok(!planner.includes('探测次数也必须 ≤3'));
 assert.ok(!planner.includes('最多包含 4 个'));assert.ok(!planner.includes('才需结束后新增证据'));
 assert.ok(planner.includes('recheck'));assert.ok(planner.includes('派发只改变负责人'));
 assert.ok(planner.includes('validation_gap'));assert.ok(planner.includes('method_change'));assert.ok(planner.includes('context_change'));
 assert.ok(worker.includes('连续完成必要子步骤'));assert.ok(worker.includes('resolve_follow_up'));
 assert.ok(!worker.includes('操作约束具有最高优先级'));assert.ok(worker.includes('不自行增加只读要求'));
});

test('real 0047 database defaults upgrade to current templates, preserve history and match runtime rendering',async()=>{
 const dsn=loadConfig().database.dsn;assert.match(new URL(dsn).pathname,/test/i);
 const schema='prompt_policy_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});
 await admin.query('CREATE SCHEMA '+schema);const pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
 try{
  await runMigrations(pool);
  const original=(await pool.query("SELECT agent_key,prompt FROM agent_prompts WHERE agent_key=ANY($1::text[]) AND version=1",[['planner','worker','goals','mainagent']])).rows;
  const planner=original.find(r=>r.agent_key==='planner')!.prompt as string;
  assert.ok(planner.includes('开局也最多探 ≤3 次'),'fixture must exercise the actual SQL seed, not the differently worded JSON default');
  assert.ok(planner.includes('intents 数组，最多 4 个'));
  const agents=new AgentsService(pool,'');
  const before=await agents.renderPrompt('planner',{Goal:'local fixture'});
  assert.ok(!before.includes('开局也最多探 ≤3 次'));assert.ok(!before.includes('同一否定方向至多复核一次'));
  assert.ok(before.includes('validation_gap'));assert.ok(before.includes('逐项复审'));
  // Actual startup order also appended presentation instructions to saved
  // templates, including defaults inherited from 0047.
  await upgradeEmployeeDialogue(pool);await upgradeTeamDialogue(pool);
  await pool.query("INSERT INTO app_settings(key,value) VALUES('scheduler_prompt_contract_v2','true') ON CONFLICT(key) DO UPDATE SET value='true'");
  assert.deepEqual(await upgradeSchedulerPrompts(pool),['goals','mainagent','planner','worker']);
  for(const row of original){
   const saved=(await pool.query('SELECT p.* FROM agents a JOIN agent_prompts p ON p.id=a.current_prompt_id WHERE a.key=$1',[row.agent_key])).rows[0];
   assert.ok(saved.version>1);assert.equal(saved.prompt,promptDefaults.prompts[row.agent_key]);
   assert.equal((await pool.query('SELECT prompt FROM agent_prompts WHERE agent_key=$1 AND version=1',[row.agent_key])).rows[0].prompt,row.prompt);
  }
  assert.equal(await agents.renderPrompt('planner',{Goal:'local fixture'}),before,'runtime before and after the versioned upgrade must use the same recognized template');
  const count=(await pool.query('SELECT count(*)::int AS n FROM agent_prompts')).rows[0].n;
  assert.deepEqual(await upgradeSchedulerPrompts(pool),[]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM agent_prompts')).rows[0].n,count);
 }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}
});

test('operator edits and custom agents remain byte-for-byte intact even after system presentation upgrades',async()=>{
 const dsn=loadConfig().database.dsn;assert.match(new URL(dsn).pathname,/test/i);
 const schema='custom_prompt_policy_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});
 await admin.query('CREATE SCHEMA '+schema);const pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
 try{
  await runMigrations(pool);const service=new AgentsService(pool,'');
  const oldPlanner=await service.latestPrompt('planner'),oldWorker=await service.latestPrompt('worker');
  const manual='人工明确要求：只读本地fixture，保留以下规则。\r\n使用一次 add_intent 提交筛选后的新方向，intents 数组最多包含 4 个最高价值意图，禁止拆成多次逐条调用。\r\n只执行当前意图，不因交接话术自行创建其他工作。';
  const edits={planner:teamPrompt('planner',employeePrompt('planner',oldPlanner+'\n人工附加：本次只读，不写入。')),worker:teamPrompt('worker',employeePrompt('worker',manual)),mainagent:teamPrompt('mainagent',employeePrompt('mainagent',await service.latestPrompt('mainagent')))+'\n人工追加：保留已有调度方式。',goals:'人工整理的目标规则：'+await service.latestPrompt('goals')};
  for(const [key,prompt] of Object.entries(edits))await service.putPrompt(key,prompt,'模拟人工编辑后被旧系统追加协作后缀','system');
  await pool.query("INSERT INTO agents(key,name,role,builtin) VALUES('custom_copy','custom fixture','custom',false)");
  await pool.query("INSERT INTO agent_prompts(agent_key,version,prompt,updated_by) VALUES('custom_copy',1,$1,'system')",[oldPlanner]);
  assert.equal(upgradeKnownSchedulerPrompt('custom_copy',oldPlanner),oldPlanner,'copying a default into a custom agent does not make it a platform-owned prompt');
  assert.equal(upgradeKnownSchedulerPrompt('worker',manual),manual,'an exact default sentence inside a manual prompt does not authorize text replacement');
  const legacyWrapped=teamPrompt('worker',employeePrompt('worker',oldWorker))
   .replace('写回成功后说明已保存的事实或发现、未确认边界，以及可供规划同事接续的真实线索。同一问题的必要子步骤可以连续执行；独立新问题通过follow_up交接，不因意图措辞遗漏子步骤而停止。','写回成功后，在原有最终一句汇总中说明已保存的事实或发现、未确认边界，以及可供规划同事接续的真实线索。只执行当前意图，不因交接话术自行创建其他工作。')
   .replace('连续完成当前问题所需的子步骤；对影响验证的歧义可向业务逻辑研究员或反向探索规划师提问，实际结果仍先写入事实/发现，独立后继问题登记follow_up。','只执行当前认领意图；对影响验证的歧义可向业务逻辑研究员或反向探索规划师提问，实际结果仍先写入事实/发现。');
  assert.equal(upgradeKnownSchedulerPrompt('worker',legacyWrapped),promptDefaults.prompts.worker,'the complete known old employee/team suffixes are recognized');
  assert.deepEqual(await upgradeSchedulerPrompts(pool),[],'system updated_by is not evidence that a prompt is a default');
  for(const [key,prompt] of Object.entries(edits))assert.equal(await service.latestPrompt(key),prompt);
  assert.equal(await service.renderPrompt('worker'),edits.worker,'runtime must preserve manual read-only and fixed-batch language too');
  assert.equal((await pool.query("SELECT prompt FROM agent_prompts WHERE agent_key='custom_copy'")).rows[0].prompt,oldPlanner);
 }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}
});
