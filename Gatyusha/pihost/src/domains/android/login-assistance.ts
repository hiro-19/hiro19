import {randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {AndroidError} from './errors.ts';
import {transaction,event,uuid} from './contracts.ts';
import {loginAssistanceView,assistancePrompt} from './login-state.ts';
import {taskActions} from '../tasks/action-pause.ts';
import type {AndroidBroker} from './broker.ts';
type Runtime={pause:(id:number)=>Promise<void|boolean>;resume:(id:number,prompt?:string)=>Promise<void>};
export class AndroidLoginAssistance {
 private runtime?:Runtime;
 private advancing=new Map<number,Promise<void>>();
 constructor(readonly pool:Pool,readonly broker:AndroidBroker){}
 bind(runtime:Runtime){this.runtime=runtime;}
 async start(taskId:number,sessionId:string,requestKey:string,reason:'login'|'manual'='login'){
  if(!['login','manual'].includes(reason))throw new AndroidError('INVALID_ARGUMENT','无效接管方式',400);
  if(!uuid(sessionId)||!uuid(requestKey))throw new AndroidError('INVALID_ARGUMENT','协助登录需要有效会话和请求标识',400);
  const gate=taskActions(this.pool),newHolds:number[]=[];
  try{await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const t=(await c.query('SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[taskId])).rows[0];if(!t)throw new AndroidError('DEVICE_NOT_FOUND','任务不存在',404);
   const prior=(await c.query('SELECT * FROM android_login_assistance WHERE task_id=$1 FOR UPDATE',[taskId])).rows[0];
   if(prior?.request_key===requestKey){if(prior.session_id!==sessionId||prior.reason!==reason)throw new AndroidError('IDEMPOTENCY_CONFLICT','请求对应的设备会话或接管方式已变化',409);return;}
   if(prior&&(['pausing','active','resuming'].includes(prior.state)||(prior.state==='resumed'&&!prior.resume_dispatched)))throw new AndroidError('LOGIN_ASSIST_ACTIVE','协助登录正在进行，请使用当前页面继续',409);
   if(t.status!=='running'||t.paused||t.queued)throw new AndroidError('TASK_NOT_ACTIVE','仅运行中的任务可以协助登录',409);
   if((await c.query('SELECT 1 FROM android_task_state WHERE task_id=$1 AND completion_requested',[taskId])).rowCount)throw new AndroidError('TASK_NOT_ACTIVE','任务已进入收尾，不能开始协助登录',409);
   const s=(await c.query('SELECT * FROM android_sessions WHERE id=$1 AND task_id=$2 FOR UPDATE',[sessionId,taskId])).rows[0];
   if(!s||s.state!=='running'||String(s.control_revision)!==String(s.control_confirmed_revision))throw new AndroidError('SESSION_NOT_RUNNING','等待设备会话运行且控制权稳定后再协助登录',409);
   const lease=(await c.query("SELECT 1 FROM android_device_leases WHERE session_id=$1 AND state='active' AND expires_at>now()",[s.id])).rowCount;
   if(!lease)throw new AndroidError('STALE_FENCE','设备租约已失效，请恢复设备连接',409);
   if(reason==='login'&&!(await c.query("SELECT 1 FROM android_operations WHERE session_id=$1 AND kind='apk_install' AND state='succeeded'",[s.id])).rowCount)throw new AndroidError('PACKAGE_NOT_OWNED','请等待Worker安装测试APK后再协助登录',409);
   const children=(await c.query(`SELECT t.id,t.queued,t.queued_at,t.deadline_at FROM tasks t WHERE t.kind='modeling' AND t.status IN('created','running') AND NOT t.paused AND t.deleted_at IS NULL
    AND EXISTS(SELECT 1 FROM task_business_models m WHERE m.task_id=$1 AND m.modeling_task_id=t.id)
    AND NOT EXISTS(SELECT 1 FROM task_business_models m JOIN tasks p ON p.id=m.task_id WHERE m.modeling_task_id=t.id AND p.id<>$1 AND p.status IN('created','running','paused') AND NOT p.paused AND p.deleted_at IS NULL) FOR UPDATE OF t`,[taskId])).rows;
   const now=Date.now(),remaining=(deadline:unknown)=>deadline?Math.max(1,new Date(deadline as string).getTime()-now):null;
   const saved=children.map(v=>({...v,remaining_ms:remaining(v.deadline_at)}));
   await c.query(`INSERT INTO android_login_assistance(task_id,session_id,revision,state,request_key,remaining_ms,paused_children,control_revision)
    VALUES($1,$2,$3,'pausing',$4,$5,$6::jsonb,$7) ON CONFLICT(task_id) DO UPDATE SET session_id=EXCLUDED.session_id,revision=EXCLUDED.revision,state='pausing',request_key=EXCLUDED.request_key,
    remaining_ms=EXCLUDED.remaining_ms,paused_children=EXCLUDED.paused_children,execution_drained=false,resume_dispatched=false,control_revision=EXCLUDED.control_revision,operation_id=NULL,planner_delivered_revision=NULL,started_at=now(),confirmed_at=NULL,last_error=NULL,updated_at=now()`,[taskId,s.id,randomUUID(),requestKey,remaining(t.deadline_at),JSON.stringify(saved),s.control_revision]);
   await c.query('UPDATE android_login_assistance SET reason=$2,graceful=true WHERE task_id=$1',[taskId,reason]);
   const ids=[taskId,...children.map(v=>Number(v.id))];newHolds.push(...ids.filter(id=>!gate.held(id)));gate.hold(ids);
   // Close admission now. Keep the executing action valid until it has finished.
   await c.query('UPDATE tasks SET queued=false,queued_at=NULL,deadline_at=NULL,updated_at=now() WHERE id=ANY($1::bigint[])',[ids]);
   await event(c,'login_assistance_started',{task_id:taskId,session_id:s.id,device_id:s.device_id},{user_initiated:true});
  });}catch(error){for(const id of newHolds)gate.release(id);throw error;}
  await this.advance(taskId);return loginAssistanceView(this.pool,taskId);
 }
 async finish(taskId:number,revision:string){
  if(!uuid(revision))throw new AndroidError('INVALID_ARGUMENT','协助登录版本无效',400);
  await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const a=(await c.query('SELECT * FROM android_login_assistance WHERE task_id=$1 FOR UPDATE',[taskId])).rows[0];
   if(!a||a.revision!==revision)throw new AndroidError('CONFIG_REVISION_CONFLICT','协助登录状态已变化，请刷新',409);
   if(['resuming','resumed','completed'].includes(a.state))return;
   if(a.state!=='active')throw new AndroidError('LOGIN_ASSIST_NOT_READY','请等待任务暂停并获得设备控制权',409);
   const t=(await c.query('SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[taskId])).rows[0];if(!t||t.status!=='running'||!t.paused)throw new AndroidError('TASK_NOT_ACTIVE','任务已停止或协助登录已结束',409);
   await c.query("UPDATE android_login_assistance SET state='resuming',operation_id=NULL,last_error=NULL,updated_at=now() WHERE task_id=$1",[taskId]);
   await event(c,'login_assistance_confirmed',{task_id:taskId,session_id:a.session_id},{user_confirmed:true});
  });
  await this.advance(taskId);return loginAssistanceView(this.pool,taskId);
 }
 async cancel(taskId:number,revision:string){
  if(!uuid(revision))throw new AndroidError('INVALID_ARGUMENT','接管版本无效',400);
  const ids=await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const a=(await c.query('SELECT * FROM android_login_assistance WHERE task_id=$1 FOR UPDATE',[taskId])).rows[0];
   if(!a||a.revision!==revision)throw new AndroidError('CONFIG_REVISION_CONFLICT','接管状态已变化，请刷新',409);
   if(a.state==='cancelled')return [] as number[];
   if(a.state!=='pausing'||a.operation_id||a.execution_drained)throw new AndroidError('LOGIN_ASSIST_NOT_READY','控制权已进入交接，请等待接管后再交还',409);
   const session=(await c.query('SELECT control_owner,control_revision,control_confirmed_revision FROM android_sessions WHERE id=$1 FOR UPDATE',[a.session_id])).rows[0];
   if(!session||session.control_owner!=='worker'||String(session.control_revision)!==String(session.control_confirmed_revision))throw new AndroidError('LOGIN_ASSIST_NOT_READY','设备控制权正在变化，请稍候',409);
   await c.query("UPDATE tasks SET paused=false,deadline_at=CASE WHEN $2::bigint IS NULL THEN NULL ELSE now()+($2::bigint*interval '1 millisecond') END,updated_at=now() WHERE id=$1 AND status='running' AND deleted_at IS NULL",[taskId,a.remaining_ms]);
   for(const child of a.paused_children)await c.query("UPDATE tasks SET paused=false,queued=$2,queued_at=$3,deadline_at=CASE WHEN $4::bigint IS NULL THEN NULL ELSE now()+($4::bigint*interval '1 millisecond') END WHERE id=$1 AND status IN('created','running') AND deleted_at IS NULL",[child.id,child.queued,child.queued_at,child.remaining_ms]);
   await c.query("UPDATE android_login_assistance SET state='cancelled',updated_at=now() WHERE task_id=$1",[taskId]);
   await event(c,'manual_takeover_cancelled',{task_id:taskId,session_id:a.session_id},{user_initiated:true});
   return [taskId,...a.paused_children.map((v:{id:string})=>Number(v.id))];
  });
  for(const id of ids)taskActions(this.pool).release(id);
  for(const id of ids)await this.runtime?.resume(id);
  return loginAssistanceView(this.pool,taskId);
 }
 async advance(taskId:number):Promise<void>{
  const existing=this.advancing.get(taskId);if(existing)return existing;
  const work=this.advanceOne(taskId).catch(async e=>{await this.pool.query('UPDATE android_login_assistance SET last_error=$2,updated_at=now() WHERE task_id=$1',[taskId,String((e as Error).message).slice(0,500)]);throw e;}).finally(()=>this.advancing.delete(taskId));
  this.advancing.set(taskId,work);return work;
 }
 private async advanceOne(taskId:number){
  let a=(await this.pool.query('SELECT * FROM android_login_assistance WHERE task_id=$1',[taskId])).rows[0];if(!a||!['pausing','active','resuming','resumed'].includes(a.state))return;
  const task=(await this.pool.query('SELECT status,paused,deleted_at FROM tasks WHERE id=$1',[taskId])).rows[0];
  if(!task||task.deleted_at||!['running','paused'].includes(task.status)){await this.pool.query("UPDATE android_login_assistance SET state='cancelled' WHERE task_id=$1",[taskId]);return;}
  if(a.state==='active')return;
  if(!this.runtime)return;
  if(a.state==='resumed'){
   if(!a.resume_dispatched){await this.dispatchResume(a);return;}
   const intent=(await this.pool.query('SELECT n.state FROM android_sessions s JOIN exploration_nodes n ON n.id=s.intent_id WHERE s.id=$1',[a.session_id])).rows[0];
   if(!intent||!['open','running','paused'].includes(intent.state))await this.pool.query("UPDATE android_login_assistance SET state='completed' WHERE task_id=$1 AND state='resumed'",[taskId]);return;
  }
  if(a.state==='pausing'&&!a.execution_drained){
   const ids=[taskId,...a.paused_children.map((v:{id:string})=>Number(v.id))];taskActions(this.pool).hold(ids);
   for(const id of ids)if(await this.runtime.pause(id)===false)return;
   // A tool can return pending before its device command is acknowledged. Never
   // revoke that command merely because its caller has reached a checkpoint.
   if((await this.pool.query("SELECT 1 FROM android_operations o JOIN android_sessions s ON s.id=o.session_id WHERE s.task_id=ANY($1::bigint[]) AND o.actor_type='worker' AND o.state IN('accepted','dispatched','running','cancel_requested','unknown_outcome') LIMIT 1",[ids])).rowCount)return;
   await transaction(this.pool,async c=>{
    const locked=(await c.query("SELECT state,revision FROM android_login_assistance WHERE task_id=$1 FOR UPDATE",[taskId])).rows[0];
    if(locked?.state!=='pausing'||locked.revision!==a.revision)return;
    await c.query('UPDATE tasks SET paused=true,updated_at=now() WHERE id=ANY($1::bigint[]) AND status IN(\'created\',\'running\')',[ids]);
    await c.query('UPDATE android_login_assistance SET execution_drained=true,last_error=NULL WHERE task_id=$1 AND revision=$2',[taskId,a.revision]);
   });
  }
  a=(await this.pool.query('SELECT * FROM android_login_assistance WHERE task_id=$1',[taskId])).rows[0];
  if(!a||!['pausing','resuming'].includes(a.state))return;
  const owner=a.state==='pausing'?'human':'worker';
  if(!a.operation_id){
   const s=(await this.pool.query('SELECT control_revision FROM android_sessions WHERE id=$1',[a.session_id])).rows[0];
   const op=await this.broker.control(a.session_id,owner,String(s.control_revision),'login:'+a.revision+':'+owner);
   await this.pool.query('UPDATE android_login_assistance SET operation_id=$3,control_revision=$4 WHERE task_id=$1 AND revision=$2',[taskId,a.revision,op.operation_id,op.control_revision]);
  }
  a=(await this.pool.query('SELECT * FROM android_login_assistance WHERE task_id=$1',[taskId])).rows[0];
  const s=(await this.pool.query('SELECT * FROM android_sessions WHERE id=$1',[a.session_id])).rows[0];
  if(!s||s.state!=='running'||s.control_owner!==owner||String(s.control_revision)!==String(s.control_confirmed_revision))return;
  if(a.state==='pausing'){
   await this.pool.query("UPDATE android_login_assistance SET state='active',last_error=NULL,updated_at=now() WHERE task_id=$1 AND revision=$2 AND state='pausing'",[taskId,a.revision]);return;
  }
  if(a.state!=='resuming')return;
  const resumed=await transaction(this.pool,async c=>{
   const locked=(await c.query('SELECT * FROM android_login_assistance WHERE task_id=$1 FOR UPDATE',[taskId])).rows[0];
   if(locked.state!=='resuming'||locked.revision!==a.revision)return false;
   const changed=await c.query("UPDATE tasks SET paused=false,deadline_at=CASE WHEN $2::bigint IS NULL THEN NULL ELSE now()+($2::bigint*interval '1 millisecond') END,updated_at=now() WHERE id=$1 AND status='running' AND paused AND deleted_at IS NULL RETURNING id",[taskId,a.remaining_ms]);if(!changed.rowCount)return false;
   for(const child of a.paused_children)await c.query("UPDATE tasks SET paused=false,queued=$2,queued_at=$3,deadline_at=CASE WHEN $4::bigint IS NULL THEN NULL ELSE now()+($4::bigint*interval '1 millisecond') END WHERE id=$1 AND status IN('created','running') AND paused AND deleted_at IS NULL",[child.id,child.queued,child.queued_at,child.remaining_ms]);
   await c.query("UPDATE android_sessions s SET login_preserved=EXISTS(SELECT 1 FROM android_operations o WHERE o.session_id=s.id AND o.kind='apk_install' AND o.state='succeeded') WHERE s.id=$1",[a.session_id]);
   await c.query('DELETE FROM task_planner_recovery WHERE task_id=$1',[taskId]);await c.query('DELETE FROM android_task_state WHERE task_id=$1',[taskId]);
   await c.query("UPDATE android_login_assistance SET state='resumed',confirmed_at=now(),last_error=NULL,updated_at=now() WHERE task_id=$1",[taskId]);
   await event(c,'login_assistance_completed',{task_id:taskId,session_id:s.id,device_id:s.device_id},{user_confirmed:true,message:assistancePrompt(a.reason)});return true;
  });
  if(resumed)await this.dispatchResume(a);
 }
 private async dispatchResume(a:Record<string,any>){
  const gate=taskActions(this.pool),ids=[Number(a.task_id),...a.paused_children.map((v:{id:string})=>Number(v.id))];
  for(const id of ids)await gate.notify(id,assistancePrompt(a.reason));
  // Resume the parked sessions only after the connector confirms Worker control.
  for(const id of ids)gate.release(id);
  for(const child of a.paused_children)await this.runtime!.resume(Number(child.id));
  await this.runtime!.resume(Number(a.task_id),assistancePrompt(a.reason));
  await this.pool.query('UPDATE android_login_assistance SET resume_dispatched=true,last_error=NULL WHERE task_id=$1 AND revision=$2',[a.task_id,a.revision]);
 }
 async maintain(){const rows=(await this.pool.query("SELECT task_id FROM android_login_assistance WHERE state IN('pausing','active','resuming','resumed')")).rows;for(const r of rows)await this.advance(Number(r.task_id)).catch(e=>console.warn('[android-login]',String(e)));}
}
