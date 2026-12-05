import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {WindowsService} from '../src/domains/windows/service.ts';

test('Windows termination preserves applications and files, retires legacy uninstall debt and never queues an uninstaller',{timeout:60000},async()=>{
 const schema='windows_manual_apps_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:loadConfig().database.dsn}),dir=await mkdtemp('/tmp/windows-manual-apps-');let db:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);db=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema});await runMigrations(db);const w=new WindowsService(db,dir);
  const pair=await w.claim((await w.enrollment()).code,'legacy connector'),connection=await w.connect(pair.token,{instance_id:randomUUID(),protocol_version:1,identity:'fixture'});
  await w.heartbeat(pair.token,{epoch:connection.epoch,descriptor:{identity:'fixture',boot_id:'boot',connector_version:'1.2.4.0',desktop:{id:'1:fixture',interactive:true,locked:false},capabilities:{desktop:{state:'supported'},live:{state:'supported'}}}});const device=(await w.devices())[0];
  const x=(await db.query("INSERT INTO explorations(goal) VALUES('fixture') RETURNING id")).rows[0].id;
  const task=Number((await db.query("INSERT INTO tasks(name,goal,exploration_id,status,queued) VALUES('fixture','fixture',$1,'created',true) RETURNING id",[x])).rows[0].id);
  await w.attachTask(task,(await w.putPackage('fixture.exe',Buffer.from('MZfixture'))).id,device.id);await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[task]);
  const intent=Number((await db.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,title) VALUES($1,$2,'intent','running','fixture') RETURNING id",[task,x])).rows[0].id);
  const env=await w.acquire({taskId:task,intentId:intent,actorKey:'worker:fixture',generation:'first'});
  const pull=async()=>{const op:any=await w.pull(pair.token,connection.epoch);assert.ok(op);await w.authorize(pair.token,op.operation_id);return op;};
  const ack=(op:any,extra:any={})=>w.ack(pair.token,op.operation_id,{ok:true,...Object.fromEntries(['environment_id','device_id','fence','control_revision','runtime_generation'].map(k=>[k,op.payload[k]])),...extra});
  const start=await pull();await ack(start);
  const legacy=randomUUID();await db.query("INSERT INTO windows_operations(id,environment_id,task_id,actor_type,actor_key,idempotency_key,kind,payload,params_hash,node_epoch,runtime_generation,fence,control_revision,lease_revision,deadline_at) SELECT $1,environment_id,task_id,'admin','lifecycle','legacy-uninstall','environment.stop',payload,params_hash,node_epoch,runtime_generation,fence,control_revision,lease_revision,now()+interval '1 minute' FROM windows_operations WHERE id=$2",[legacy,start.operation_id]);
  assert.equal(await w.pull(pair.token,connection.epoch),null,'legacy queued uninstall is never dispatched');
  await db.query("UPDATE windows_operations SET state='dispatched' WHERE id=$1",[legacy]);await assert.rejects(()=>w.authorize(pair.token,legacy),(e:any)=>e.code==='OPERATION_DISABLED');await db.query("UPDATE windows_operations SET state='queued' WHERE id=$1",[legacy]);
  await db.query("UPDATE tasks SET status='failed' WHERE id=$1",[task]);await w.cancelTask(task,undefined,'task_aborted');await w.cancelTask(task,undefined,'task_terminal');
  const release=await pull();assert.equal(release.kind,'environment.control');assert.equal(release.payload.end_task,true);assert.equal(release.payload.release_desktop,true);
  await assert.rejects(()=>w.startDeviceControl(device.id,randomUUID()),(e:any)=>e.code==='DEVICE_BUSY');
  await ack(release,{ok:false,reason:'RELEASE_FAILED'});assert.equal((await w.devices())[0].task_id,String(task));
  await w.retryCleanup(env.environment_id);const retry=await pull();assert.equal(retry.kind,'environment.control');await ack(retry);
  let record=(await db.query('SELECT * FROM windows_environments WHERE id=$1',[env.environment_id])).rows[0];assert.equal(record.state,'ended');assert.equal(record.cleanup_result.release_complete,true);assert.equal(record.cleanup_result.applications_preserved,true);assert.equal(record.cleanup_result.files_preserved,true);assert.equal(record.cleanup_result.uninstall_policy,'manual');
  assert.equal(record.cleanup_result.complete,undefined,'must not claim application removal');
  assert.equal((await w.devices())[0].task_id,null);assert.equal((await w.devices())[0].pending_releases.length,0);
  const control=await w.startDeviceControl(device.id,randomUUID());
  // Older blocked-uninstall records already have a verified desktop release.
  await db.query("UPDATE windows_environments SET state='quarantined',last_error='MANUAL_UNINSTALL_REQUIRED',cleanup_result='{}' WHERE id=$1",[env.environment_id]);
  await db.query("INSERT INTO windows_cleanup_jobs(environment_id,task_id,state,reason,last_error) VALUES($1,$2,'blocked','task_stopped','MANUAL_UNINSTALL_REQUIRED')",[env.environment_id,task]);
  await w.maintain();record=(await db.query('SELECT * FROM windows_environments WHERE id=$1',[env.environment_id])).rows[0];assert.equal(record.state,'ended');assert.equal(record.cleanup_result.applications_preserved,true);assert.equal((await db.query('SELECT state FROM windows_cleanup_jobs WHERE environment_id=$1',[env.environment_id])).rows[0].state,'done');
  assert.equal(await w.pull(pair.token,connection.epoch),null,'already released legacy debt requires no Windows command');assert.equal((await w.liveDevice(device.id,control.control_id)).can_control,true);
  assert.equal((await db.query("SELECT count(*) FROM windows_operations WHERE kind='environment.stop' AND state<>'cancelled'")).rows[0].count,'0','stop, retry and migration never queue uninstall-capable operations');
  await w.prepareTaskDeletion(task);assert.equal((await w.taskView(task)).used,false,'uninstalled state cannot block deleting task');assert.equal((await w.liveDevice(device.id,control.control_id)).can_control,true,'task deletion preserves independent manual control');await w.stopDeviceControl(device.id,control.control_id);
 }finally{await db?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
