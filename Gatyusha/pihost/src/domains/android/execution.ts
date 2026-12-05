import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {AndroidError} from './errors.ts';
import {assertAndroidNetwork,assertTask,digest,event,transaction} from './contracts.ts';

export interface CommandInput {
 sessionId:string;taskId:number;intentId:number;actorKey:string;kind:string;payload:Record<string,unknown>;
 hostGeneration?:string;idempotencyKey:string;timeoutMs?:number;signal?:AbortSignal;actorType?:'worker'|'human';controlRevision?:string;observer?:boolean;
}
export class AndroidExecution {
 constructor(readonly pool:Pool){}
 async enqueue(c:PoolClient,s:Record<string,any>,lease:Record<string,any>,input:{kind:string;payload:Record<string,unknown>;key:string;actor:string;actorType?:string;deadline:string}):Promise<Record<string,any>>{
  const hash=digest({kind:input.kind,payload:input.payload});
  let op=(await c.query(`INSERT INTO android_operations(id,session_id,device_id,kind,actor_type,actor_id,idempotency_key,params_hash,deadline_at,fence_epoch,control_revision)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING *`,[randomUUID(),s.id,s.device_id,input.kind,input.actorType??'worker',input.actor,input.key,hash,input.deadline,lease.fence_epoch,s.control_revision])).rows[0];
  if(!op)op=(await c.query('SELECT * FROM android_operations WHERE session_id=$1 AND actor_type=$2 AND actor_id=$3 AND idempotency_key=$4',[s.id,input.actorType??'worker',input.actor,input.key])).rows[0];
  if(!op||op.params_hash!==hash||op.kind!==input.kind)throw new AndroidError('IDEMPOTENCY_CONFLICT','同一动作标识对应了不同参数',409);
  if(op.state!=='accepted')return op;
  const d=(await c.query('SELECT d.*,n.connection_epoch,n.protocol_version FROM android_devices d JOIN android_nodes n ON n.id=d.node_id WHERE d.id=$1',[s.device_id])).rows[0];
  if(!d)throw new AndroidError('ANDROID_RUNTIME_UNAVAILABLE','设备运行节点不存在',503);
  const payload={...input.payload,protocol_version:2,operation_id:op.id,device_id:s.device_id,node_id:d.node_id,
   session_id:s.id,serial:d.transport?.serial??null,identity:d.stable_identity,runtime_generation:s.runtime_generation,
   selection_revision:String(s.selection_revision),fence_epoch:String(lease.fence_epoch),control_owner:s.control_owner,
   control_revision:String(s.control_revision),task_id:String(s.task_id),intent_id:String(s.intent_id),
   host_generation:s.host_generation??'',runtime_key:d.transport?.runtime_key??null,connection_epoch:String(d.connection_epoch),deadline_at:input.deadline,params_hash:hash};
  Object.assign(payload,{retain_until_release:true,login_hold:!!(await c.query("SELECT 1 FROM android_login_assistance WHERE session_id=$1 AND state IN('pausing','active','resuming','resumed')",[s.id])).rowCount});
  await c.query(`INSERT INTO android_outbox(id,node_id,device_id,session_id,kind,payload,operation_id,deadline_at)
   VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8) ON CONFLICT(operation_id) WHERE operation_id IS NOT NULL DO NOTHING`,[randomUUID(),d.node_id,s.device_id,s.id,input.kind,JSON.stringify(payload),op.id,input.deadline]);
  await c.query("UPDATE android_operations SET state='dispatched',updated_at=now() WHERE id=$1 AND state='accepted'",[op.id]);
  return {...op,state:'dispatched'};
 }
 async command(input:CommandInput):Promise<Record<string,any>>{
  input.signal?.throwIfAborted();
  if(!input.idempotencyKey||input.idempotencyKey.length>200)throw new AndroidError('INVALID_ARGUMENT','缺少宿主动作标识',400);
  const op=await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const row=(await c.query('SELECT device_id FROM android_sessions WHERE id=$1',[input.sessionId])).rows[0];
   if(!row)throw new AndroidError('DEVICE_NOT_FOUND','会话不存在',404);
   await c.query('SELECT id FROM android_devices WHERE id=$1 FOR UPDATE',[row.device_id]);
   const l=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[row.device_id])).rows[0];
   const s=(await c.query('SELECT * FROM android_sessions WHERE id=$1 FOR UPDATE',[input.sessionId])).rows[0];
   if(String(s.task_id)!==String(input.taskId)||String(s.intent_id)!==String(input.intentId)||s.actor_key!==input.actorKey)throw new AndroidError('DEVICE_UNAUTHORIZED','会话不属于当前测试意图',403);
   if(input.actorType!=='human'&&input.hostGeneration&&s.host_generation&&s.host_generation!==input.hostGeneration)throw new AndroidError('STALE_FENCE','Worker执行代次已改变，请等待旧会话清理后重新申请',409);
   // A retry may read its previous result, but cannot create another effect after revocation.
   const existing=(await c.query('SELECT * FROM android_operations WHERE session_id=$1 AND actor_type=$2 AND actor_id=$3 AND idempotency_key=$4',[s.id,input.actorType??'worker',input.actorKey,input.idempotencyKey])).rows[0];
   if(existing){if(existing.params_hash!==digest({kind:input.kind,payload:input.payload}))throw new AndroidError('IDEMPOTENCY_CONFLICT','动作参数已变化',409);return existing;}
   await assertTask(c,input.taskId,input.intentId,input.actorType==='human'?s.id:undefined);await assertAndroidNetwork(c,input.taskId);
   if(s.state!=='running')throw new AndroidError('SESSION_NOT_RUNNING','会话尚未运行或正在停止',409);
   const observing=input.observer===true&&['screenshot','ui_dump','foreground','logcat'].includes(input.kind);
   if((!observing&&s.control_owner!==(input.actorType??'worker'))||String(s.control_confirmed_revision)!==String(s.control_revision)||(input.controlRevision&&String(s.control_revision)!==input.controlRevision))throw new AndroidError('STALE_CONTROL_REVISION','设备控制权已变更或节点尚未确认，请重新观察',409);
   if(!l||l.session_id!==s.id||l.state!=='active'||!l.expires_at||new Date(l.expires_at).getTime()<=Date.now())throw new AndroidError('STALE_FENCE','设备执行租约已失效',409);
   const d=(await c.query('SELECT * FROM android_devices WHERE id=$1',[s.device_id])).rows[0];
   if(d.deleted_at||d.lifecycle!=='ready'||d.connection_state!=='online')throw new AndroidError('DEVICE_OFFLINE','配置设备当前不可用',503);
   if(d.runtime_generation!==s.runtime_generation)throw new AndroidError('STALE_RUNTIME_GENERATION','运行实例已变化',409);
   input.signal?.throwIfAborted();
   return this.enqueue(c,s,l,{kind:input.kind,payload:input.payload,key:input.idempotencyKey,actor:input.actorKey,actorType:input.actorType,
    deadline:new Date(Date.now()+Math.min(Math.max(input.timeoutMs??30000,1000),300000)).toISOString()});
  });
  return this.wait(String(op.id),input.signal,Math.min(input.timeoutMs??30000,300000));
 }
 async wait(id:string,signal?:AbortSignal,timeoutMs=30000):Promise<Record<string,any>>{
  const until=Date.now()+timeoutMs;
  for(;;){
   const op=(await this.pool.query('SELECT id,state,result_ref,error_code FROM android_operations WHERE id=$1',[id])).rows[0];
   if(!op)throw new AndroidError('DEVICE_NOT_FOUND','动作不存在',404);
   if(['succeeded','failed','cancelled','unknown_outcome'].includes(op.state))return {operation_id:id,state:op.state==='succeeded'?'acked':op.state,result:op.result_ref,reason_code:op.error_code};
   if(signal?.aborted||Date.now()>=until)return{operation_id:id,state:'pending',result:null,note:'动作结果待确认；重试必须使用相同动作标识，不能重复执行'};
   await new Promise(r=>setTimeout(r,100));
  }
 }
}
