import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {WindowsService} from '../src/domains/windows/service.ts';

test('Windows management preserves names, defaults and exclusive desktop ownership',{timeout:60000},async()=>{
 const schema='windows_devices_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:loadConfig().database.dsn}),dir=await mkdtemp('/tmp/windows-devices-');let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema});await runMigrations(db);const w=new WindowsService(db,dir);
  const p=await w.claim((await w.enrollment()).code,'Office VM');let devices=await w.devices();assert.equal(devices.length,1,'enrollment is visible before run');const d=devices[0];assert.equal(d.state,'offline');
  await w.renameDevice(d.id,'  Windows test desk  ');assert.equal((await w.devices())[0].name,'Windows test desk');
  await assert.rejects(()=>w.renameDevice(d.id,'\n'),(e:any)=>e.code==='INVALID_ARGUMENT');
  const connection=await w.connect(p.token,{instance_id:randomUUID(),protocol_version:1,identity:'test-machine'});
  const beat=()=>w.heartbeat(p.token,{epoch:connection.epoch,descriptor:{identity:'test-machine',boot_id:'boot-1',desktop:{id:'2:user',interactive:true,locked:false,bounds:{x:0,y:0,width:1280,height:800}},capabilities:{desktop:{state:'supported'},live:{state:'supported'}}}});
  await beat();devices=await w.devices();assert.equal(devices.length,1,'first heartbeat updates placeholder');assert.equal(devices[0].id,d.id);assert.equal(devices[0].name,'Windows test desk','heartbeat preserves alias');
  await w.select(d.id,(await w.selection()).revision);assert.equal((await w.selection()).ready,true);
  await w.select(null,(await w.selection()).revision);assert.equal((await w.selection()).selected_device_id,null);
  await w.select(d.id,(await w.selection()).revision);await assert.rejects(()=>w.select(null,'0'),(e:any)=>e.code==='CONFIG_REVISION_CONFLICT');
  assert.equal((await w.liveDevice(d.id)).can_control,false);
  const key=randomUUID(),c=await w.startDeviceControl(d.id,key);assert.equal((await w.startDeviceControl(d.id,key)).control_id,c.control_id,'retries are idempotent');
  await assert.rejects(()=>w.startDeviceControl(d.id,randomUUID()),(e:any)=>e.code==='DEVICE_BUSY');
  assert.equal((await w.liveDevice(d.id,c.control_id)).can_control,true);assert.equal((await w.liveDevice(d.id,randomUUID())).can_control,false);
  assert.equal(await w.renewDeviceControl(d.id,c.control_id),true);assert.equal((await w.devices())[0].can_delete,false);assert.match((await w.devices())[0].delete_block_reason,/人工控制/);await assert.rejects(()=>w.forgetDevice(d.id),(e:any)=>e.code==='DEVICE_BUSY');
  const x=(await db.query("INSERT INTO explorations(goal) VALUES('fixture') RETURNING id")).rows[0].id;
  const task=Number((await db.query("INSERT INTO tasks(name,goal,exploration_id,status,queued) VALUES('fixture','fixture',$1,'created',true) RETURNING id",[x])).rows[0].id);
  const pkg=await w.putPackage('test.exe',Buffer.from('MZtest'));await w.attachTask(task,pkg.id,d.id);await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[task]);
  const intentId=Number((await db.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','fixture') RETURNING id",[task,x])).rows[0].id);
  const scope={taskId:task,intentId,actorKey:'worker:fixture',generation:'fixture'};
  await assert.rejects(()=>w.acquire(scope),(e:any)=>e.code==='DEVICE_BUSY','task cannot overlap idle human control');
  await w.stopDeviceControl(d.id,randomUUID());assert.equal((await w.liveDevice(d.id,c.control_id)).can_control,true,'wrong lease cannot release control');
  await db.query("UPDATE windows_device_controls SET expires_at=now()-interval '1 second' WHERE id=$1",[c.control_id]);assert.equal(await w.renewDeviceControl(d.id,c.control_id),false);assert.equal((await w.liveDevice(d.id,c.control_id)).can_control,false);
  await assert.rejects(()=>w.forgetDevice(d.id),(e:any)=>e.code==='DEVICE_BUSY','queued/active target prevents deletion');
  assert.equal((await w.devices())[0].can_delete,false);assert.match((await w.devices())[0].delete_block_reason,new RegExp('#'+task));
  const env=await w.acquire(scope);await w.select(null,(await w.selection()).revision);assert.equal((await db.query('SELECT device_id FROM windows_environments WHERE id=$1',[env.environment_id])).rows[0].device_id,d.id,'changing default leaves task target fixed');
  await assert.rejects(()=>w.startDeviceControl(d.id,randomUUID()),(e:any)=>e.code==='DEVICE_BUSY');
  await db.query("UPDATE windows_environments SET state='ended' WHERE id=$1",[env.environment_id]);await db.query("UPDATE tasks SET status='running',paused=true WHERE id=$1",[task]);await w.select(d.id,(await w.selection()).revision);
  assert.equal((await w.devices())[0].can_delete,true,'paused historical task with an ended Windows environment is not a device owner');assert.equal((await w.devices())[0].delete_block_reason,null);
  const admittedNode=await w.authenticate(p.token);
  await w.forgetDevice(d.id);assert.equal((await w.devices()).length,0);assert.equal((await w.selection()).selected_device_id,null);await assert.rejects(()=>w.authenticate(p.token),(e:any)=>e.code==='NODE_UNAUTHORIZED');
  const authenticate=w.authenticate;w.authenticate=async()=>admittedNode;
  try{
    await assert.rejects(()=>w.connect(p.token,{instance_id:randomUUID(),protocol_version:1,identity:'test-machine'}),(e:any)=>e.code==='NODE_UNAUTHORIZED','a reconnect authenticated before deletion cannot revive revoked credentials');
    await assert.rejects(()=>beat(),(e:any)=>e.code==='NODE_UNAUTHORIZED','a heartbeat authenticated before deletion cannot revive the device');
  }finally{w.authenticate=authenticate;}
  assert.equal((await db.query('SELECT status,paused FROM tasks WHERE id=$1',[task])).rows[0].status,'running','deleting the device preserves task history and state');
  assert.equal((await db.query('SELECT count(*) FROM windows_task_targets WHERE task_id=$1',[task])).rows[0].count,'1','historical target is retained for audit');
 }finally{await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
