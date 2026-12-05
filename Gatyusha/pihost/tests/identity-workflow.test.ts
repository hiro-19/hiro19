import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,symlink,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Pool} from 'pg';
import {createHash} from 'node:crypto';
import {loadConfig} from '../src/config.ts';
import {skillContext} from '../src/domains/skills/context.ts';
import {IdentityAttempts} from '../src/domains/tasks/identity.ts';
import {candidates} from '../builtin-skills/gatyusha-test-method/scripts/identity-candidates.mjs';

test('declared context files load with hashes and resolved links; traversal, symlinks and missing refs fail closed',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'gatyusha-skill-context-'));
 try{
  await mkdir(path.join(dir,'references'));await writeFile(path.join(dir,'references','auth.md'),'Q3 CASE CHECK');
  const skill={dir,instructions:'See $'+'{SKILL_DIR}',metadata:{context_files:['references/auth.md']}};
  const result=await skillContext(skill);
  assert.match(result.content,/Q3 CASE CHECK/);assert.ok(result.content.includes(dir));assert.equal(result.sources[0]!.sha256,createHash('sha256').update('Q3 CASE CHECK').digest('hex'));
  await assert.rejects(skillContext({...skill,metadata:{context_files:['../outside']}}));
  await assert.rejects(skillContext({...skill,metadata:{context_files:['references/missing']}}));
  await symlink('/etc/passwd',path.join(dir,'references','link'));
  await assert.rejects(skillContext({...skill,metadata:{context_files:['references/link']}}),/Unsafe/);
  await assert.rejects(skillContext({...skill,metadata:{context_files:'bad'}}));
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('offline candidates preserve observed code and prioritize literal lower-case quarter without duplicates',()=>{
 const list=candidates('Ab7',2031,2);
 assert.equal(list[0].value,'Ab7-2031q2');
 assert.equal(list.length,new Set(list.map(x=>x.value)).size);
 assert.equal(list[0].candidate_hash,createHash('sha256').update(list[0].value).digest('hex'));
 assert.throws(()=>candidates('Ab7',2031,0));
});
test('real PostgreSQL: concurrent ownership, duplicate prevention, bounded attempts, pause and evidence isolation',async()=>{
 const admin=new Pool({connectionString:loadConfig().database.dsn}),schema='identity_'+process.pid+'_'+Date.now();
 await admin.query('CREATE SCHEMA '+schema);
 const pool=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema});
 try{
  await pool.query("CREATE TABLE tasks(id bigint PRIMARY KEY,status text,paused boolean DEFAULT false,queued boolean DEFAULT false,deleted_at timestamptz); CREATE TABLE exploration_nodes(id bigint PRIMARY KEY,task_id bigint,kind text,state text); INSERT INTO tasks(id,status) VALUES(1,'running'),(2,'running'); INSERT INTO exploration_nodes VALUES(11,1,'intent','running'),(12,1,'intent','running'),(21,2,'intent','running'),(30,1,'fact','confirmed'),(31,2,'fact','confirmed')");
  await pool.query(await readFile('migrations/0081_identity_attempts.sql','utf8'));
  const service=new IdentityAttempts(pool),a={taskId:1,intentId:11,agentKey:'worker',businessKind:'worker',businessId:'fixture-a'},b={...a,intentId:12},claim=(ctx:any,hash:string,user='alice')=>service.run('claim_identity_attempt',{origin:'http://fixture.invalid/login',username:user,candidate_hash:hash.repeat(64)},ctx);
  const race:any[]=await Promise.all([claim(a,'a'),claim(b,'b')]);assert.equal(race.filter(x=>x.claimed).length,1);
  const winner=race[0].claimed?a:b,loser=winner===a?b:a,win:any=race.find(x=>x.claimed);
  await assert.rejects(service.run('complete_identity_attempt',{attempt_id:win.attempt_id,outcome:'invalid'},loser),/不属于/);
  await service.run('complete_identity_attempt',{attempt_id:win.attempt_id,outcome:'invalid'},winner);
  assert.equal((await claim(loser,'c') as any).reason,'owned_by_other_worker');
  assert.equal((await claim(winner,winner===a?'a':'b') as any).reason,'candidate_already_reserved_or_tested');
  // Time advance only in the isolated fixture, no real sleeping or network.
  for(const hash of ['d','e','f','0']){
   await pool.query("UPDATE identity_accounts SET next_attempt_at=now()-interval '1 second'");
   const next:any=await claim(winner,hash);assert.equal(next.claimed,true);
   await service.run('complete_identity_attempt',{attempt_id:next.attempt_id,outcome:'invalid'},winner);
  }
  assert.equal((await claim(winner,'1') as any).reason,'account_budget_exhausted_not_credentials_invalid');
  const lock:any=await claim(a,'2','bob');await service.run('complete_identity_attempt',{attempt_id:lock.attempt_id,outcome:'rate_limited'},a);
  assert.equal((await claim(a,'3','bob') as any).reason,'account_blocked');
  const ready:any=await claim(a,'4','carol');
  await assert.rejects(service.run('complete_identity_attempt',{attempt_id:ready.attempt_id,outcome:'established',evidence_id:31},a),/本任务/);
  await service.run('complete_identity_attempt',{attempt_id:ready.attempt_id,outcome:'established',evidence_id:30},a);
  assert.equal((await claim(b,'5','carol') as any).reason,'reuse_established_identity');
  await pool.query('UPDATE tasks SET paused=true WHERE id=1');
  await assert.rejects(claim(a,'6','dave'),/不可执行/);
  await assert.rejects(service.run('identity_status',{}, {...a,taskId:999}),/不存在/);
 }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}
});
