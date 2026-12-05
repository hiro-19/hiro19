import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {AndroidError} from './errors.ts';
import {AndroidExecution,type CommandInput} from './execution.ts';
import {assertAndroidNetwork,assertTask,event,transaction} from './contracts.ts';
import {loginHoldSQL} from './login-state.ts';
import {taskActions} from '../tasks/action-pause.ts';
import {retainTaskDevice,retentionSQL} from './retention.ts';
import path from 'node:path';

export interface AcquireInput {taskId:number;intentId:number;actorKey:string;idempotencyKey:string;deadlineAt?:string;hostGeneration?:string}
export interface AcquireResult {state:string;device_id:string;selection_revision:string;request_id:string;session_id?:string;queue_position?:number;reason_code?:string;retry_after_ms?:number}
const live=['starting','running','paused','recovering','stopping','cleaning','quarantined'];
export class AndroidBroker {
 readonly execution:AndroidExecution;
 private onSuspended?:(taskId:number)=>void|Promise<void>;
 bindSuspension(fn:(taskId:number)=>void|Promise<void>){this.onSuspended=fn;}
 constructor(readonly pool:Pool,public leaseSeconds=30,private artifactRoot?:string){this.execution=new AndroidExecution(pool);}
 async acquire(input:AcquireInput):Promise<AcquireResult>{
  return transaction(this.pool,async c=>{
   const config=(await c.query("SELECT * FROM android_selection WHERE scope_key='deployment' FOR UPDATE")).rows[0];
   if(!config?.selected_device_id)throw new AndroidError('ANDROID_NOT_CONFIGURED','请先在设备管理选择测试设备',409);
   const device=(await c.query('SELECT * FROM android_devices WHERE id=$1 FOR UPDATE',[config.selected_device_id])).rows[0];
   await assertTask(c,input.taskId,input.intentId);await assertAndroidNetwork(c,input.taskId);
   await this.adoptLoginSession(c,input);await this.adoptRetainedSession(c,input);
   if(!device||device.deleted_at)throw new AndroidError('DEVICE_REMOVED','配置设备已移除',410);
   if(input.deadlineAt&&(!Number.isFinite(Date.parse(input.deadlineAt))||Date.parse(input.deadlineAt)<=Date.now()))throw new AndroidError('OPERATION_EXPIRED','设备申请已过期',409);
   if(!input.actorKey||!input.idempotencyKey)throw new AndroidError('INVALID_ARGUMENT','缺少申请身份',400);
   const prior=(await c.query('SELECT * FROM android_device_requests WHERE actor_key=$1 AND idempotency_key=$2',[input.actorKey,input.idempotencyKey])).rows[0];
   if(prior){
    const session=(await c.query('SELECT id,state FROM android_sessions WHERE request_id=$1',[prior.id])).rows[0];
    return{state:session?.state??prior.state,device_id:prior.device_id,selection_revision:String(prior.selection_revision),request_id:prior.id,...(session?{session_id:session.id}:{})};
   }
   const queued=(await c.query("SELECT * FROM android_device_requests WHERE task_id=$1 AND intent_id=$2 AND actor_key=$3 AND state IN ('queued','waiting_device') AND deadline_at>now() ORDER BY queue_seq LIMIT 1",[input.taskId,input.intentId,input.actorKey])).rows[0];
   if(queued)return{state:queued.state,device_id:queued.device_id,selection_revision:String(queued.selection_revision),request_id:queued.id,reason_code:'DEVICE_BUSY',retry_after_ms:2000};
   const mine=(await c.query(`SELECT s.id,s.state,s.device_id,s.selection_revision,s.request_id,s.host_generation FROM android_sessions s WHERE task_id=$1 AND intent_id=$2 AND actor_key=$3 AND state=ANY($4::text[])`,[input.taskId,input.intentId,input.actorKey,live])).rows[0];
   if(mine){
    if(input.hostGeneration&&mine.host_generation&&mine.host_generation!==input.hostGeneration&&!['stopping','cleaning','quarantined'].includes(mine.state)){
     const lease=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[mine.device_id])).rows[0];
     const session=(await c.query('SELECT * FROM android_sessions WHERE id=$1 FOR UPDATE',[mine.id])).rows[0];
     if(lease?.session_id===mine.id){await this.beginCleanup(c,session,lease,'worker_generation_changed');mine.state='stopping';}
    }
    return{state:mine.state,device_id:mine.device_id,selection_revision:String(mine.selection_revision),request_id:mine.request_id,session_id:mine.id};
   }
   if(device.lifecycle!=='ready'||device.connection_state!=='online')throw new AndroidError('DEVICE_OFFLINE','配置设备离线或尚未就绪，不会改用其他设备',503,{device_id:device.id},true);
   await this.assertNode(c,device.node_id);
   await c.query('INSERT INTO android_device_leases(device_id) VALUES($1) ON CONFLICT DO NOTHING',[device.id]);
   const lease=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[device.id])).rows[0];
   if(lease.state==='quarantined')throw new AndroidError('DEVICE_QUARANTINED','设备待清理，请恢复连接后重试清理',409);
   const id=randomUUID();const state=lease.state==='free'?'starting':'queued';
   const r=(await c.query(`INSERT INTO android_device_requests(id,device_id,selection_revision,task_id,intent_id,actor_key,state,deadline_at,idempotency_key,worker_generation)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,[id,device.id,String(config.revision),input.taskId,input.intentId,input.actorKey,state,input.deadlineAt??new Date(Date.now()+300000).toISOString(),input.idempotencyKey,input.hostGeneration??''])).rows[0];
   if(state==='queued'){
    const pos=(await c.query("SELECT count(*)::int n FROM android_device_requests WHERE device_id=$1 AND state='queued' AND queue_seq<=$2",[device.id,r.queue_seq])).rows[0].n;
    await event(c,'request_queued',{task_id:input.taskId,device_id:device.id},{request_id:id,position:pos});
    return{state,device_id:device.id,selection_revision:String(config.revision),request_id:id,queue_position:pos,reason_code:'DEVICE_BUSY',retry_after_ms:2000};
   }
   return this.grant(c,r,device,input.hostGeneration);
  });
 }
 private async assertNode(c:PoolClient,nodeId:string):Promise<void>{
  const n=(await c.query("SELECT id FROM android_nodes WHERE id=$1 AND status='online' AND protocol_version=2 AND last_seen_at>now()-interval '30 seconds'",[nodeId])).rows[0];
  if(!n)throw new AndroidError('ANDROID_RUNTIME_UNAVAILABLE','运行节点未连接、已失联或版本不兼容',503);
 }
 private async grant(c:PoolClient,r:Record<string,any>,d:Record<string,any>,generation=''):Promise<AcquireResult>{
  const sid=randomUUID();
  const lease=(await c.query(`UPDATE android_device_leases SET fence_epoch=fence_epoch+1,session_id=$2,state='reserved',expires_at=now()+($3::int*interval '1 second'),updated_at=now() WHERE device_id=$1 AND state='free' RETURNING *`,[d.id,sid,this.leaseSeconds])).rows[0];
  if(!lease)throw new AndroidError('DEVICE_BUSY','设备仍由其他会话或清理流程持有',409);
  const s=(await c.query(`INSERT INTO android_sessions(id,request_id,device_id,selection_revision,task_id,intent_id,runtime_generation,state,actor_key,host_generation)
   VALUES($1,$2,$3,$4,$5,$6,$7,'starting',$8,$9) RETURNING *`,[sid,r.id,d.id,String(r.selection_revision),r.task_id,r.intent_id,d.runtime_generation,r.actor_key,generation])).rows[0];
  await c.query("UPDATE android_device_requests SET state='starting' WHERE id=$1",[r.id]);
  await this.execution.enqueue(c,s,lease,{kind:'session_start',payload:{},key:'session-start',actor:r.actor_key,deadline:new Date(Date.now()+Math.min(this.leaseSeconds*1000,30000)).toISOString()});
  await event(c,'session_starting',s,{request_id:r.id});
  return{state:'starting',device_id:d.id,selection_revision:String(r.selection_revision),request_id:r.id,session_id:sid};
 }
 async pump(deviceId:string):Promise<{session_id:string;request_id:string}|null>{
  return transaction(this.pool,async c=>{
   const config=(await c.query("SELECT * FROM android_selection WHERE scope_key='deployment' FOR UPDATE")).rows[0];
   const d=(await c.query('SELECT * FROM android_devices WHERE id=$1 FOR UPDATE',[deviceId])).rows[0];
   const l=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[deviceId])).rows[0];
   if(!d||!l||l.state!=='free'||d.deleted_at||d.lifecycle!=='ready'||d.connection_state!=='online')return null;
   try{await this.assertNode(c,d.node_id);}catch{return null;}
   for(;;){
    const r=(await c.query("SELECT * FROM android_device_requests WHERE device_id=$1 AND state IN ('queued','waiting_device') ORDER BY queue_seq LIMIT 1 FOR UPDATE",[deviceId])).rows[0];
    if(!r)return null;
    let reason='';
    if(config.selected_device_id!==d.id||String(config.revision)!==String(r.selection_revision))reason='CONFIG_CHANGED';
    if(r.deadline_at&&new Date(r.deadline_at).getTime()<=Date.now())reason='REQUEST_EXPIRED';
    if(!reason){try{await assertTask(c,Number(r.task_id),Number(r.intent_id));}catch{reason='TASK_NOT_ACTIVE';}}
    if(reason){await c.query("UPDATE android_device_requests SET state=$2 WHERE id=$1",[r.id,reason==='REQUEST_EXPIRED'?'expired':'cancelled']);await event(c,'request_cancelled',{task_id:r.task_id,device_id:d.id},{request_id:r.id,reason});continue;}
    const result=await this.grant(c,r,d,r.worker_generation);return{session_id:result.session_id!,request_id:r.id};
   }
  });
 }
 async release(sessionId:string,taskId:number,actorKey?:string,reason='released'):Promise<{released:boolean;pending?:boolean;operation_id?:string}>{
  return transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const ref=(await c.query('SELECT device_id FROM android_sessions WHERE id=$1 AND task_id=$2',[sessionId,taskId])).rows[0];
   if(!ref)return{released:false};
   await c.query('SELECT id FROM android_devices WHERE id=$1 FOR UPDATE',[ref.device_id]);
   const l=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[ref.device_id])).rows[0];
   const s=(await c.query('SELECT * FROM android_sessions WHERE id=$1 FOR UPDATE',[sessionId])).rows[0];
   if((await c.query("SELECT 1 FROM android_login_assistance a JOIN tasks t ON t.id=a.task_id WHERE a.session_id=$1 AND a.state IN('pausing','active','resuming','resumed') AND t.status='running' AND t.deleted_at IS NULL",[sessionId])).rowCount)throw new AndroidError('LOGIN_ASSIST_ACTIVE','协助登录保留当前设备会话，请先完成登录或停止任务',409);
   if(reason==='released'&&s.pause_retained&&(await c.query("SELECT 1 FROM tasks WHERE id=$1 AND paused AND deleted_at IS NULL AND status IN('created','running','paused')",[taskId])).rowCount)throw new AndroidError('TASK_NOT_ACTIVE','任务暂停保留设备现场，请恢复或停止任务后再结束会话',409);
   if(actorKey&&s.actor_key!==actorKey)throw new AndroidError('DEVICE_UNAUTHORIZED','不能结束其他意图的会话',403);
   if(['ended','failed'].includes(s.state))return{released:true,pending:false};
   if(l?.session_id!==s.id)throw new AndroidError('CLEANUP_PENDING','会话与设备租约需要对账',409);
   if(['stopping','cleaning','quarantined'].includes(s.state))return{released:true,pending:true};
   await this.beginCleanup(c,s,l,reason);const stop=(await c.query("SELECT id FROM android_operations WHERE session_id=$1 AND kind='session_stop' ORDER BY created_at DESC LIMIT 1",[s.id])).rows[0];return{released:true,pending:true,operation_id:stop?.id};
  });
 }
 private async beginCleanup(c:PoolClient,s:Record<string,any>,l:Record<string,any>,reason:string):Promise<void>{
  const updated=(await c.query("UPDATE android_sessions SET state='stopping',control_owner='none',control_revision=control_revision+1,pause_retained=false,resume_operation_id=NULL WHERE id=$1 RETURNING *",[s.id])).rows[0];
  await c.query("UPDATE android_device_leases SET state='revoking',expires_at=NULL,updated_at=now() WHERE device_id=$1 AND session_id=$2",[s.device_id,s.id]);
  await c.query("UPDATE android_device_requests SET state='cancelling' WHERE id=$1",[s.request_id]);
  // Pending work definitely has no side effects. Delivered work needs node ledger reconciliation.
  await c.query("UPDATE android_operations SET state='cancel_requested',updated_at=now() WHERE session_id=$1 AND state IN ('accepted','dispatched','running')",[s.id]);
  await c.query("UPDATE android_operations SET state='cancelled',updated_at=now() WHERE id IN (SELECT operation_id FROM android_outbox WHERE session_id=$1 AND state='pending')",[s.id]);
  await c.query("UPDATE android_outbox SET state='cancelled',completed_at=now() WHERE session_id=$1 AND state='pending'",[s.id]);
  await c.query(`INSERT INTO android_cleanup_jobs(session_id,device_id,reason) VALUES($1,$2,$3)
   ON CONFLICT(session_id) DO UPDATE SET state='pending',next_attempt_at=now(),reason=EXCLUDED.reason,updated_at=now()`,[s.id,s.device_id,reason]);
  await this.execution.enqueue(c,updated,l,{kind:'session_stop',payload:{reason},key:'cleanup:'+updated.control_revision,actor:s.actor_key??'system',actorType:'admin',deadline:new Date(Date.now()+300000).toISOString()});
  await event(c,'cleanup_started',updated,{reason});
 }
 async cancelTask(taskId:number,intentId?:number,reason='task_stopped'):Promise<number>{
  const eligible=(await this.pool.query("SELECT 1 FROM tasks WHERE id=$1 AND deleted_at IS NULL AND status IN('created','running','paused')",[taskId])).rowCount;
  if(eligible&&reason==='task_paused'){
   if(!(await this.pool.query('SELECT 1 FROM android_sessions WHERE task_id=$1 AND pause_retained',[taskId])).rowCount)await retainTaskDevice(this.pool,taskId);
   return 0;
  }
  if(eligible&&reason==='host_shutdown'){await retainTaskDevice(this.pool,taskId);return 0;}
  if(eligible&&reason==='task_finished'&&(await this.pool.query("SELECT 1 FROM android_sessions WHERE task_id=$1 AND pause_retained UNION ALL SELECT 1 FROM android_login_assistance WHERE task_id=$1 AND state IN('pausing','active','resuming','resumed')",[taskId])).rowCount)return 0;
  const hold=(await this.pool.query("SELECT paused_children FROM android_login_assistance WHERE task_id=$1 AND ($2::bigint IS NULL OR session_id IN(SELECT id FROM android_sessions WHERE intent_id=$2)) AND state IN('pausing','active','resuming','resumed')",[taskId,intentId??null])).rows[0];
  await this.pool.query("UPDATE android_login_assistance SET state='cancelled',updated_at=now() WHERE task_id=$1 AND ($2::bigint IS NULL OR session_id IN(SELECT id FROM android_sessions WHERE intent_id=$2)) AND state IN('pausing','active','resuming','resumed')",[taskId,intentId??null]);
  if(hold)for(const id of [taskId,...hold.paused_children.map((v:{id:string})=>Number(v.id))])taskActions(this.pool).release(id);
  const ids=(await this.pool.query(`SELECT id FROM android_sessions WHERE task_id=$1 AND ($2::bigint IS NULL OR intent_id=$2) AND state NOT IN ('ended','failed')`,[taskId,intentId??null])).rows;
  for(const row of ids)await this.release(row.id,taskId,undefined,reason);
  await this.pool.query(`UPDATE android_device_requests SET state='cancelled' WHERE task_id=$1 AND ($2::bigint IS NULL OR intent_id=$2) AND state IN ('queued','waiting_device')`,[taskId,intentId??null]);
  return ids.length;
 }
 async retryCleanup(sessionId:string):Promise<void>{
  await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const ref=(await c.query('SELECT device_id FROM android_sessions WHERE id=$1',[sessionId])).rows[0];if(!ref)throw new AndroidError('DEVICE_NOT_FOUND','会话不存在',404);
   await c.query('SELECT id FROM android_devices WHERE id=$1 FOR UPDATE',[ref.device_id]);
   const l=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[ref.device_id])).rows[0];
   const s=(await c.query('SELECT * FROM android_sessions WHERE id=$1 FOR UPDATE',[sessionId])).rows[0];
   if(!l||l.session_id!==s.id||!['quarantined','stopping','cleaning'].includes(s.state))throw new AndroidError('INVALID_ARGUMENT','当前会话不需要恢复清理',409);
   await this.beginCleanup(c,s,l,'cleanup_retry');
  });
 }
 async cancelRequest(id:string,taskId:number,intentId:number,actor:string):Promise<boolean>{
  const r=await this.pool.query("UPDATE android_device_requests SET state='cancelled' WHERE id=$1 AND task_id=$2 AND intent_id=$3 AND actor_key=$4 AND state IN ('queued','waiting_device') RETURNING id",[id,taskId,intentId,actor]);return!!r.rowCount;
 }
 command(input:CommandInput):Promise<Record<string,any>>{return this.execution.command(input);}
 async control(sid:string,owner:'human'|'worker',expected:string,key:string):Promise<Record<string,any>>{
  if(!['human','worker'].includes(owner))throw new AndroidError('INVALID_ARGUMENT','控制者必须是human或worker',400);
  return transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const ref=(await c.query('SELECT device_id FROM android_sessions WHERE id=$1',[sid])).rows[0];if(!ref)throw new AndroidError('DEVICE_NOT_FOUND','会话不存在',404);
   await c.query('SELECT id FROM android_devices WHERE id=$1 FOR UPDATE',[ref.device_id]);
   const l=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[ref.device_id])).rows[0];
   const s=(await c.query('SELECT * FROM android_sessions WHERE id=$1 FOR UPDATE',[sid])).rows[0];
   const existing=(await c.query("SELECT id,kind FROM android_operations WHERE session_id=$1 AND actor_type='admin' AND actor_id='control' AND idempotency_key=$2",[sid,key])).rows[0];if(existing)return{operation_id:existing.id,state:'pending',control_revision:String(s.control_revision)};
   if(s.state!=='running'||l?.session_id!==sid||l.state!=='active')throw new AndroidError('SESSION_NOT_RUNNING','设备未处于可接管的运行状态',409);
   if(String(s.control_revision)!==expected)throw new AndroidError('CONTROL_REVISION_CONFLICT','控制权已被其他窗口修改',409,{control_revision:String(s.control_revision)});
   await assertTask(c,Number(s.task_id),Number(s.intent_id),s.id);
   const changed=(await c.query('UPDATE android_sessions SET control_owner=$2,control_revision=control_revision+1 WHERE id=$1 RETURNING *',[sid,owner])).rows[0];
   await c.query("UPDATE android_operations SET state='cancelled',updated_at=now() WHERE id IN (SELECT operation_id FROM android_outbox WHERE session_id=$1 AND state='pending')",[sid]);
   await c.query("UPDATE android_outbox SET state='cancelled',completed_at=now() WHERE session_id=$1 AND state='pending'",[sid]);
   const op=await this.execution.enqueue(c,changed,l,{kind:'session_control',payload:{owner},key,actor:'control',actorType:'admin',deadline:new Date(Date.now()+30000).toISOString()});
   await event(c,'control_requested',changed,{owner,operation_id:op.id});return{state:'pending',operation_id:op.id,control_revision:String(changed.control_revision)};
  });
 }
 async maintain():Promise<void>{
  await this.pool.query("UPDATE android_device_requests SET state='expired' WHERE state IN ('queued','waiting_device') AND deadline_at<=now()");
  // Permission expiry suspends execution; it does not authorize deleting app data.
  const suspended=await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const rows=(await c.query(`SELECT DISTINCT t.id FROM android_sessions s JOIN tasks t ON t.id=s.task_id JOIN android_device_leases l ON l.session_id=s.id
    WHERE s.state IN('starting','running','paused','recovering') AND l.state IN('reserved','active') AND l.expires_at<=now()
     AND NOT s.pause_retained AND NOT ${loginHoldSQL()} AND t.deleted_at IS NULL AND t.status IN('created','running','paused')
     AND (t.deadline_at IS NULL OR t.deadline_at>now())`)).rows;
   for(const row of rows){await retainTaskDevice(c,Number(row.id));await c.query("UPDATE tasks SET paused=true,queued=false,stopped_reason='设备连接或执行租约中断，现场已保留；设备恢复后点击继续' WHERE id=$1",[row.id]);await event(c,'task_device_suspended',{task_id:row.id},{reason:'connection_or_lease_lost'});}
   return rows;
  });
  for(const row of suspended)await this.onSuspended?.(Number(row.id));
  const rows=(await this.pool.query(`SELECT s.id,s.task_id,s.intent_id FROM android_sessions s JOIN android_device_leases l ON l.session_id=s.id
   LEFT JOIN tasks t ON t.id=s.task_id LEFT JOIN exploration_nodes n ON n.id=s.intent_id
   WHERE s.state IN ('starting','running','paused','recovering') AND
   (t.id IS NULL OR t.deleted_at IS NOT NULL OR t.status NOT IN('created','running','paused') OR t.deadline_at<=now() OR (n.state NOT IN('open','running','paused') AND NOT ${loginHoldSQL()}) OR ((l.expires_at<=now() OR t.paused OR n.state<>'running') AND NOT ${loginHoldSQL()} AND NOT ${retentionSQL()}))`)).rows;
  for(const r of rows)await this.cancelTask(Number(r.task_id),undefined,'lifecycle_expired');
  const free=(await this.pool.query("SELECT device_id FROM android_device_leases WHERE state='free'")).rows;
  for(const r of free)await this.pump(r.device_id);
 }
 /** Revalidate the preserved device/app before permitting another Worker generation. */
 async retainOnHostRecovery():Promise<void>{
  const rows=(await this.pool.query("SELECT DISTINCT s.task_id FROM android_sessions s JOIN tasks t ON t.id=s.task_id WHERE t.deleted_at IS NULL AND t.status IN('created','running','paused') AND s.state IN('starting','running','paused','recovering')")).rows;
  for(const row of rows)await retainTaskDevice(this.pool,Number(row.task_id));
 }
 async resumeTask(taskId:number,verifyFresh=false):Promise<void>{
  for(let stage=0;stage<4;stage++){
  const operations=await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const task=(await c.query('SELECT status,paused,deleted_at FROM tasks WHERE id=$1 FOR SHARE',[taskId])).rows[0];
   if(!task||task.deleted_at||!['created','running','paused'].includes(task.status))throw new AndroidError('TASK_NOT_ACTIVE','任务已结束或删除',409);
   if(task.paused)await this.recreateCleanedSession(c,taskId);
   const sessions=(await c.query("SELECT s.*,d.connection_state,d.lifecycle,d.runtime_generation current_generation,d.node_id FROM android_sessions s JOIN android_devices d ON d.id=s.device_id WHERE s.task_id=$1 AND s.pause_retained AND s.state IN('starting','running','paused','recovering') FOR UPDATE OF s,d",[taskId])).rows;
   const ids:string[]=[];
   for(const s of sessions){
    if(s.connection_state!=='online'||s.lifecycle!=='ready')throw new AndroidError('DEVICE_OFFLINE','原设备离线；恢复连接后可继续，应用现场仍保留',503);
    await this.assertNode(c,s.node_id);
    const prior=s.resume_operation_id?(await c.query('SELECT id,kind,state,result_ref FROM android_operations WHERE id=$1',[s.resume_operation_id])).rows[0]:undefined;
    if(prior&&(['accepted','dispatched','running'].includes(prior.state)||!verifyFresh&&prior.state==='succeeded'&&prior.kind==='session_resume')){ids.push(prior.id);continue;}
    if(s.restore_artifact_id&&s.state==='running'&&!(await c.query("SELECT 1 FROM android_operations WHERE session_id=$1 AND kind='apk_install' AND state='succeeded'",[s.id])).rowCount){
     const artifact=(await c.query("SELECT * FROM android_artifacts WHERE id=$1 AND task_id=$2 AND kind='apk'",[s.restore_artifact_id,taskId])).rows[0];
     if(!this.artifactRoot||artifact?.metadata?.signature?.state!=='verified')throw new AndroidError('APK_INVALID','无法恢复原任务已验证的APK',409);
     const token=randomUUID()+randomUUID();await c.query("INSERT INTO android_artifact_tokens(token,path,sha256,size,expires_at,task_id,session_id,node_id,artifact_id) VALUES($1,$2,$3,$4,now()+interval '15 minutes',$5,$6,$7,$8)",[token,path.join(this.artifactRoot,artifact.id),artifact.sha256,artifact.size,taskId,s.id,s.node_id,artifact.id]);
     const lease=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 AND session_id=$2 FOR UPDATE',[s.device_id,s.id])).rows[0];
     const op=await this.execution.enqueue(c,s,lease,{kind:'apk_install',payload:{artifact_token:token,artifact_id:artifact.id,sha256:artifact.sha256,size:Number(artifact.size),package:artifact.metadata.package,launch_activity:artifact.metadata.launch_activity,components:artifact.metadata.components,schemes:artifact.metadata.schemes},key:'restore-install:'+randomUUID(),actor:'task-lifecycle',actorType:'admin',deadline:new Date(Date.now()+180000).toISOString()});
     await c.query('UPDATE android_sessions SET resume_operation_id=$2 WHERE id=$1',[s.id,op.id]);ids.push(op.id);continue;
    }
    const lease=(await c.query("UPDATE android_device_leases SET fence_epoch=fence_epoch+1,state='active',expires_at=now()+($3::int*interval '1 second') WHERE device_id=$1 AND session_id=$2 AND state IN('reserved','active') RETURNING *",[s.device_id,s.id,this.leaseSeconds])).rows[0];
    if(!lease)throw new AndroidError('STALE_FENCE','原设备正在清理或已失去所有权，不能恢复旧现场',409);
    await c.query("UPDATE android_outbox SET state='cancelled',completed_at=now() WHERE session_id=$1 AND state='pending'",[s.id]);
    await c.query("UPDATE android_operations SET state='unknown_outcome',error_code='SUSPEND_RECONCILIATION',updated_at=now() WHERE session_id=$1 AND state IN('accepted','dispatched','running','cancel_requested')",[s.id]);
    const current=(await c.query("UPDATE android_sessions SET state='running',control_owner='worker',control_revision=control_revision+1,runtime_generation=$2 WHERE id=$1 RETURNING *",[s.id,s.current_generation])).rows[0];
    const install=(await c.query("SELECT result_ref FROM android_operations WHERE session_id=$1 AND kind='apk_install' AND state='succeeded' ORDER BY created_at DESC LIMIT 1",[s.id])).rows[0]?.result_ref;
    const artifact=install?.sha256?(await c.query("SELECT metadata FROM android_artifacts WHERE task_id=$1 AND sha256=$2 AND kind='apk' LIMIT 1",[taskId,install.sha256])).rows[0]:undefined;
    const op=await this.execution.enqueue(c,current,lease,{kind:'session_resume',payload:{package:install?.package??null,sha256:install?.sha256??null,launch_activity:artifact?.metadata?.launch_activity??null},key:'resume:'+current.control_revision,actor:'task-lifecycle',actorType:'admin',deadline:new Date(Date.now()+60000).toISOString()});
    await c.query('UPDATE android_sessions SET resume_operation_id=$2 WHERE id=$1',[s.id,op.id]);await event(c,'session_resuming',current,{operation_id:op.id});ids.push(op.id);
   }
   return ids;
  });
  for(const id of operations){const result=await this.execution.wait(id,undefined,30000);if(result.state!=='acked')throw new AndroidError('SESSION_NOT_RUNNING',String(result.result?.detail??result.reason_code??'设备恢复仍在进行，请稍后重试'),409);}
  const intermediate=(await this.pool.query("SELECT 1 FROM android_sessions s JOIN android_operations o ON o.id=s.resume_operation_id WHERE s.task_id=$1 AND s.pause_retained AND s.restore_artifact_id IS NOT NULL AND o.kind<>'session_resume'",[taskId])).rowCount;
  if(!intermediate)return;
  }
  throw new AndroidError('SESSION_NOT_RUNNING','设备恢复尚未完成，请稍后重试',409);
 }
 private async recreateCleanedSession(c:PoolClient,taskId:number){
  if((await c.query("SELECT 1 FROM android_sessions WHERE task_id=$1 AND state NOT IN('ended','failed')",[taskId])).rowCount)return;
  const old=(await c.query(`SELECT s.*,o.result_ref FROM android_sessions s JOIN exploration_nodes n ON n.id=s.intent_id
   JOIN LATERAL(SELECT result_ref FROM android_operations WHERE session_id=s.id AND kind='apk_install' AND state='succeeded' ORDER BY created_at DESC LIMIT 1)o ON true
   WHERE s.task_id=$1 AND s.state='ended' AND s.cleanup_result->>'complete'='true' AND n.state IN('open','running','paused') ORDER BY s.started_at DESC LIMIT 1`,[taskId])).rows[0];
  if(!old)return;
  const artifact=(await c.query("SELECT id FROM android_artifacts WHERE task_id=$1 AND sha256=$2 AND kind='apk' AND metadata->'signature'->>'state'='verified' LIMIT 1",[taskId,old.result_ref.sha256])).rows[0];
  if(!artifact||!this.artifactRoot)throw new AndroidError('APK_INVALID','原会话已清理且缺少原APK，无法自动恢复动态环境',409);
  const selected=(await c.query("SELECT selected_device_id,revision FROM android_selection WHERE scope_key='deployment'")).rows[0];
  if(selected.selected_device_id!==old.device_id)throw new AndroidError('CONFIG_REVISION_CONFLICT','原设备配置已改变，不能自动恢复旧会话',409);
  const device=(await c.query('SELECT * FROM android_devices WHERE id=$1 FOR UPDATE',[old.device_id])).rows[0];
  if(device?.deleted_at||device?.lifecycle!=='ready'||device?.connection_state!=='online')throw new AndroidError('DEVICE_OFFLINE','原设备尚未就绪，任务保持暂停',409);
  await this.assertNode(c,device.node_id);await assertAndroidNetwork(c,taskId);
  const lease=(await c.query('SELECT state FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[device.id])).rows[0];if(lease?.state!=='free')throw new AndroidError('DEVICE_BUSY','原设备被其他任务使用，任务保持暂停',409);
  const request=(await c.query("INSERT INTO android_device_requests(id,device_id,selection_revision,task_id,intent_id,actor_key,state,deadline_at,idempotency_key,worker_generation) VALUES($1,$2,$3,$4,$5,$6,'starting',now()+interval '5 minutes',$7,$8) RETURNING *",[randomUUID(),device.id,selected.revision,taskId,old.intent_id,old.actor_key,'restore:'+randomUUID(),'restore:'+randomUUID()])).rows[0];
  const created=await this.grant(c,request,device,request.worker_generation);
  const op=(await c.query("UPDATE android_operations SET actor_type='admin',actor_id='task-lifecycle' WHERE session_id=$1 AND kind='session_start' RETURNING id",[created.session_id])).rows[0];
  await c.query('UPDATE android_sessions SET pause_retained=true,retained_at=now(),resume_operation_id=$2,restore_artifact_id=$3 WHERE id=$1',[created.session_id,op.id,artifact.id]);
  await event(c,'session_recreated',{task_id:taskId,session_id:created.session_id,device_id:device.id},{previous_session_id:old.id,data_preserved:false,note:'旧版本暂停已清理现场；从原APK恢复设备，旧登录数据无法恢复'});
 }
 private async adoptRetainedSession(c:PoolClient,input:{taskId:number;intentId:number;actorKey:string;hostGeneration?:string}){
  const s=(await c.query(`SELECT s.* FROM android_sessions s JOIN tasks t ON t.id=s.task_id JOIN exploration_nodes n ON n.id=s.intent_id
   JOIN android_operations o ON o.id=s.resume_operation_id AND o.state='succeeded'
   WHERE s.task_id=$1 AND s.intent_id=$2 AND s.pause_retained AND s.state='running' AND s.control_owner='worker'
    AND s.control_revision=s.control_confirmed_revision AND NOT t.paused AND t.status='running' AND t.deleted_at IS NULL AND n.state='running' FOR UPDATE OF s`,[input.taskId,input.intentId])).rows[0];
  if(!s)return false;
  const installed=!!(await c.query("SELECT 1 FROM android_operations WHERE session_id=$1 AND kind='apk_install' AND state='succeeded'",[s.id])).rowCount;
  await c.query('UPDATE android_sessions SET actor_key=$2,host_generation=$3,pause_retained=false,login_preserved=$4 WHERE id=$1',[s.id,input.actorKey,input.hostGeneration??'',installed]);
  await c.query('UPDATE android_device_requests SET actor_key=$2,worker_generation=$3 WHERE id=$1',[s.request_id,input.actorKey,input.hostGeneration??'']);
  await event(c,'session_restored',s,{actor_key:input.actorKey,application_preserved:installed});return true;
 }
 private async adoptLoginSession(c:PoolClient,input:{taskId:number;intentId:number;actorKey:string;hostGeneration?:string}){
  const a=(await c.query("SELECT a.*,s.device_id,s.intent_id FROM android_login_assistance a JOIN android_sessions s ON s.id=a.session_id WHERE a.task_id=$1 AND s.intent_id=$2 AND a.state='resumed' AND a.planner_delivered_revision=a.revision FOR UPDATE OF a",[input.taskId,input.intentId])).rows[0];
  if(!a)return false;
  const s=(await c.query("UPDATE android_sessions SET actor_key=$2,host_generation=$3,login_preserved=true WHERE id=$1 AND state='running' AND control_owner='worker' AND control_revision=control_confirmed_revision RETURNING request_id",[a.session_id,input.actorKey,input.hostGeneration??''])).rows[0];if(!s)return false;
  await c.query('UPDATE android_device_requests SET actor_key=$2,worker_generation=$3 WHERE id=$1',[s.request_id,input.actorKey,input.hostGeneration??'']);
  await c.query("UPDATE android_login_assistance SET state='completed',updated_at=now() WHERE task_id=$1",[input.taskId]);return true;
 }
 async resumeLoginSession(input:{taskId:number;intentId:number;actorKey:string;hostGeneration?:string}){
  return transaction(this.pool,async c=>{await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");return await this.adoptRetainedSession(c,input)||await this.adoptLoginSession(c,input);});
 }
}
