import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {FREESCOPE_DEFAULTS,validateFreescopeOptions,taskPolicyFromRow,readTaskPolicy,executionConstraints,freescopeEfficiency,policySessionSuffix,policyPrompt} from '../src/domains/tasks/freescope.ts';
import {efficiencyDefaults} from '../src/domains/tasks/efficiency.ts';

test('Freescope is opt-in and cannot be inferred from identifiers or truthy values',async()=>{
  const db={query:async()=>{throw new Error('no task attribution must not read settings');}} as unknown as Pool;
  assert.equal((await readTaskPolicy(db)).freescope,false);
  assert.equal(taskPolicyFromRow({freescope:'true'}).freescope,false);
  assert.equal(taskPolicyFromRow({freescope:true}).freescope,true);
});
test('Freescope validates bounded concurrency and every budget field',()=>{
  for(const bad of [null,[],{workers:0},{workers:33},{workers:1.5},{maxModelCalls:-1},{unknown:1},{maxTotalTokens:Number.MAX_SAFE_INTEGER+1}])assert.ok(validateFreescopeOptions(bad));
  assert.equal(validateFreescopeOptions({workers:12,maxActiveSeconds:3600,maxModelCalls:0}),null);
});
test('Execution filters constraints without deleting or mutating them',async()=>{
  const constraints=[{kind:'deny',text:'原始约束'}];let enabled=true;const queries:string[]=[];
  const db={query:async(q:string)=>{queries.push(q);return {rows:q.includes('FROM tasks')?[{freescope:enabled}]:constraints};}} as unknown as Pool;
  assert.deepEqual(await executionConstraints(db,1),[]);
  assert.equal(queries.length,1);
  enabled=false;
  assert.deepEqual(await executionConstraints(db,1),constraints);
  assert.ok(queries.every(q=>q.startsWith('SELECT')));
});
test('Task budgets remain independent across standard and Freescope tasks',()=>{
  const standard={...efficiencyDefaults,maxModelCalls:20};
  const free=taskPolicyFromRow({freescope:true,freescope_options:{workers:12,maxModelCalls:100}});
  assert.equal(freescopeEfficiency(free,standard).maxModelCalls,100);
  assert.equal(freescopeEfficiency(taskPolicyFromRow(),standard).maxModelCalls,20);
  assert.equal(standard.maxModelCalls,20);
  assert.equal(FREESCOPE_DEFAULTS.workers,6);
});
test('Mode revisions isolate persisted session context on every transition',()=>{
  const standard=taskPolicyFromRow(),enabled=taskPolicyFromRow({freescope:true,policy_revision:1}),restored=taskPolicyFromRow({policy_revision:2});
  assert.equal(policySessionSuffix(standard),'');
  assert.notEqual(policySessionSuffix(enabled),policySessionSuffix(restored));
  assert.match(policyPrompt(enabled),/RCE/);
  assert.match(policyPrompt(enabled),/暂停、停止/);
  assert.match(policyPrompt(enabled),/独立复现/);
  assert.equal(policyPrompt(restored),'');
});
