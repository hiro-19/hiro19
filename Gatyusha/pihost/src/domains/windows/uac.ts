import {randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {WindowsError,transaction,digest,uuid,event} from './contracts.ts';

export class WindowsUacService {
 constructor(readonly pool:Pool){}
 private async device(db:Pick<Pool,'query'>,id:string){
  if(!uuid(id))throw new WindowsError('INVALID_ARGUMENT','设备标识无效',400);
  const d=(await db.query("SELECT d.*,n.epoch,n.status node_status,n.last_seen_at,n.descriptor FROM windows_devices d JOIN windows_nodes n ON n.id=d.node_id WHERE d.id=$1 AND d.deleted_at IS NULL AND d.kind='physical' AND n.kind='desktop'",[id])).rows[0];
  if(!d)throw new WindowsError('DEVICE_NOT_FOUND','Windows设备不存在',404);return d;
 }
 async status(id:string){
  const d=await this.device(this.pool,id);
  await this.pool.query("UPDATE windows_device_operations SET state=CASE WHEN state='queued' THEN 'failed' ELSE 'unknown_outcome' END,error_code='OPERATION_EXPIRED',finished_at=CASE WHEN state='queued' THEN now() ELSE finished_at END WHERE device_id=$1 AND state IN('queued','dispatched','running') AND deadline_at<=now()",[id]);
  const history=(await this.pool.query('SELECT id,kind,state,before_state,result,error_code,created_at,finished_at FROM windows_device_operations WHERE device_id=$1 ORDER BY created_at DESC LIMIT 20',[id])).rows;
  return {device_id:id,supported:d.descriptor?.capabilities?.uac_policy?.state==='supported',online:d.node_status==='online'&&Date.now()-Date.parse(d.last_seen_at)<15000,current:d.descriptor?.uac_policy??null,history};
 }
 async request(id:string,action:string,key:string,revision:string){
  if(!['enable','restore'].includes(action)||!uuid(key)||typeof revision!=='string'||!/^[a-f0-9]{64}$/.test(revision))throw new WindowsError('INVALID_ARGUMENT','UAC操作参数无效',400);
  return transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM windows_runtime_settings WHERE scope_key='deployment' FOR UPDATE");
   const d=await this.device(c,id),params={action,expected_revision:revision},fingerprint=digest(params);
   const old=(await c.query('SELECT id,state,params_hash FROM windows_device_operations WHERE device_id=$1 AND request_key=$2',[id,key])).rows[0];
   if(old){if(old.params_hash!==fingerprint)throw new WindowsError('IDEMPOTENCY_CONFLICT','同一请求标识不能改变操作');return{ok:true,operation_id:old.id,state:old.state};}
   if(d.descriptor?.capabilities?.uac_policy?.state!=='supported')throw new WindowsError('CONNECTOR_UPGRADE_REQUIRED','请更新Windows连接器后配置管理员提权免确认');
   if(d.node_status!=='online'||Date.now()-Date.parse(d.last_seen_at)>15000)throw new WindowsError('NODE_OFFLINE','连接器离线，未发送系统配置变更');
   const current=d.descriptor?.uac_policy;
   if(current?.state!=='available')throw new WindowsError('POLICY_UNAVAILABLE','尚未读取Windows当前UAC配置');
   if(current.can_configure!==true)throw new WindowsError('ADMINISTRATOR_REQUIRED','请以管理员权限运行连接器后操作');
   if(current.revision!==revision)throw new WindowsError('CONFIG_REVISION_CONFLICT','Windows配置已变化，请刷新后重新确认');
   if(action==='restore'&&!current.backup)throw new WindowsError('UAC_BACKUP_MISSING','没有原配置备份，不能猜测恢复值');
   if(action==='enable'&&!current.uac_enabled)throw new WindowsError('UAC_DISABLED','这台机器的UAC已关闭，请先恢复系统UAC后使用此功能');
   await c.query("UPDATE windows_device_operations SET state=CASE WHEN state='queued' THEN 'failed' ELSE 'unknown_outcome' END,error_code='OPERATION_EXPIRED',finished_at=CASE WHEN state='queued' THEN now() ELSE finished_at END WHERE device_id=$1 AND state IN('queued','dispatched','running') AND deadline_at<=now()",[id]);
   if((await c.query("SELECT 1 FROM windows_device_operations WHERE device_id=$1 AND state IN('queued','dispatched','running')",[id])).rowCount)throw new WindowsError('CONFIGURATION_PENDING','已有配置操作等待设备确认');
   const operationId=randomUUID(),payload={...params,operation_id:operationId,device_id:id,node_epoch:String(d.epoch)};
   await c.query("INSERT INTO windows_device_operations(id,device_id,node_id,kind,request_key,params_hash,payload,before_state,node_epoch,deadline_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '60 seconds')",[operationId,id,d.node_id,'uac.'+action,key,fingerprint,JSON.stringify(payload),JSON.stringify(current),d.epoch]);
   await event(c,'uac_policy_requested',{device_id:id},{operation_id:operationId,action,source:'web',before:current});
   return {ok:true,operation_id:operationId,state:'queued'};
  });
 }
 async pull(node:any){
  if(node.descriptor?.capabilities?.uac_policy?.state!=='supported')return null;
  return transaction(this.pool,async c=>{
   const op=(await c.query("SELECT * FROM windows_device_operations WHERE node_id=$1 AND (state='queued' OR (state IN('dispatched','running','unknown_outcome') AND finished_at IS NULL AND delivered_at<now()-interval '5 seconds')) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED",[node.id])).rows[0];if(!op)return null;
   if(op.state==='queued'&&(String(op.node_epoch)!==String(node.epoch)||Date.parse(op.deadline_at)<=Date.now())){await c.query("UPDATE windows_device_operations SET state='cancelled',error_code='OPERATION_EXPIRED',finished_at=now() WHERE id=$1",[op.id]);return null;}
   await c.query("UPDATE windows_device_operations SET state=CASE WHEN state='queued' THEN 'dispatched' ELSE state END,delivered_at=now() WHERE id=$1",[op.id]);
   return {scope:'device',operation_id:op.id,kind:op.kind,payload:op.payload,params_hash:op.params_hash,deadline_at:op.deadline_at,node_epoch:String(op.node_epoch),query_only:op.state!=='queued'};
  });
 }
 async authorize(node:any,id:string){
  return transaction(this.pool,async c=>{
   const op=(await c.query('SELECT o.*,d.deleted_at FROM windows_device_operations o JOIN windows_devices d ON d.id=o.device_id WHERE o.id=$1 AND o.node_id=$2 FOR UPDATE OF o',[id,node.id])).rows[0];
   if(!op||op.deleted_at||!['dispatched','running'].includes(op.state)||String(op.node_epoch)!==String(node.epoch)||Date.parse(op.deadline_at)<=Date.now())throw new WindowsError('OPERATION_EXPIRED','配置操作授权已失效');
   await c.query("UPDATE windows_device_operations SET state='running' WHERE id=$1",[id]);return{scope:'device',operation_id:id,kind:op.kind,payload:op.payload,params_hash:op.params_hash,node_epoch:String(op.node_epoch)};
  });
 }
 async ack(node:any,id:string,result:any){
  return transaction(this.pool,async c=>{
   const op=(await c.query('SELECT * FROM windows_device_operations WHERE id=$1 AND node_id=$2 FOR UPDATE',[id,node.id])).rows[0];if(!op)throw new WindowsError('OPERATION_NOT_FOUND','配置操作不属于此节点',404);
   if(!result||typeof result.ok!=='boolean'||result.operation_id!==id||result.device_id!==op.device_id||String(result.node_epoch)!==String(op.node_epoch))throw new WindowsError('RESULT_BINDING_MISMATCH','配置回执绑定不匹配',403);
   if(['succeeded','failed','cancelled'].includes(op.state)||op.state==='unknown_outcome'&&op.finished_at){if(op.result&&digest(op.result)!==digest(result))throw new WindowsError('IDEMPOTENCY_CONFLICT','配置回执内容不一致');return{ok:true,state:op.state};}
   if(op.state==='queued')throw new WindowsError('OPERATION_NOT_DISPATCHED','配置操作尚未下发',409);
   const before=result.before,after=result.after;
   const sameValue=(a:any,b:any)=>!!a&&!!b&&a.exists===b.exists&&a.value===b.value&&a.kind===b.kind;
   const sameBackup=!!before?.backup&&!!after?.backup&&digest(after.backup)===digest(before.backup);
   const backupVerified=before?.backup?sameBackup:!!after?.backup&&after.backup.operationId===id&&sameValue(after.backup.original,before?.value);
   const actionVerified=op.kind==='uac.enable'?after?.uac_enabled===true&&after?.value?.exists===true&&after.value.value===0&&after.value.kind==='DWord'&&backupVerified:sameBackup&&sameValue(after?.value,before?.backup?.original);
   const originalVerified=sameValue(before?.value,op.before_state.value)&&digest(before?.backup??null)===digest(op.before_state.backup??null)&&before?.uac_enabled===op.before_state.uac_enabled&&before?.secure_desktop===op.before_state.secure_desktop;
   const verified=result.verified===true&&originalVerified&&before?.revision===op.payload.expected_revision&&after?.state==='available'&&result.changed_key==='ConsentPromptBehaviorAdmin'&&typeof before?.uac_enabled==='boolean'&&typeof before?.secure_desktop==='number'&&before.uac_enabled===after.uac_enabled&&before.secure_desktop===after.secure_desktop&&actionVerified;
   const state=result.ok&&verified?'succeeded':result.reason==='UNKNOWN_OUTCOME'?'unknown_outcome':'failed';
   await c.query('UPDATE windows_device_operations SET state=$2,result=$3,error_code=$4,finished_at=now() WHERE id=$1',[id,state,JSON.stringify(result),state==='succeeded'?null:String(result.reason??'POLICY_VERIFICATION_FAILED')]);
   await event(c,'uac_policy_'+state,{device_id:op.device_id},{operation_id:id,action:op.payload.action,before:result.before,after:result.after,error:result.reason??null});return{ok:true,state};
  });
 }
}
