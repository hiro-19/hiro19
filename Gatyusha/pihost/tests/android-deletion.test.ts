import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm,access,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {AndroidService,androidOptions} from '../src/domains/android/service.ts';
// @ts-ignore Native connector module.
import {forgetCompletedSessions} from '../../android-runtime/connector/connector.mjs';

const dsn=process.env.GATYUSHA_ANDROID_TEST_DSN||loadConfig().database.dsn;
test('task deletion erases Android rows/files only after cleanup, retains the selected device, and cascades creation metadata',{skip:!dsn},async()=>{
 const schema='android_delete_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});const dir=await mkdtemp(path.join(tmpdir(),'android-delete-'));let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const a=new AndroidService(pool,androidOptions({enabled:true,dataDir:dir}));
  const task=Number((await pool.query("INSERT INTO tasks(name,goal,status) VALUES('deletion regression','owned APK','done') RETURNING id")).rows[0].id);
  const device=randomUUID(),sid=randomUUID();
  await pool.query("INSERT INTO android_devices(id,kind,name,stable_identity,lifecycle,connection_state) VALUES($1,'phone','keep this device','owned-phone','ready','online')",[device]);
  await pool.query("UPDATE android_selection SET selected_device_id=$1 WHERE scope_key='deployment'",[device]);
  await pool.query("INSERT INTO android_sessions(id,device_id,selection_revision,task_id,runtime_generation,state,control_owner,control_revision,cleanup_result) VALUES($1,$2,1,$3,1,'failed','none',1,'{}')",[sid,device,task]);
  const file=await a.artifacts.put({taskId:task,intentId:0,sessionId:sid,deviceId:device,kind:'logcat',mime:'text/plain'},Buffer.from('owned device logs'));
  await assert.rejects(()=>a.prepareTaskDeletion(task),e=>(e as any).code==='CLEANUP_PENDING');await access(path.join(a.artifacts.root,file.id));
  await pool.query("UPDATE android_sessions SET state='ended',cleanup_result='{\"complete\":true}' WHERE id=$1",[sid]);
  const pairing=await a.connector.claim((await a.connector.issue()).code),connected=await a.channel.connect(pairing.token,{instance_id:randomUUID(),protocol_version:2});
  const before=await a.channel.heartbeat(pairing.token,{protocol_version:2,epoch:connected.connection_epoch,devices:{},completed_sessions:[sid]});assert.deepEqual(before.forgotten_sessions,[]);
  await a.prepareTaskDeletion(task);await assert.rejects(()=>access(path.join(a.artifacts.root,file.id)));assert.equal((await a.selection.view()).selected_device_id,device);
  assert.equal((await pool.query('SELECT count(*)::int n FROM android_sessions WHERE task_id=$1',[task])).rows[0].n,0);
  const after=await a.channel.heartbeat(pairing.token,{protocol_version:2,epoch:connected.connection_epoch,devices:{},completed_sessions:[sid]});assert.deepEqual(after.forgotten_sessions,[sid]);
  await pool.query('INSERT INTO android_apk_task_requests(idempotency_key,params_hash,task_id) VALUES($1,$2,$3)',[randomUUID(),'hash',task]);await pool.query('DELETE FROM tasks WHERE id=$1',[task]);assert.equal((await pool.query('SELECT count(*)::int n FROM android_apk_task_requests')).rows[0].n,0);
  const pending=randomUUID();await pool.query('INSERT INTO android_task_file_cleanup(artifact_id,task_id) VALUES($1,$2)',[pending,task]);await writeFile(path.join(a.artifacts.root,pending),'orphan from interrupted file erasure');await a.cleanDeletedTaskFiles();assert.equal((await pool.query('SELECT count(*)::int n FROM android_task_file_cleanup')).rows[0].n,0);await assert.rejects(()=>access(path.join(a.artifacts.root,pending)));
 }finally{if(pool)await pool.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
test('connector forgets deleted, cleaned sessions without dropping active ledgers or the device fence',async()=>{
 const done=randomUUID(),active=randomUUID(),device=randomUUID();
 const store={value:{sessions:{[done]:{cleaned:true},[active]:{cleaned:false}},operations:{doneOp:{binding:{session_id:done}},activeOp:{binding:{session_id:active}}},devices:{[device]:{fence_epoch:'9007199254740997',session_id:active}}},save:async()=>{}};
 await forgetCompletedSessions(store,[done,active]);assert.equal(store.value.sessions[done],undefined);assert.ok(store.value.sessions[active]);assert.equal(store.value.operations.doneOp,undefined);assert.ok(store.value.operations.activeOp);assert.equal(store.value.devices[device].fence_epoch,'9007199254740997');
});
