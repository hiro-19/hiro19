import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {WindowsService} from '../src/domains/windows/service.ts';

test('Web UAC changes require explicit versioned requests, exact original recovery and verified node receipts',{timeout:60000},async()=>{
 const schema='windows_uac_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:loadConfig().database.dsn}),dir=await mkdtemp('/tmp/windows-uac-tests-');let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema});await runMigrations(db);const w=new WindowsService(db,dir);
  const claim=await w.claim((await w.enrollment()).code,'UAC fixture'),connection=await w.connect(claim.token,{instance_id:randomUUID(),protocol_version:1,identity:'uac-fixture'}),device=(await w.devices())[0];
  const original={exists:true,value:2,kind:'DWord'},initial:any={state:'available',value:original,uac_enabled:true,secure_desktop:1,automatic_approval:false,can_configure:true,backup:null,revision:'a'.repeat(64)};
  let policy:any=structuredClone(initial),supported=true;
  const beat=()=>w.heartbeat(claim.token,{epoch:connection.epoch,descriptor:{identity:'uac-fixture',uac_policy:policy,capabilities:{uac_policy:{state:supported?'supported':'unsupported'}}}});
  const node=()=>w.authenticate(claim.token);
  const request=(action='enable',key=randomUUID(),rev=policy.revision)=>w.uac.request(device.id,action,key,rev);
  const rejects=async(fn:()=>Promise<unknown>,code:string)=>assert.rejects(fn,(e:any)=>e.code===code,code);
  await beat();await w.uac.status(device.id);assert.equal((await db.query('SELECT count(*) FROM windows_device_operations')).rows[0].count,'0','opening settings never queues a write');
  supported=false;await beat();await rejects(()=>request(),'CONNECTOR_UPGRADE_REQUIRED');supported=true;
  policy.can_configure=false;await beat();await rejects(()=>request(),'ADMINISTRATOR_REQUIRED');policy.can_configure=true;
  await beat();await rejects(()=>request('enable',randomUUID(),'b'.repeat(64)),'CONFIG_REVISION_CONFLICT');await rejects(()=>request('restore'),'UAC_BACKUP_MISSING');
  policy.uac_enabled=false;await beat();await rejects(()=>request(),'UAC_DISABLED');policy.uac_enabled=true;await beat();
  await db.query("UPDATE windows_nodes SET last_seen_at=now()-interval '1 minute' WHERE id=$1",[(await node()).id]);await rejects(()=>request(),'NODE_OFFLINE');await beat();
  const key=randomUUID(),queued=await request('enable',key);assert.equal((await request('enable',key)).operation_id,queued.operation_id);await rejects(()=>request('restore',key),'IDEMPOTENCY_CONFLICT');
  await rejects(()=>request(),'CONFIGURATION_PENDING');await rejects(()=>w.forgetDevice(device.id),'CONFIGURATION_PENDING');
  assert.equal((await w.uac.status(device.id)).current.automatic_approval,false,'acceptance must not optimistically change actual state');
  const command:any=await w.pull(claim.token,connection.epoch);assert.equal(command.scope,'device');assert.equal(command.operation_id,queued.operation_id);await w.uac.authorize(await node(),queued.operation_id);
  await rejects(()=>w.uac.authorize({id:randomUUID(),epoch:connection.epoch},queued.operation_id),'OPERATION_EXPIRED');
  const enabled={...initial,value:{exists:true,value:0,kind:'DWord'},automatic_approval:true,backup:{original,capturedAt:new Date().toISOString(),operationId:queued.operation_id},revision:'b'.repeat(64)};
  const receipt=(id:string,before:any,after:any)=>({operation_id:id,device_id:device.id,node_epoch:String(connection.epoch),ok:true,verified:true,changed_key:'ConsentPromptBehaviorAdmin',before,after});
  const success=receipt(queued.operation_id,initial,enabled);await rejects(async()=>w.uac.ack(await node(),queued.operation_id,{...success,device_id:randomUUID()}),'RESULT_BINDING_MISMATCH');
  assert.equal((await w.uac.ack(await node(),queued.operation_id,success)).state,'succeeded');assert.equal((await w.uac.ack(await node(),queued.operation_id,success)).state,'succeeded');
  await rejects(async()=>w.uac.ack(await node(),queued.operation_id,{...success,verified:false}),'IDEMPOTENCY_CONFLICT');
  assert.equal((await w.uac.status(device.id)).current.automatic_approval,false,'only heartbeat reports current device state');
  policy=enabled;await beat();assert.equal((await w.uac.status(device.id)).current.backup.original.value,2);
  const restore=await request('restore');await w.pull(claim.token,connection.epoch);await w.uac.authorize(await node(),restore.operation_id);
  const restored={...enabled,value:original,automatic_approval:false,revision:'c'.repeat(64)};
  assert.equal((await w.uac.ack(await node(),restore.operation_id,receipt(restore.operation_id,enabled,restored))).state,'succeeded','restores original 2 instead of guessing default 5');
  policy=restored;await beat();assert.equal((await w.uac.status(device.id)).history.length,2,'enable and restore remain in audit history');
  for(const mutate of [(v:any)=>{v.after.secure_desktop=0;},(v:any)=>{v.after.backup.original.value=5;},(v:any)=>{v.verified=false;},(v:any)=>{v.before.value.value=5;}]){
   const op=await request();await w.pull(claim.token,connection.epoch);await w.uac.authorize(await node(),op.operation_id);const bad=receipt(op.operation_id,structuredClone(restored),structuredClone(enabled));mutate(bad);
   assert.equal((await w.uac.ack(await node(),op.operation_id,bad)).state,'failed','wrong backup, protected settings or unverified readback must fail');
  }
  const expired=await request();await db.query("UPDATE windows_device_operations SET deadline_at=now()-interval '1 second' WHERE id=$1",[expired.operation_id]);await w.uac.status(device.id);assert.equal((await db.query('SELECT state FROM windows_device_operations WHERE id=$1',[expired.operation_id])).rows[0].state,'failed');
  const reconnect=await request();const next=await w.connect(claim.token,{instance_id:randomUUID(),protocol_version:1,identity:'uac-fixture'});assert.equal(await w.pull(claim.token,next.epoch),null);assert.equal((await db.query('SELECT state FROM windows_device_operations WHERE id=$1',[reconnect.operation_id])).rows[0].state,'cancelled','reconnect cannot silently apply old authorized requests');
 }finally{await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
