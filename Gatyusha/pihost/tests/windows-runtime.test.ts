import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { loadConfig } from '../src/config.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { WindowsService } from '../src/domains/windows/service.ts';
import { TaskService } from '../src/domains/tasks/service.ts';
import { taskActions } from '../src/domains/tasks/action-pause.ts';
import { registerWindowsTools } from '../src/domains/windows/tools.ts';
import { getTool } from '../src/domains/tools/gate.ts';
import { windowsMayComplete, windowsReportSection } from '../src/domains/windows/summary.ts';
test('Windows protocol preserves task ownership, drains handoff, fences stale actions and requires cleanup proof', {
  timeout: 180000,
}, async (t) => {
  const schema = 'windows_' + process.pid + '_' + Date.now(),
    admin = new Pool({ connectionString: loadConfig().database.dsn }),
    dir = await mkdtemp('/tmp/windows-tests-');
  let pool: Pool | undefined;
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    pool = new Pool({
      connectionString: loadConfig().database.dsn,
      options: '-c search_path=' + schema,
    });
    const db = pool;
    await runMigrations(db);
    const w = new WindowsService(db, dir),
      pair = await w.claim((await w.enrollment()).code, 'fixture desktop');
    let epoch = (
        await w.connect(pair.token, {
          instance_id: randomUUID(),
          protocol_version: 1,
          identity: 'owned-fixture',
        })
      ).epoch,
      boot = 'first-boot';
    const beat = () =>
      w.heartbeat(pair.token, {
        epoch,
        descriptor: {
          identity: 'owned-fixture',
          boot_id: boot,
          desktop: {
            id: '1:fixture-user',
            interactive: true,
            locked: false,
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
          },
          capabilities: { desktop: { state: 'supported' } },
        },
      });
    await beat();
    const d = (await w.devices())[0];
    assert.equal(d.kind, 'physical');
    await assert.rejects(() => w.enrollment('platform' as any),
      (e: any) => e.code === 'INVALID_ARGUMENT');
    await w.select(d.id, (await w.selection()).revision);
    const x = (
        await db.query("INSERT INTO explorations(goal) VALUES('Windows fixture') RETURNING id")
      ).rows[0].id,
      taskId = Number(
        (
          await db.query(
            "INSERT INTO tasks(name,goal,exploration_id,status,queued) VALUES('Windows fixture','fixture',$1,'created',true) RETURNING id",
            [x],
          )
        ).rows[0].id,
      ),
      intentId = Number(
        (
          await db.query(
            "INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','fixture') RETURNING id",
            [taskId, x],
          )
        ).rows[0].id,
      ),
      pkg = await w.putPackage('fixture.exe', Buffer.from('MZowned fixture executable'));
    await w.attachTask(taskId, pkg.id, d.id);
    await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1", [taskId]);
    const scope = { taskId, intentId, actorKey: 'worker:fixture', generation: 'first' };
    const pending = () => w.pull(pair.token, epoch),
      reply = (op: any, extra: any = {}) => ({
        ok: true,
        ...Object.fromEntries(
          ['environment_id', 'device_id', 'runtime_generation', 'fence', 'control_revision'].map(
            (k) => [k, op.payload[k]],
          ),
        ),
        operation_id: op.operation_id,
        ...extra,
      });
    const complete = async (extra: any = {}) => {
      const op = await pending();
      assert.ok(op);
      await w.authorize(pair.token, op.operation_id);
      await w.ack(pair.token, op.operation_id, reply(op, extra));
      return op;
    };
    const drive = async <T>(p: Promise<T>, extra: any = {}) => {
      for (let i = 0; i < 100; i++) {
        const op = await pending();
        if (op) {
          await w.authorize(pair.token, op.operation_id);
          await w.ack(pair.token, op.operation_id, reply(op, extra));
          break;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      return p;
    };
    let environmentId = '';
    await t.test('retiring legacy VM settings preserves the remote connector and task history', async () => {
      const legacy = randomUUID(), node = randomUUID(), code = randomUUID();
      await db.query("INSERT INTO windows_nodes(id,name,kind,token_hash) VALUES($1,'retired VM','desktop','retired')", [node]);
      await db.query("INSERT INTO windows_devices(id,node_id,kind,name,identity,instance_key,owned) VALUES($1,$2,'virtual','retired VM','','local-qemu-eval',true)", [legacy,node]);
      await db.query("INSERT INTO windows_enrollments(id,code_hash,kind,bound_device_id,expires_at) VALUES($1,$2,'desktop',$3,now()+interval '10 minutes')", [randomUUID(), createHash('sha256').update(code).digest('hex'),legacy]);
      await db.query("UPDATE windows_runtime_settings SET selected_device_id=$1", [legacy]);
      await db.query(await readFile(new URL('../migrations/0092_windows_remote_only.sql', import.meta.url), 'utf8'));
      assert.equal((await w.selection()).selected_device_id, null);
      assert.equal((await db.query('SELECT status FROM windows_nodes WHERE id=$1',[node])).rows[0].status, 'revoked');
      assert.equal((await db.query('SELECT state FROM windows_devices WHERE id=$1',[legacy])).rows[0].state, 'removed');
      await assert.rejects(() => w.claim(code,'retired'), (e: any) => e.code === 'PAIRING_EXPIRED');
      await assert.rejects(async () => w.select(legacy,(await w.selection()).revision));
      assert.deepEqual((await w.devices()).map((x: any) => x.id), [d.id]);
      await beat();
      await w.select(d.id, (await w.selection()).revision);
      assert.equal((await w.selection()).ready, true);
      assert.equal((await db.query('SELECT device_id FROM windows_task_targets WHERE task_id=$1',[taskId])).rows[0].device_id, d.id);
    });
    await t.test(
      'device is fixed, enrollment cannot be reused, app environment survives worker lease release',
      async () => {
        await assert.rejects(() => w.claim('bad', 'bad'));
        const a = await w.acquire(scope);
        environmentId = a.environment_id;
        await complete();
        assert.equal((await w.taskView(taskId)).environments[0].state, 'running');
        await w.release(scope);
        assert.equal((await w.taskView(taskId)).environments[0].state, 'running');
        assert.equal(await pending(), null);
        await w.acquire(scope);
      },
    );
    await t.test(
      'another worker cannot steal a desktop while an accepted operation is pending',
      async () => {
        const result = w.command(scope, 'process', { action: 'list' }, 'ownership-op');
        let op: any;
        for (let i = 0; i < 100 && !op; i++) {
          op = await pending();
          if (!op) await new Promise((r) => setTimeout(r, 5));
        }
        assert.ok(op);
        await db.query(
          "UPDATE windows_desktop_leases SET expires_at=now()-interval '1 second' WHERE environment_id=$1",
          [environmentId],
        );
        await assert.rejects(
          () => w.acquire({ ...scope, actorKey: 'other', generation: 'other' }),
          (e) => (e as any).code === 'DESKTOP_BUSY',
        );
        await w.acquire(scope);
        await w.authorize(pair.token, op.operation_id);
        await w.ack(pair.token, op.operation_id, reply(op));
        assert.equal((await result).state, 'succeeded');
      },
    );
    await t.test(
      'handoff parks planner/tool admission and waits for started action and native receipt',
      async () => {
        const uncertainCall=w.command(scope,'exec',{command:'bounded diagnostic'},'timeout-before-handoff');
        let uncertain:any;
        for(let i=0;i<100&&!uncertain;i++){uncertain=await pending();if(!uncertain)await new Promise(r=>setTimeout(r,5));}
        assert.ok(uncertain);await w.authorize(pair.token,uncertain.operation_id);
        const uncertainReceipt=reply(uncertain,{ok:false,reason:'UNKNOWN_OUTCOME',detail:'diagnostic timed out; side effects not verified'});
        await w.ack(pair.token,uncertain.operation_id,uncertainReceipt);await uncertainCall;
        const events=async()=>Number((await db.query("SELECT count(*) n FROM windows_events WHERE payload->>'operation_id'=$1",[uncertain.operation_id])).rows[0].n);
        const before=await events();await w.ack(pair.token,uncertain.operation_id,uncertainReceipt);assert.equal(await events(),before,'cached unknown receipts do not flood the event log');
        let finish!: () => void;
        const started = taskActions(db).run(
          taskId,
          'in-flight-model',
          undefined,
          () => new Promise<void>((r) => (finish = r)),
        );
        await new Promise((r) => setTimeout(r, 0));
        w.bind({ pause: async (id) => taskActions(db).drained([id]), resume: async () => {} });
        const h = await w.startHandoff(taskId, randomUUID());
        assert.equal(h.state, 'pausing');
        assert.equal(h.execution_drained, false);
        assert.equal(taskActions(db).held(taskId), true);
        assert.equal(
          (await db.query('SELECT paused FROM tasks WHERE id=$1', [taskId])).rows[0].paused,
          false,
        );
        assert.equal(await pending(), null);
        finish();
        await started;
        await w.advanceHandoff(taskId);
        assert.equal((await w.taskView(taskId)).handoff.state, 'pausing');
        assert.equal((await db.query('SELECT quiesced_at FROM windows_operations WHERE id=$1',[uncertain.operation_id])).rows[0].quiesced_at,null,'uncertainty is not declared stopped before the node receipt');
        assert.equal(
          (await db.query('SELECT paused FROM tasks WHERE id=$1', [taskId])).rows[0].paused,
          true,
        );
        const failedControl=await pending();assert.ok(failedControl);await w.authorize(pair.token,failedControl.operation_id);
        await w.ack(pair.token,failedControl.operation_id,reply(failedControl,{ok:false,reason:'OPERATION_RESULT_INVALID'}));
        for(let n=0;n<3;n++)await w.advanceHandoff(taskId);
        const blocked=(await w.taskView(taskId)).handoff;
        assert.equal(blocked.operation_id,failedControl.operation_id,'permanent failures do not create an infinite control retry loop');
        assert.match(blocked.last_error,/连接器无法保存界面快照/);assert.equal(await pending(),null);assert.equal(taskActions(db).held(taskId),true,'a failed handoff must preserve the paused task');
        await w.retryHandoff(taskId,blocked.revision);await complete();
        await w.advanceHandoff(taskId);
        assert.equal((await w.taskView(taskId)).handoff.state, 'active');
        assert.equal((await w.taskView(taskId)).handoff.last_error,null);
        const stopped=(await db.query('SELECT state,quiesced_at FROM windows_operations WHERE id=$1',[uncertain.operation_id])).rows[0];
        assert.equal(stopped.state,'unknown_outcome','handoff never changes an uncertain outcome to success');assert.ok(stopped.quiesced_at,'serial node control receipt confirms old execution ended');
      },
    );
    await t.test(
      'human text is encrypted at rest, node receives original text; resume requires node confirmation',
      async () => {
        const e = (await w.taskView(taskId)).environments[0],
          p = w.humanAction(
            taskId,
            { action: 'text', text: 'private fixture input' },
            randomUUID(),
            e.control_revision,
          );
        let op: any;
        for (let i = 0; i < 100 && !op; i++) {
          op = await pending();
          if (!op) await new Promise((r) => setTimeout(r, 5));
        }
        assert.ok(op);
        const raw = (
          await db.query('SELECT payload FROM windows_operations WHERE id=$1', [op.operation_id])
        ).rows[0].payload;
        assert.ok(raw._sealed_text);
        assert.equal(raw.text, '[人工敏感输入]');
        assert.equal(JSON.stringify(raw).includes('private fixture input'), false);
        assert.equal(op.payload.text, 'private fixture input');
        await w.authorize(pair.token, op.operation_id);
        await w.ack(pair.token, op.operation_id, reply(op));
        await p;
        const h = (await w.taskView(taskId)).handoff;
        await w.finishHandoff(taskId, h.revision);
        assert.equal(taskActions(db).held(taskId), true);
        assert.equal(
          (await db.query('SELECT paused FROM tasks WHERE id=$1', [taskId])).rows[0].paused,
          true,
        );
        await complete();
        await w.advanceHandoff(taskId);
        assert.equal(taskActions(db).held(taskId), false);
        assert.equal(
          (await db.query('SELECT paused FROM tasks WHERE id=$1', [taskId])).rows[0].paused,
          false,
        );
      },
    );
    await t.test(
      'snapshot control revisions invalidate prior observations; duplicate ack remains idempotent',
      async () => {
        await w.acquire(scope);
        const result = w.command(scope, 'observe', {}, 'observe');
        const op = await drive(result, { snapshot: { local_id: randomUUID(), nodes: [] } });
        assert.equal(op.ok, true);
        const stored = (
          await db.query('SELECT * FROM windows_operations WHERE id=$1', [op.operation_id])
        ).rows[0];
        assert.ok(stored.result.snapshot_id);
        const original = { ...stored.result };
        delete original.snapshot_id;
        delete original._node_digest;
        await w.ack(pair.token, stored.id, original);
        await assert.rejects(
          () => w.ack(pair.token, stored.id, { ...original, ok: false }),
          (e) => (e as any).code === 'IDEMPOTENCY_CONFLICT',
        );
      },
    );
    await t.test('coverage accepts matching receipts, rejects substitutes, and resets changed requirements', async () => {
      registerWindowsTools(w);
      const ctx:any={taskId,intentId,runId:scope.generation,workerName:'fixture',agentKey:'worker',businessKind:'worker',businessId:'fixture',nativeToolCallId:randomUUID()};
      const plan=(p:Record<string,any>)=>getTool('windows_plan')!.execute(p,ctx) as Promise<any>;
      await plan({action:'set',items:[{key:'observed',title:'Observe target',evidence_kinds:['observe']}]});
      const list=(await db.query("SELECT id FROM windows_operations WHERE task_id=$1 AND kind='process' AND state='succeeded'",[taskId])).rows[0].id;
      assert.equal((await plan({action:'update',key:'observed',status:'executed',operation_ids:[list]})).ok,false);
      const observed=(await db.query("SELECT id FROM windows_operations WHERE task_id=$1 AND kind='observe' AND state='succeeded'",[taskId])).rows[0].id;
      assert.equal((await plan({action:'update',key:'observed',status:'executed',operation_ids:[observed]})).ok,true);
      const changed=await plan({action:'set',items:[{key:'observed',title:'Launch target',evidence_kinds:['process.launch']}]});
      assert.equal(changed.items[0].status,'pending');assert.deepEqual(changed.items[0].evidence_refs,[]);
      assert.equal((await plan({action:'update',key:'observed',status:'executed',operation_ids:[list]})).ok,false);
      assert.match(await windowsReportSection(db,taskId),/未执行|阻塞/);
      assert.equal(await windowsMayComplete(db,taskId),false);
      await db.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[intentId]);
      assert.equal(await windowsMayComplete(db,taskId),true);
      assert.equal((await db.query('SELECT status FROM windows_test_items WHERE task_id=$1',[taskId])).rows[0].status,'blocked');
      await db.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[intentId]);
    });
    await t.test(
      'ordinary pause preserves environment; offline resume does not release the task',
      async () => {
        const tasks = new TaskService(
          db,
          dir + '/events',
          () => {},
          async () => {},
          {
            lock: (c) => w.scopeLock(c),
            retainTask: (c, id) => w.retainTask(c, id),
            resumeTask: (id, fresh) => w.resumeTask(id, fresh),
          },
        );
        assert.equal((await tasks.control(taskId, 'pause')).ok, true);
        assert.equal((await w.taskView(taskId)).environments[0].pause_retained, true);
        assert.equal(await pending(), null);
        await db.query("UPDATE windows_devices SET state='offline' WHERE id=$1", [d.id]);
        assert.equal((await tasks.control(taskId, 'resume')).ok, false);
        assert.equal(
          (await db.query('SELECT paused FROM tasks WHERE id=$1', [taskId])).rows[0].paused,
          true,
        );
        await beat();
        assert.equal((await drive(tasks.control(taskId, 'resume'))).ok, true);
        assert.equal((await w.taskView(taskId)).environments[0].pause_retained, false);
      },
    );
    await t.test(
      'physical boot identity changes retain the task and require a new fenced resume',
      async () => {
        boot = 'second-boot';
        await beat();
        assert.equal((await w.taskView(taskId)).environments[0].state, 'recovering');
        assert.equal(
          (await db.query('SELECT paused FROM tasks WHERE id=$1', [taskId])).rows[0].paused,
          true,
        );
        await drive(w.resumeTask(taskId));
        assert.equal((await w.taskView(taskId)).environments[0].state, 'running');
      },
    );
    await t.test(
      'failed desktop release blocks deletion, retry confirms release without uninstalling applications',
      async () => {
        await assert.rejects(
          () => w.prepareTaskDeletion(taskId),
          (e) => (e as any).code === 'DESKTOP_RELEASE_PENDING',
        );
        await complete({
          ok: false,
          reason: 'DESKTOP_RELEASE_FAILED',
          cleanup: { complete: false },
        });
        assert.equal((await w.taskView(taskId)).environments[0].state, 'quarantined');
        assert.equal(
          (
            await db.query('SELECT count(*)::int n FROM windows_packages WHERE task_id=$1', [
              taskId,
            ])
          ).rows[0].n,
          1,
        );
        await w.retryCleanup(environmentId);
        await complete({ ok:true });
        await w.prepareTaskDeletion(taskId);
        assert.equal((await w.taskView(taskId)).used, false);
        assert.equal(
          (
            await db.query('SELECT count(*)::int n FROM windows_environments WHERE task_id=$1', [
              taskId,
            ])
          ).rows[0].n,
          0,
        );
      },
    );
  } finally {
    await pool?.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});
