import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {AndroidService,androidOptions} from '../src/domains/android/service.ts';
// @ts-ignore Native connector modules, no device is used in these fixtures.
import {main} from '../../android-runtime/connector/connector.mjs';
// @ts-ignore
import {LiveChannel} from '../../android-runtime/connector/live.mjs';
// @ts-ignore
import {Adb} from '../../android-runtime/connector/adb.mjs';
// @ts-ignore
import {AndroidRuntime} from '../../android-runtime/connector/runtime.mjs';
// @ts-ignore
import {reconnectRequest} from '../../android-runtime/connector/reconnect.mjs';

test('connector survives setup/poll failures and a lost ack without repeating the ledgered device effect',{timeout:15000},async()=>{
 const dir=await mkdtemp('/tmp/android-reconnect-'),controller=new AbortController();
 const fetch=globalThis.fetch,live=LiveChannel.prototype.connect,adb=Adb.prototype.run,perform=AndroidRuntime.prototype.perform;
 const ids={operation_id:randomUUID(),device_id:randomUUID(),session_id:randomUUID()};
 const payload={...ids,identity:'owned',serial:'OWNED',params_hash:'fixture-hash',runtime_generation:1,fence_epoch:'1',control_revision:'1',control_owner:'worker',deadline_at:new Date(Date.now()+60000).toISOString(),retain_until_release:true};
 let connects=0,polls=0,acks=0,effects=0;const instances=new Set<string>();
 const timer=setTimeout(()=>controller.abort(),12000);
 try{
  await writeFile(dir+'/connection.json',JSON.stringify({base_url:'http://fixture.invalid',token:'fixture',node_id:randomUUID()}));
  LiveChannel.prototype.connect=function(){};
  Adb.prototype.run=async()=>({stdout:'List of devices attached\n',code:0});
  AndroidRuntime.prototype.perform=async()=>{effects++;return{ok:true,boot_completed:'1'};};
  globalThis.fetch=(async(url:any,options:any)=>{
   const route=new URL(String(url)).pathname,body=JSON.parse(options.body??'{}');
   if(route.endsWith('/connect')){instances.add(body.instance_id);connects++;return connects===1?new Response('<bad gateway>',{status:503}):Response.json({connection_epoch:'7'});}
   if(route.endsWith('/heartbeat'))return Response.json({bindings:[{device_id:ids.device_id,identity:'owned',runtime_generation:1,transport:{serial:'OWNED'}}],grants:[{...ids,runtime_generation:1,control_owner:'worker',control_revision:'1',fence_epoch:'1',lease_remaining_ms:60000}],forgotten_sessions:[]});
   if(route.endsWith('/pull')){
    polls++;if(polls===1)throw new TypeError('fixture socket reset');
    if(polls===2)return Response.json({command:{command_id:randomUUID(),kind:'session_start',payload,query_only:false}});
    return Response.json({command:{command_id:randomUUID(),kind:'session_start',payload,query_only:true}});
   }
   if(route.endsWith('/authorize'))return Response.json({kind:'session_start',payload,lease_remaining_ms:60000});
   if(route.endsWith('/ack')){acks++;if(acks===1)throw new TypeError('lost ack response');controller.abort();return Response.json({ok:true});}
   throw new Error('Unexpected '+route);
  }) as typeof globalThis.fetch;
  await main(['run','--state',dir+'/connection.json'],{signal:controller.signal});
  assert.equal(connects,2);assert.equal(instances.size,1,'setup retries keep the same node process identity');
  assert.ok(polls>=3);assert.equal(acks,2);assert.equal(effects,1,'query-only redelivery returns the original receipt');
  const ledger=JSON.parse(await readFile(dir+'/connection.json.ledger.json','utf8'));
  assert.equal(ledger.operations[ids.operation_id].state,'succeeded');
  await assert.rejects(readFile(dir+'/connection.json.lock'),{code:'ENOENT'});
 }finally{clearTimeout(timer);controller.abort();globalThis.fetch=fetch;LiveChannel.prototype.connect=live;Adb.prototype.run=adb;AndroidRuntime.prototype.perform=perform;await rm(dir,{recursive:true,force:true});}
});

test('revoked/stale binding does not reconnect, and shutdown interrupts a connection backoff',async()=>{
 for(const status of [401,403,409]){
  let attempts=0;const signal=new AbortController().signal;
  await assert.rejects(()=>reconnectRequest({request:async()=>{attempts++;throw Object.assign(new Error('unauthorized'),{status});}},'/api/android/node-channel/pull',{},signal));
  assert.equal(attempts,1);
 }
 const controller=new AbortController();let attempts=0;
 const work=reconnectRequest({request:async()=>{attempts++;throw new TypeError('offline');}},'/api/android/node-channel/connect',{},controller.signal);
 await new Promise(r=>setTimeout(r,20));controller.abort();await assert.rejects(work);assert.equal(attempts,1);
 await assert.rejects(()=>reconnectRequest({request:async()=>assert.fail('effect must not be called')},'/api/android/node-channel/commands/fixture/authorize',{},new AbortController().signal),/不能重试/);
});

