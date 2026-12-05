import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {observeStallReview,readStallReview,runStallReview} from '../src/domains/tasks/stall-review.ts';
import {createStallReviewWriter} from '../src/domains/tasks/stall-review-model.ts';
import {resetPiRuntime} from '../src/pi/session-host.ts';
import {startMockAnthropic} from './fixtures/mock-anthropic.ts';

test('Freescope stall review using an isolated database and a local provider',async t => {
  const base=loadConfig();
  const dsn=base.database.dsn;
  if (!dsn) throw new Error('Test database is required');
  const schema='vb_stall_review_'+process.pid+'_'+Date.now();
  const admin=new Pool({connectionString:dsn});
  await admin.query('CREATE SCHEMA '+schema);
  const db=new Pool({connectionString:dsn,options:'-c search_path='+schema});
  const dir=await mkdtemp(path.join(tmpdir(),'gatyusha-stall-review-'));
  const mock=await startMockAnthropic(0,{marker:'REVIEW_FIXTURE'});
  t.after(async () => {
    await resetPiRuntime();
    mock.server.closeAllConnections();
    await new Promise<void>(resolve => mock.server.close(() => resolve()));
    await rm(dir,{recursive:true,force:true});
    await db.end();
    await admin.query('DROP SCHEMA '+schema+' CASCADE');
    await admin.end();
  });
  await runMigrations(db);
  const modelsPath=path.join(dir,'models.json');
  await writeFile(modelsPath,'{"providers":{}}');
  const address=mock.server.address();
  assert.ok(address && typeof address!=='string');
  await db.query(`INSERT INTO llm_profiles(name,format,model,api_key,base_url,is_default)
    VALUES('review fixture','anthropic','mock-1','fixture',$1,true)`,['http://127.0.0.1:'+address.port]);
  const write=createStallReviewWriter(db,{...base,dataDir:dir,pi:{...base.pi,modelsPath,agentDir:dir}});
  const signal=new AbortController().signal;
  const tasks=new TaskService(db,path.join(dir,'unused'),()=>{});

  async function makeTask(freescope=true) {
    const created=await tasks.create({name:'PRIVATE_FIXTURE',goal:'PRIVATE_FIXTURE',queued:true,freescope});
    assert.ok(created.ok);
    const id=Number(created.task.id);
    await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[id]);
    return id;
  }
  async function sample(id:number,seconds:number,completedRound=false,approvals=0) {
    await db.query(`INSERT INTO task_efficiency_state(task_id,active_seconds) VALUES($1,$2)
      ON CONFLICT (task_id) DO UPDATE SET active_seconds=excluded.active_seconds`,[id,seconds]);
    await observeStallReview(db,id,{approvals,completedRound});
  }
  async function state(id:number) {
    return (await db.query('SELECT * FROM task_freescope_stall_reviews WHERE task_id=$1',[id])).rows[0];
  }
  async function reachThreshold(id:number) {
    await sample(id,0,true);
    await sample(id,600,true);
    await sample(id,1200,true);
    assert.equal((await readStallReview(db,id))?.state,'queued');
  }

  await t.test('ordinary, queued and paused tasks do not initialize the clock',async () => {
    const ordinary=await makeTask(false),pending=await makeTask();
    await reachWithoutReview(ordinary);
    await db.query('UPDATE tasks SET queued=true WHERE id=$1',[pending]);
    await reachWithoutReview(pending);
    await db.query('UPDATE tasks SET queued=false,paused=true WHERE id=$1',[pending]);
    await reachWithoutReview(pending);
    async function reachWithoutReview(id:number) {
      for (const seconds of [0,600,1200]) await sample(id,seconds,true);
      assert.equal(await state(id),undefined);
      assert.equal(await readStallReview(db,id),null);
    }
  });

  await t.test('both gates apply and the exact prompt is sent once with no tools or target history',async () => {
    const id=await makeTask();
    await sample(id,0,true);
    await sample(id,1100,true);
    await sample(id,1300,true,1);
    await sample(id,1300,true);
    assert.equal((await state(id)).completed_rounds,3);
    assert.equal((await state(id)).active_seconds,1100);
    assert.equal(await readStallReview(db,id),null);
    await Promise.all([sample(id,1400),observeStallReview(db,id,{approvals:0})]);
    const queued=await readStallReview(db,id);
    assert.equal(queued.state,'queued');
    assert.equal(queued.active_seconds,1200);

    const claimed=await Promise.all([runStallReview(db,write,signal),runStallReview(db,write,signal)]);
    assert.deepEqual(claimed.sort(),[false,true]);
    const done=await readStallReview(db,id);
    assert.equal(done.state,'completed');
    assert.match(done.result,/REVIEW_FIXTURE/);
    assert.equal(mock.state.calls.length,1);
    const request=mock.state.calls[0].body as {system?:unknown;tools?:unknown[];messages:{role:string;content:{text:string}[]}[]};
    assert.equal(request.tools?.length??0,0);
    assert.deepEqual(request.messages.map(message => message.role),['user']);
    assert.equal(request.messages[0].content.map(block => block.text).join(''),
      '【研究停滞：启动元认知反思】\n\n你已经持续探索了一段时间，仍没有取得经验证的高价值成果。现在请采用顶尖漏洞研究者的审稿标准，重新审视自己的研究方法。');
    assert.doesNotMatch(JSON.stringify(request),/PRIVATE_FIXTURE/);
    assert.match(JSON.stringify(request.system),/机制差异.*什么观察能推翻/);
    await sample(id,3000,true);
    assert.equal(await runStallReview(db,write,signal),false);
    assert.equal((await readStallReview(db,id)).triggered_at.getTime(),done.triggered_at.getTime());
  });

  await t.test('a new independent high verification invalidates a queued review',async () => {
    const id=await makeTask();
    await reachThreshold(id);
    const finding=(await db.query(`INSERT INTO findings(task_id,name,severity) VALUES($1,'fixture','high')
      RETURNING id,evidence_version`,[id])).rows[0];
    await db.query("UPDATE findings SET verification_status='verified' WHERE id=$1",[finding.id]);
    assert.equal((await readStallReview(db,id)).state,'queued');
    await db.query(`INSERT INTO finding_verifications(finding_id,task_id,evidence_version,state)
      VALUES($1,$2,$3,'verified')`,[finding.id,id,finding.evidence_version]);
    assert.equal(await readStallReview(db,id),null);
    assert.equal(await runStallReview(db,write,signal),false);
    await sample(id,1230);
    assert.equal((await state(id)).active_seconds,0);
    assert.equal((await state(id)).completed_rounds,0);
  });

  await t.test('policy switches invalidate in-flight work and a re-enable starts over',async () => {
    const id=await makeTask();
    await reachThreshold(id);
    await runStallReview(db,async () => {
      await db.query('UPDATE tasks SET paused=true WHERE id=$1',[id]);
      assert.equal((await tasks.setFreescope(id,false)).status,200);
      return 'stale result';
    },signal);
    assert.equal(await readStallReview(db,id),null);
    assert.equal((await state(id)).result,null);
    assert.equal((await tasks.setFreescope(id,true)).status,200);
    await db.query('UPDATE tasks SET paused=false WHERE id=$1',[id]);
    await sample(id,0,true);
    assert.equal((await state(id)).completed_rounds,1);
    assert.equal((await state(id)).active_seconds,0);
    assert.equal(await readStallReview(db,id),null);
  });
});
