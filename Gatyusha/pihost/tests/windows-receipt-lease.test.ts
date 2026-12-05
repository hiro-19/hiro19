import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {WindowsService} from '../src/domains/windows/service.ts';
import {prepareWindowsReceipt} from '../src/domains/windows/receipt.ts';

// Schema provisioning shares the migration advisory lock with integration jobs.
test('Windows receipts cannot poison reconnects and idle lease expiry retains fencing', {timeout:180000}, async t=>{
 const schema='windows_receipt_'+process.pid+'_'+Date.now();
 const admin=new Pool({connectionString:loadConfig().database.dsn}),dir=await mkdtemp('/tmp/windows-receipt-');
 let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);
  db=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema});
  await runMigrations(db);
  const w=new WindowsService(db,dir),pair=await w.claim((await w.enrollment()).code,'fixture');
  let epoch=(await w.connect(pair.token,{instance_id:randomUUID(),protocol_version:1,identity:'fixture'})).epoch;
  const beat=()=>w.heartbeat(pair.token,{epoch,descriptor:{identity:'fixture',boot_id:'boot',desktop:{id:'1:user',interactive:true,locked:false},capabilities:{desktop:{state:'supported'}}}});
  await beat();const device=(await w.devices())[0];
  const exploration=(await db.query("INSERT INTO explorations(goal) VALUES('receipt fixture') RETURNING id")).rows[0].id;
  const taskId=Number((await db.query("INSERT INTO tasks(name,goal,exploration_id,status,queued) VALUES('fixture','fixture',$1,'created',true) RETURNING id",[exploration])).rows[0].id);
  await w.attachTask(taskId,(await w.putPackage('fixture.exe',Buffer.from('MZfixture'))).id,device.id);
  await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[taskId]);
  const intentId=Number((await db.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','fixture') RETURNING id",[taskId,exploration])).rows[0].id);
  const scope={taskId,intentId,actorKey:'worker:fixture',generation:'first'};
  const env=(await w.acquire(scope)).environment_id;
  const next=async()=>{
   for(let i=0;i<100;i++){const op=await w.pull(pair.token,epoch);if(op)return op;await new Promise(r=>setTimeout(r,5));}
   throw Error('No operation');
  };
  const reply=(op:any,extra:any={})=>({ok:true,operation_id:op.operation_id,...Object.fromEntries(['environment_id','device_id','runtime_generation','fence','control_revision'].map(k=>[k,op.payload[k]])),...extra});
  const start=await next();await w.authorize(pair.token,start.operation_id);await w.ack(pair.token,start.operation_id,reply(start));
  const expire=()=>db!.query("UPDATE windows_desktop_leases SET expires_at=now()-interval '1 second' WHERE environment_id=$1",[env]);

  await t.test('binary log output reconciles from the cached receipt after reconnect, with exact evidence and idempotence',async()=>{
   const call=w.command(scope,'exec',{command:'fixture binary text'},'binary');
   const op=await next();await w.authorize(pair.token,op.operation_id);
   const raw=reply(op,{stdout:'before\0after 😀 literal \\u0000 lone \ud800',stderr:'\udc00',snapshot:{local_id:'snapshot',nodes:[{name:'label\0value'}]}});
   await assert.rejects(()=>db!.query('SELECT $1::jsonb',[JSON.stringify(raw)]),(e:any)=>e.code==='22P05','the original result reproduces PostgreSQL rejection');
   epoch=(await w.connect(pair.token,{instance_id:randomUUID(),protocol_version:1,identity:'fixture'})).epoch;await beat();
   assert.equal((await call).state,'unknown_outcome');
   await db!.query("UPDATE windows_operations SET delivered_at=now()-interval '6 seconds' WHERE id=$1",[op.operation_id]);
   const cached=await next();assert.equal(cached.operation_id,op.operation_id);assert.equal(cached.query_only,true);
   assert.equal((await w.ack(pair.token,op.operation_id,raw)).state,'succeeded');
   const stored=(await w.wait(op.operation_id)).result;
   assert.equal(stored.stdout,'before\\u0000after 😀 literal \\u0000 lone \\ud800');
   assert.equal(stored.snapshot.nodes[0].name,'label\\u0000value');
   const artifact=(await db!.query("SELECT * FROM windows_artifacts WHERE operation_id=$1 AND kind='node_receipt'",[op.operation_id])).rows;
   assert.equal(artifact.length,1);
   assert.deepEqual(JSON.parse(await readFile(path.join(w.root,'artifacts',artifact[0].id),'utf8')),raw);
   const snapshots=(await db!.query('SELECT snapshot FROM windows_snapshots WHERE environment_id=$1',[env])).rows;
   assert.equal(snapshots.length,1);assert.equal(snapshots[0].snapshot.nodes[0].name,'label\\u0000value');
   await w.ack(pair.token,op.operation_id,raw);
   assert.equal((await db!.query('SELECT count(*) n FROM windows_artifacts WHERE operation_id=$1',[op.operation_id])).rows[0].n,'1');
   assert.equal((await db!.query('SELECT count(*) n FROM windows_snapshots WHERE environment_id=$1',[env])).rows[0].n,'1');
   await assert.rejects(()=>w.ack(pair.token,op.operation_id,{...raw,stdout:'different'}),(e:any)=>e.code==='IDEMPOTENCY_CONFLICT');
  });
  await t.test('same worker continues after idle expiry and a queued command remains valid beyond 30 seconds',async()=>{
   await expire();const call=w.command(scope,'observe',{},'after-thinking');const op=await next();
   await expire();await w.authorize(pair.token,op.operation_id);
   assert.ok(Date.parse((await db!.query('SELECT expires_at FROM windows_desktop_leases WHERE environment_id=$1',[env])).rows[0].expires_at)>Date.now());
   await w.ack(pair.token,op.operation_id,reply(op));assert.equal((await call).state,'succeeded');
  });
  await t.test('a replaced worker, a released lease and a paused task remain rejected',async()=>{
   await assert.rejects(()=>w.command({...scope,generation:'obsolete'},'observe',{},'obsolete'),(e:any)=>e.code==='STALE_LEASE');
   await expire();const other={...scope,actorKey:'other',generation:'other'};
   await w.acquire(other);
   await assert.rejects(()=>w.command(scope,'observe',{},'replaced'),(e:any)=>e.code==='STALE_LEASE');
   await w.release(other);await w.acquire(scope);
   await w.release(scope);
   await assert.rejects(()=>w.command(scope,'observe',{},'released'),(e:any)=>e.code==='STALE_LEASE');
   await w.acquire(scope);await db!.query('UPDATE tasks SET paused=true WHERE id=$1',[taskId]);
   await assert.rejects(()=>w.command(scope,'observe',{},'paused'),(e:any)=>e.code==='TASK_NOT_ACTIVE');
   await db!.query('UPDATE tasks SET paused=false WHERE id=$1',[taskId]);
  });
  await t.test('renewing an unchanged owner never revives an expired operation deadline',async()=>{
   const call=w.command(scope,'exec',{command:'never execute expired action'},'expired-operation');
   const op=await next();await expire();
   await db!.query("UPDATE windows_operations SET deadline_at=now()-interval '1 second' WHERE id=$1",[op.operation_id]);
   await assert.rejects(()=>w.authorize(pair.token,op.operation_id),(e:any)=>e.code==='OPERATION_EXPIRED');
   await w.ack(pair.token,op.operation_id,reply(op,{ok:false,reason:'OPERATION_EXPIRED'}));
   assert.equal((await call).state,'failed');
  });
  await t.test('an uncertain outcome stays uncertain and cannot be silently handed to another worker',async()=>{
   const call=w.command(scope,'exec',{command:'fixture timeout'},'uncertain');const op=await next();await w.authorize(pair.token,op.operation_id);
   const raw=reply(op,{ok:false,reason:'UNKNOWN_OUTCOME',detail:'timed out\0side effects unknown'});
   await w.ack(pair.token,op.operation_id,raw);assert.equal((await call).state,'unknown_outcome');
   await expire();await assert.rejects(()=>w.acquire({...scope,actorKey:'other',generation:'other'}),(e:any)=>e.code==='DESKTOP_BUSY');
   assert.equal((await db!.query('SELECT quiesced_at FROM windows_operations WHERE id=$1',[op.operation_id])).rows[0].quiesced_at,null);
   await w.ack(pair.token,op.operation_id,raw);
  });
  await t.test('a later serial receipt releases execution occupancy without rewriting the uncertain outcome',async()=>{
   const uncertain=(await db!.query("SELECT * FROM windows_operations WHERE environment_id=$1 AND state='unknown_outcome' AND quiesced_at IS NULL",[env])).rows[0];
   assert.ok(uncertain);
   const call=w.command(scope,'exec',{command:'bounded follow-up diagnostic'},'serial-proof');
   const proof=await next();
   // A cached unknown outcome can be polled first. Defer that read-only poll so
   // this fixture can dispatch its new command without replaying the old one.
   if(proof.query_only){
    await db!.query('UPDATE windows_operations SET delivered_at=now() WHERE id=$1',[proof.operation_id]);
   }
   const later=proof.query_only?await next():proof;
   assert.notEqual(later.operation_id,uncertain.id);
   await w.authorize(pair.token,later.operation_id);
   await w.ack(pair.token,later.operation_id,reply(later,{stdout:'follow-up complete'}));
   assert.equal((await call).state,'succeeded');
   const settled=(await db!.query('SELECT state,error_code,quiesced_at,quiescence_proof_operation_id FROM windows_operations WHERE id=$1',[uncertain.id])).rows[0];
   assert.equal(settled.state,'unknown_outcome');assert.equal(settled.error_code,'UNKNOWN_OUTCOME');
   assert.ok(settled.quiesced_at);assert.equal(settled.quiescence_proof_operation_id,later.operation_id);
   const valid=(await db!.query('SELECT * FROM windows_operations WHERE id=$1',[later.operation_id])).rows[0];
   for(const [field,value] of [
    ['node_epoch',String(Number(valid.node_epoch)+1)],['fence',String(Number(valid.fence)+1)],['lease_revision',String(Number(valid.lease_revision)+1)],
    ['control_revision',String(Number(valid.control_revision)+1)],['runtime_generation',String(Number(valid.runtime_generation)+1)],
    ['actor_key','another-worker'],['started_at',null],['started_at',new Date(Date.parse(uncertain.finished_at)-1000)],
    ['result',{...valid.result,operation_id:randomUUID()}],['state','failed']
   ] as [string,any][]){
    await db!.query('UPDATE windows_operations SET quiesced_at=NULL,quiescence_proof_operation_id=NULL WHERE id=$1',[uncertain.id]);
    await db!.query('UPDATE windows_operations SET '+field+'=$2 WHERE id=$1',[later.operation_id,value]);
    assert.equal((await db!.query('SELECT windows_reconcile_serial_receipt($1) n',[later.operation_id])).rows[0].n,0,'mismatched '+field+' is not a drain proof');
    assert.equal((await db!.query('SELECT quiesced_at FROM windows_operations WHERE id=$1',[uncertain.id])).rows[0].quiesced_at,null);
    await db!.query('UPDATE windows_operations SET '+field+'=$2 WHERE id=$1',[later.operation_id,valid[field]]);
   }
   await db!.query('UPDATE windows_operations SET quiesced_at=NULL,quiescence_proof_operation_id=NULL WHERE id=$1',[uncertain.id]);
   assert.equal((await db!.query('SELECT windows_reconcile_serial_receipt($1) n',[later.operation_id])).rows[0].n,1,'historical matching receipts can repair existing occupancy');
   assert.equal((await db!.query('SELECT windows_reconcile_serial_receipt($1) n',[later.operation_id])).rows[0].n,0,'reconciliation is idempotent');
   await expire();const other={...scope,actorKey:'next-worker',generation:'next'};
   await w.acquire(other);await w.release(other);await w.acquire(scope);
  });
  await t.test('explicit diagnostic Job drain releases occupancy while its side effects remain unknown',async()=>{
   const call=w.command(scope,'exec',{command:'bounded timeout probe',timeout_ms:120000},'job-proof');const op=await next();
   assert.ok(Date.parse(op.deadline_at)-Date.now()>110000,'explicit timeout reaches the connector envelope');
   await w.authorize(pair.token,op.operation_id);
   await w.ack(pair.token,op.operation_id,reply(op,{ok:false,reason:'UNKNOWN_OUTCOME',execution_stopped:true,timed_out_or_cancelled:true}));
   assert.equal((await call).state,'unknown_outcome');
   const saved=(await db!.query('SELECT state,quiesced_at FROM windows_operations WHERE id=$1',[op.operation_id])).rows[0];
   assert.ok(saved.quiesced_at);assert.equal(saved.state,'unknown_outcome');
   await expire();const other={...scope,actorKey:'after-drain',generation:'next'};await w.acquire(other);await w.release(other);await w.acquire(scope);
   for(const timeout_ms of [0,999,300001,1.5])await assert.rejects(()=>w.command(scope,'exec',{command:'never run',timeout_ms},'bad-'+timeout_ms),(e:any)=>e.code==='INVALID_ARGUMENT');
  });
  await t.test('normal Unicode and literal escape text stay unchanged; invalid keys preserve exact raw data',async()=>{
   const normal={ok:true,stdout:'中文 😀 \\u0000'};assert.deepEqual(prepareWindowsReceipt(normal),{value:normal,paths:[],original:undefined});
   const input=Object.fromEntries([['bad\0key','value'],['bad\\u0000key','other'],['__proto__','safe']]);
   const encoded=prepareWindowsReceipt(input);
   assert.equal(Object.keys(encoded.value).length,3);assert.deepEqual(JSON.parse(encoded.original!.toString()),input);
   await db!.query('SELECT $1::jsonb',[JSON.stringify(encoded.value)]);
  });
 }finally{
  await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});
 }
});