test('Android receipts preserve exact unsupported Unicode, remain idempotent, and complete lifecycle atomically',{timeout:60000},async()=>{
 const dsn=loadConfig().database.dsn;assert.match(new URL(dsn).pathname,/test/i);
 const schema='android_receipts_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});await admin.query('CREATE SCHEMA '+schema);
 const db=new Pool({connectionString:dsn,options:'-c search_path='+schema}),dir=await mkdtemp('/tmp/android-receipts-');
 try{
  await runMigrations(db);const service=new AndroidService(db,androidOptions({enabled:true,dataDir:dir}));
  const exploration=(await db.query("INSERT INTO explorations(goal) VALUES('receipt fixture') RETURNING id")).rows[0].id;
  const task=Number((await db.query("INSERT INTO tasks(name,goal,status,exploration_id) VALUES('receipt','local','running',$1) RETURNING id",[exploration])).rows[0].id);
  const intent=Number((await db.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,state) VALUES($1,$2,'intent','local','running') RETURNING id",[task,exploration])).rows[0].id);
  const issued=await service.connector.issue(),pair=await service.connector.claim(issued.code),connected=await service.channel.connect(pair.token,{instance_id:randomUUID(),protocol_version:2});
  await service.channel.heartbeat(pair.token,{protocol_version:2,epoch:connected.connection_epoch,devices:{OWNED:{state:'device',identity:createHash('sha256').update('fixture').digest('hex'),runtime_key:'fixture-boot',model:'fixture',sdk:34,abi:'x86_64'}},discovery_ok:true});
  const imported=await service.connector.importDevice(pair.node_id,{serial:'OWNED',name:'fixture'}),selected=await service.selection.view();
  await service.selection.set({device_id:(imported.device as any).id,expected_revision:selected.revision});
  await service.broker.acquire({taskId:task,intentId:intent,actorKey:'fixture',idempotencyKey:'once',hostGeneration:'fixture'});
  const cmd=(await service.channel.pull(pair.token,connected.connection_epoch))!,p=cmd.payload;
  const bind={operation_id:p.operation_id,device_id:p.device_id,session_id:p.session_id,fence_epoch:p.fence_epoch,control_revision:p.control_revision,runtime_generation:p.runtime_generation};
  const unusual={'original\0key':'one\0two\ud800','original\\u0000key':'literal\\u0000','normal':'中文🙂',ok:true,boot_completed:'1',...bind};
  assert.equal((await service.channel.ack(pair.token,cmd.command_id,'acked',unusual)).state,'acked');
  assert.equal((await service.channel.ack(pair.token,cmd.command_id,'acked',unusual)).state,'acked');
  await assert.rejects(()=>service.channel.ack(pair.token,cmd.command_id,'acked',{...unusual,normal:'changed'}),e=>(e as any).code==='IDEMPOTENCY_CONFLICT');
  const op=(await db.query('SELECT * FROM android_operations WHERE id=$1',[p.operation_id])).rows[0];
  assert.equal(op.state,'succeeded');assert.equal(op.result_ref.normal,'中文🙂');
  assert.equal(Buffer.from(op.result_encoding.original_json_base64,'base64').toString('utf8'),JSON.stringify(unusual));
  assert.equal((await db.query('SELECT state FROM android_sessions WHERE id=$1',[p.session_id])).rows[0].state,'running');
  await service.broker.cancelTask(task);const stop=(await service.channel.pull(pair.token,connected.connection_epoch))!,sp=stop.payload;
  const cleanup={ok:false,reason:'CLEANUP\0FAILED\ud800',...Object.fromEntries(Object.keys(bind).map(k=>[k,k==='operation_id'?sp.operation_id:sp[k]]))};
  await service.channel.ack(pair.token,stop.command_id,'failed',cleanup);
  const failed=(await db.query('SELECT state,result_encoding FROM android_operations WHERE id=$1',[sp.operation_id])).rows[0];assert.equal(failed.state,'failed');assert.ok(failed.result_encoding);
  assert.equal((await db.query('SELECT state FROM android_sessions WHERE id=$1',[sp.session_id])).rows[0].state,'quarantined','encoding cannot turn failed cleanup into success');
 }finally{await db.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
