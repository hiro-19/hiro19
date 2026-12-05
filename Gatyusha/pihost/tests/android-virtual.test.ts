import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {AndroidService,androidOptions} from '../src/domains/android/service.ts';
// @ts-ignore Native connector module.
import {PlatformRuntime} from '../../android-runtime/connector/platform.mjs';

const dsn=process.env.GATYUSHA_ANDROID_TEST_DSN||loadConfig().database.dsn;
test('virtual device lifecycle uses validated owning node, durable idempotent job and actual boot/stop proof',{skip:!dsn},async()=>{
 const schema='android_virtual_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const a=new AndroidService(pool,androidOptions({enabled:true}));
  const code=await a.connector.issue(undefined,'platform'),node=await a.connector.claim(code.code);assert.equal(node.kind,'platform');
  const c=await a.channel.connect(node.token,{instance_id:randomUUID(),protocol_version:2});
  const profile={key:'test_image',name:'API34 fixture',api_level:34,abi:'x86_64',image_digest:'a'.repeat(64),validation:{boot_completed:'1',sdk:34,abi:'x86_64'}};
  await assert.rejects(()=>a.virtual.profiles(node.token,[{...profile,validation:{boot_completed:'0'}}]),e=>(e as any).code==='PROFILE_NOT_READY');
  const registered=await a.virtual.profiles(node.token,[profile]);const input={name:'virtual test',profile_id:registered.profiles[0],idempotency_key:randomUUID()};
  const [first,duplicate]=await Promise.all([a.devices.createVirtual(input),a.devices.createVirtual(input)]);assert.equal(first.id,duplicate.id);assert.equal(first.lifecycle,'creating');
  assert.equal((await pool.query('SELECT count(*)::int n FROM android_device_jobs')).rows[0].n,1);
  await assert.rejects(()=>a.devices.createVirtual({...input,name:'different'}),e=>(e as any).code==='IDEMPOTENCY_CONFLICT');
  const job=await a.virtual.pull(node.token,c.connection_epoch);assert.ok(job);assert.equal((await a.virtual.authorize(node.token,job.job_id)).device_id,first.id);
  const result={ok:true,job_id:job.job_id,device_id:first.id,descriptor:{serial:'emulator-5554',boot_completed:'1',sdk:34,abi:'x86_64',identity:'virtualphysical',runtime_key:'boot-v1'}};
  await assert.rejects(()=>a.virtual.ack(node.token,job.job_id,{...result,descriptor:{...result.descriptor,boot_completed:'0'}}),e=>(e as any).code==='PROFILE_NOT_READY');
  await a.virtual.ack(node.token,job.job_id,result);await a.virtual.ack(node.token,job.job_id,result);
  const ready=await a.devices.get(first.id);assert.equal(ready.lifecycle,'ready');assert.equal(ready.runtime_generation,1);
  const selection=await a.selection.view();await a.selection.set({device_id:first.id,expected_revision:selection.revision});
  const removing=await a.devices.softDelete(first.id,ready.revision);assert.equal(removing.lifecycle,'deleting');assert.equal(removing.removed,false);
  const destroy=await a.virtual.pull(node.token,c.connection_epoch);assert.equal(destroy?.kind,'destroy');
  await assert.rejects(()=>a.virtual.ack(node.token,destroy!.job_id,{ok:true,job_id:destroy!.job_id,device_id:first.id}),e=>(e as any).code==='CLEANUP_PENDING');
  await a.virtual.ack(node.token,destroy!.job_id,{ok:true,job_id:destroy!.job_id,device_id:first.id,stopped:true});
  assert.equal((await a.devices.get(first.id)).removed,true);assert.equal((await a.selection.view()).selected_device_id,first.id);
  const redroid={...profile,key:'redroid12',runtime:'redroid',name:'Container Android'};
  const rr=await a.virtual.profiles(node.token,[redroid]);
  const rd=await a.devices.createVirtual({name:'container',profile_id:rr.profiles[0],idempotency_key:randomUUID()});
  const rj=await a.virtual.pull(node.token,c.connection_epoch);assert.equal(rj?.payload.runtime,'redroid');
  const proof={ok:true,job_id:rj!.job_id,device_id:rd.id,descriptor:{...result.descriptor,serial:'127.0.0.1:15555',runtime_key:'boot:init:123',abis:['x86_64','arm64-v8a']}};
  await assert.rejects(()=>a.virtual.ack(node.token,rj!.job_id,{...proof,descriptor:{...proof.descriptor,serial:'10.10.10.1:5555'}}),e=>(e as any).code==='PROFILE_NOT_READY');
  await a.virtual.ack(node.token,rj!.job_id,proof);
  await a.channel.heartbeat(node.token,{epoch:c.connection_epoch,protocol_version:2,discovery_ok:true,devices:{'127.0.0.1:15555':{...proof.descriptor,state:'device'}}});
  const real=await a.devices.get(rd.id);assert.equal(real.lifecycle,'ready');assert.deepEqual(real.transport.abis,['x86_64','arm64-v8a']);

 }finally{if(pool)await pool.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});
test('platform node local job ledger deduplicates in-flight effects and never replays an unknown job',async()=>{
 let effects=0;const store:any={value:{},save:async()=>{}},job={job_id:randomUUID(),device_id:randomUUID(),kind:'create',payload:{profile_key:'test',image_digest:'digest'}};
 const runtime=new PlatformRuntime({adb:{},store,client:{request:async()=>job},root:'/tmp/test-platform'});
 runtime.start=async()=>{effects++;await new Promise(r=>setTimeout(r,10));return{boot_completed:'1'};};
 const results=await Promise.all([runtime.execute(job,{test:{image_digest:'digest'}}),runtime.execute(job,{test:{image_digest:'digest'}})]);assert.equal(effects,1);assert.deepEqual(results[0],results[1]);
 await runtime.execute(job,{});assert.equal(effects,1);
 const unknown={...job,job_id:randomUUID(),query_only:true};assert.equal((await runtime.execute(unknown,{})).reason,'UNKNOWN_OUTCOME');assert.equal(effects,1);
});
