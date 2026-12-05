import {retentionSQL} from './retention.ts';
import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import {AndroidError} from './errors.ts';
import {assertTask,decimal,digest,event,transaction,uuid} from './contracts.ts';
import {loginHoldSQL} from './login-state.ts';
import {prepareDatabaseJson,postgresText} from '../../db/json.ts';

export class NodeChannel {
 wake?: (deviceId:string)=>Promise<unknown>;
 constructor(readonly pool:Pool,public leaseSeconds=30){}
 async authenticate(token:string):Promise<Record<string,any>>{
  if(!token||token.length>200)throw new AndroidError('DEVICE_UNAUTHORIZED','缺少运行节点凭据',401);
  const n=(await this.pool.query('SELECT * FROM android_nodes WHERE credential_hash=$1',[createHash('sha256').update(token).digest('hex')])).rows[0];
  if(!n||n.status==='revoked')throw new AndroidError('DEVICE_UNAUTHORIZED','运行节点凭据无效或已撤销',401);return n;
 }
 async connect(token:string,input:{instance_id?:string;protocol_version?:number}):Promise<Record<string,any>>{
  const node=await this.authenticate(token);
  if(!uuid(input.instance_id)||input.protocol_version!==2)throw new AndroidError('INVALID_ARGUMENT','需要协议2和有效连接实例标识；请更新连接器',400);
  return transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const n=(await c.query('SELECT * FROM android_nodes WHERE id=$1 FOR UPDATE',[node.id])).rows[0];
   if(n.status==='revoked')throw new AndroidError('DEVICE_UNAUTHORIZED','节点已撤销',401);
   const changed=n.instance_id!==input.instance_id;
   const epoch=changed?(BigInt(n.connection_epoch)+1n).toString():String(n.connection_epoch);
   await c.query("UPDATE android_nodes SET connection_epoch=$2,instance_id=$3,protocol_version=2,status='online',last_seen_at=now() WHERE id=$1",[n.id,epoch,input.instance_id]);
   if(changed){
    // A new process must reconcile its local ledger. Old commands never acquire fresh permissions.
    await c.query("UPDATE android_outbox SET state='unknown_outcome' WHERE node_id=$1 AND state='delivered'",[n.id]);
    await c.query("UPDATE android_operations SET state='cancelled',updated_at=now() WHERE id IN (SELECT operation_id FROM android_outbox WHERE node_id=$1 AND state='pending')",[n.id]);
    await c.query("UPDATE android_outbox SET state='cancelled',completed_at=now() WHERE node_id=$1 AND state='pending'",[n.id]);
    await c.query("UPDATE android_operations SET state='unknown_outcome',error_code='NODE_RECONNECTED',updated_at=now() WHERE id IN (SELECT operation_id FROM android_outbox WHERE node_id=$1 AND state='unknown_outcome') AND state NOT IN ('succeeded','failed','cancelled')",[n.id]);
    await c.query("UPDATE android_device_leases SET expires_at=now() WHERE device_id IN (SELECT id FROM android_devices WHERE node_id=$1) AND state IN ('reserved','active')",[n.id]);
   }
   return{node_id:n.id,connection_epoch:epoch,protocol_version:2,lease_seconds:this.leaseSeconds,server_time:new Date().toISOString()};
  });
 }
 async heartbeat(token:string,input:Record<string,any>):Promise<Record<string,any>>{
  const node=await this.authenticate(token);const epoch=decimal(input.epoch,true);
  if(input.protocol_version!==2||!input.devices||Array.isArray(input.devices)||typeof input.devices!=='object'||Object.keys(input.devices).length>200)throw new AndroidError('INVALID_ARGUMENT','无效节点心跳',400);
  const completed=input.completed_sessions??[];if(!Array.isArray(completed)||completed.length>500||completed.some(id=>!uuid(id)))throw new AndroidError('INVALID_ARGUMENT','已清理会话标识无效',400);
  return transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const n=(await c.query('SELECT * FROM android_nodes WHERE id=$1 FOR UPDATE',[node.id])).rows[0];
   if(n.status==='revoked'||String(n.connection_epoch)!==epoch)throw new AndroidError('DEVICE_UNAUTHORIZED','连接代次失效，请重新连接',409);
   await c.query("UPDATE android_nodes SET status='online',last_seen_at=now(),version=$2,capabilities=$3::jsonb WHERE id=$1",[n.id,String(input.version??'').slice(0,100),JSON.stringify(input.capabilities??{})]);
   if(input.discovery_ok!==false){
    const serials:string[]=[];
    for(const [serial,raw] of Object.entries(input.devices)){
     if(!/^[A-Za-z0-9._:\[\]-]{1,200}$/.test(serial)||!raw||typeof raw!=='object')continue;
     const report=raw as Record<string,any>;serials.push(serial);
     const identity=String(report.identity??'');if(!identity||identity.length>200)continue;
     await c.query(`INSERT INTO android_node_discoveries(node_id,serial,identity,descriptor) VALUES($1,$2,$3,$4::jsonb)
      ON CONFLICT(node_id,serial) DO UPDATE SET identity=EXCLUDED.identity,descriptor=EXCLUDED.descriptor,last_seen_at=now()`,[n.id,serial,identity,JSON.stringify(report)]);
     const d=(await c.query("SELECT * FROM android_devices WHERE node_id=$1 AND transport->>'serial'=$2 AND deleted_at IS NULL FOR UPDATE",[n.id,serial])).rows[0];
     if(!d)continue;
     const conflict=d.transport?.physical_identity&&d.transport.physical_identity!==identity;
     const reboot=report.runtime_key&&d.transport?.runtime_key&&report.runtime_key!==d.transport.runtime_key;
     const generation=Number(d.runtime_generation)+(reboot?1:0);
     const caps=Object.fromEntries(Object.entries(report.caps??{}).filter(([,v])=>v&&typeof v==='object').map(([k,v])=>[k,{...v as any,runtime_generation:generation}]));
     if(!conflict&&!reboot)for(const [key,value] of Object.entries(d.capabilities??{})){const v=value as any;if((!caps[key]||caps[key].state==='unknown')&&v.runtime_generation===generation&&['supported','unsupported'].includes(v.state)&&Date.now()-Date.parse(v.checked_at)<300000)caps[key]=v;}
     const connection=conflict?'identity_conflict':report.state==='device'?'online':report.state==='unauthorized'?'authorizing':'offline';
     await c.query('UPDATE android_devices SET connection_state=$2,capabilities=$3::jsonb,runtime_generation=$4,transport=$5::jsonb,updated_at=now() WHERE id=$1',[d.id,connection,JSON.stringify(caps),generation,JSON.stringify({...d.transport,physical_identity:d.transport?.physical_identity??identity,runtime_key:report.runtime_key??d.transport?.runtime_key,model:report.model,android:report.android,build_type:report.build_type,debuggable:report.debuggable,abi:report.abi,abis:Array.isArray(report.abis)?report.abis.filter((v:unknown)=>typeof v==='string').slice(0,10):[report.abi],sdk:report.sdk})]);
    }
    await c.query("UPDATE android_devices SET connection_state='offline' WHERE node_id=$1 AND deleted_at IS NULL AND NOT (transport->>'serial'=ANY($2::text[]))",[n.id,serials]);
   }else await c.query("UPDATE android_devices SET connection_state='offline' WHERE node_id=$1 AND deleted_at IS NULL",[n.id]);
   // Renew only unexpired, still admitted ownership. A late heartbeat never revives a lease.
   await c.query(`UPDATE android_device_leases l SET expires_at=now()+($2::int*interval '1 second'),updated_at=now()
    FROM android_sessions s JOIN tasks t ON t.id=s.task_id JOIN exploration_nodes e ON e.id=s.intent_id JOIN android_devices d ON d.id=s.device_id
    WHERE l.session_id=s.id AND d.node_id=$1 AND d.runtime_generation=s.runtime_generation AND d.connection_state='online'
    AND l.state IN ('reserved','active') AND s.state IN ('starting','running','paused')
    AND t.status IN('created','running','paused') AND t.deleted_at IS NULL AND (t.deadline_at IS NULL OR t.deadline_at>now()) AND ((l.expires_at>now() AND NOT t.paused AND e.state='running') OR ${loginHoldSQL()} OR ${retentionSQL()})`,[n.id,this.leaseSeconds]);
   const bindings=(await c.query('SELECT id,kind,stable_identity,runtime_generation,transport,profile_id FROM android_devices WHERE node_id=$1 AND deleted_at IS NULL',[n.id])).rows;
   const grants=(await c.query(`SELECT s.id session_id,s.device_id,s.runtime_generation,s.control_owner,s.control_revision,l.fence_epoch,l.expires_at,${loginHoldSQL()} AS login_hold,true AS retain_until_release FROM android_sessions s JOIN tasks t ON t.id=s.task_id JOIN android_device_leases l ON l.session_id=s.id JOIN android_devices d ON d.id=s.device_id WHERE d.node_id=$1 AND l.expires_at>now() AND l.state IN ('reserved','active')`,[n.id])).rows;
   const retained=new Set((await c.query('SELECT id FROM android_sessions WHERE id=ANY($1::uuid[])',[completed])).rows.map(r=>r.id));
   return{forgotten_sessions:completed.filter(id=>!retained.has(id)),node_id:n.id,connection_epoch:epoch,server_time:new Date().toISOString(),bindings:bindings.map(d=>({...d,device_id:d.id,identity:d.stable_identity})),grants:grants.map(g=>({...g,lease_remaining_ms:Math.max(0,new Date(g.expires_at).getTime()-Date.now()),fence_epoch:String(g.fence_epoch),control_revision:String(g.control_revision)}))};
  });
 }
 async pull(token:string,epoch?:string|number):Promise<Record<string,any>|null>{
  const n=await this.authenticate(token);if(String(n.connection_epoch)!==decimal(epoch,true))throw new AndroidError('DEVICE_UNAUTHORIZED','旧连接已失效',409);
  return transaction(this.pool,async c=>{
   const row=(await c.query(`SELECT * FROM android_outbox WHERE node_id=$1 AND
    (state='pending' OR ((state='delivered' OR (state='unknown_outcome' AND completed_at IS NULL)) AND delivered_at<now()-interval '5 seconds'))
    ORDER BY CASE WHEN kind='session_stop' THEN 0 ELSE 1 END,created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,[n.id])).rows[0];
   if(!row)return null;
   const queryOnly=row.state!=='pending';
   if(!queryOnly&&(!row.operation_id||!row.deadline_at||new Date(row.deadline_at).getTime()<=Date.now())){
    await c.query("UPDATE android_outbox SET state='expired',completed_at=now() WHERE id=$1",[row.id]);
    if(row.operation_id)await c.query("UPDATE android_operations SET state='failed',error_code='OPERATION_EXPIRED',updated_at=now() WHERE id=$1 AND state IN ('accepted','dispatched')",[row.operation_id]);return null;
   }
   await c.query("UPDATE android_outbox SET state=CASE WHEN state='unknown_outcome' THEN state ELSE 'delivered' END,attempts=attempts+1,delivered_at=now() WHERE id=$1",[row.id]);
   return{command_id:row.id,kind:row.kind,payload:row.payload,device_id:row.device_id,session_id:row.session_id,query_only:queryOnly};
  });
 }
 async authorize(token:string,commandId:string):Promise<Record<string,any>>{
  const n=await this.authenticate(token);
  return transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const cmd=(await c.query("SELECT * FROM android_outbox WHERE id=$1 AND node_id=$2 AND state='delivered'",[commandId,n.id])).rows[0];
   if(!cmd||!cmd.operation_id||!cmd.deadline_at||new Date(cmd.deadline_at).getTime()<=Date.now())throw new AndroidError('OPERATION_EXPIRED','动作已失效',409);
   const d=(await c.query('SELECT * FROM android_devices WHERE id=$1 FOR UPDATE',[cmd.device_id])).rows[0];
   const l=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[cmd.device_id])).rows[0];
   const s=(await c.query('SELECT * FROM android_sessions WHERE id=$1 FOR UPDATE',[cmd.session_id])).rows[0];
   const current=(await c.query('SELECT status,connection_epoch FROM android_nodes WHERE id=$1',[n.id])).rows[0];
   if(current.status==='revoked'||String(current.connection_epoch)!==String(cmd.payload.connection_epoch))throw new AndroidError('DEVICE_UNAUTHORIZED','节点连接已失效',409);
   if(!s||!l||l.session_id!==s.id||String(l.fence_epoch)!==String(cmd.payload.fence_epoch))throw new AndroidError('STALE_FENCE','动作已不再持有设备',409);
   if(String(s.control_revision)!==String(cmd.payload.control_revision))throw new AndroidError('STALE_CONTROL_REVISION','设备控制权已变更',409);
   if(cmd.kind==='session_stop'){
    if(!['stopping','cleaning','quarantined'].includes(s.state))throw new AndroidError('CLEANUP_PENDING','清理授权已失效',409);
   }else{
    if(!await this.retainedResumeCommand(c,cmd,s))await assertTask(c,Number(s.task_id),Number(s.intent_id),await this.loginCommandSession(c,cmd,s));
    if(d.deleted_at||d.runtime_generation!==s.runtime_generation||s.runtime_generation!==cmd.payload.runtime_generation)throw new AndroidError('STALE_RUNTIME_GENERATION','设备实例已更改',409);
    if(d.connection_state!=='online'||d.lifecycle!=='ready')throw new AndroidError('DEVICE_OFFLINE','设备已离线',503);
    if(!l.expires_at||new Date(l.expires_at).getTime()<=Date.now()||!['reserved','active'].includes(l.state))throw new AndroidError('STALE_FENCE','租约已过期',409);
    if(s.control_owner!==cmd.payload.control_owner||(!['starting','running'].includes(s.state)))throw new AndroidError('STALE_CONTROL_REVISION','会话已撤权',409);
   }
   return{command_id:cmd.id,operation_id:cmd.operation_id,kind:cmd.kind,payload:cmd.payload,lease_expires_at:l.expires_at,lease_remaining_ms:l.expires_at?Math.max(0,new Date(l.expires_at).getTime()-Date.now()):0,server_time:new Date().toISOString()};
  });
 }
 async ack(token:string,commandId:string,state:string,result?:unknown):Promise<{ok:boolean;state:string}>{
  const n=await this.authenticate(token);let wake:string|null=null;
  const outcome=await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const ref=(await c.query('SELECT device_id FROM android_outbox WHERE id=$1 AND node_id=$2',[commandId,n.id])).rows[0];
   if(!ref)throw new AndroidError('DEVICE_NOT_FOUND','命令不存在',404);
   await c.query('SELECT id FROM android_devices WHERE id=$1 FOR UPDATE',[ref.device_id]);
   const l=(await c.query('SELECT * FROM android_device_leases WHERE device_id=$1 FOR UPDATE',[ref.device_id])).rows[0];
   const cmd=(await c.query('SELECT * FROM android_outbox WHERE id=$1 FOR UPDATE',[commandId])).rows[0];
   const s=(await c.query('SELECT * FROM android_sessions WHERE id=$1 FOR UPDATE',[cmd.session_id])).rows[0];
   const r=result as Record<string,any>|undefined;
   if(!['acked','failed','unknown_outcome'].includes(state)||!r||typeof r.ok!=='boolean')throw new AndroidError('INVALID_ARGUMENT','无效的动作结果',400);
   for(const k of ['operation_id','device_id','session_id','fence_epoch','control_revision','runtime_generation'])if(String(r[k])!==String(k==='operation_id'?cmd.operation_id:cmd.payload[k]))throw new AndroidError('DEVICE_UNAUTHORIZED','结果绑定不匹配: '+k,409);
   if(['acked','failed','expired','cancelled'].includes(cmd.state)){
    const original=cmd.result_encoding?.format==='json-utf8-base64-v1'?JSON.parse(Buffer.from(cmd.result_encoding.original_json_base64,'base64').toString('utf8')):cmd.result;
    if(cmd.result&&digest(original)!==digest(r))throw new AndroidError('IDEMPOTENCY_CONFLICT','重复确认结果不一致',409);return{ok:true,state:cmd.state};
   }
   const receipt=prepareDatabaseJson(r),encoding=JSON.stringify(receipt.encoding);
   const owned=l&&s&&l.session_id===s.id&&String(l.fence_epoch)===String(cmd.payload.fence_epoch)&&String(s.control_revision)===String(cmd.payload.control_revision);
   if(!owned){await c.query("UPDATE android_outbox SET state='expired',result=$2,result_encoding=$3,completed_at=now() WHERE id=$1",[cmd.id,receipt.json,encoding]);await c.query("UPDATE android_operations SET state='cancelled',error_code='STALE_FENCE',updated_at=now() WHERE id=$1 AND state IN ('accepted','dispatched','running','cancel_requested')",[cmd.operation_id]);return{ok:true,state:'stale_rejected'};}
   let effective=state==='unknown_outcome'?'unknown_outcome':state==='acked'&&r.ok?'acked':'failed';
   let serverError:string|null=null;
   if(cmd.kind!=='session_stop'){
    const humanSession=await this.loginCommandSession(c,cmd,s);
    const retained=await this.retainedResumeCommand(c,cmd,s)||s.pause_retained&&s.retained_at&&new Date(cmd.created_at)<=new Date(s.retained_at);
    const task=(await c.query("SELECT 1 FROM tasks t JOIN exploration_nodes e ON e.task_id=t.id JOIN android_devices d ON d.id=$3 WHERE t.id=$1 AND e.id=$2 AND t.status IN('running','paused') AND t.deleted_at IS NULL AND (t.deadline_at IS NULL OR t.deadline_at>now()) AND ((NOT t.paused AND e.state='running') OR ($5::uuid IS NOT NULL AND t.paused) OR $6::boolean) AND d.runtime_generation=$4",[s.task_id,s.intent_id,s.device_id,s.runtime_generation,humanSession??null,!!retained])).rowCount;
    if(!task||!l.expires_at||new Date(l.expires_at).getTime()<=Date.now()||!['reserved','active'].includes(l.state)){effective='failed';serverError='STALE_FENCE';}
   }

   if(cmd.kind==='session_start'&&(r.boot_completed!=='1'||!['starting'].includes(s.state)))effective='failed';
   if(cmd.kind==='session_stop'&&(!r.cleanup?.complete||r.stopped!==true))effective='failed';
   await c.query('UPDATE android_outbox SET state=$2,result=$3,result_encoding=$4,completed_at=now() WHERE id=$1',[cmd.id,effective,receipt.json,encoding]);
   await c.query('UPDATE android_operations SET state=$2,result_ref=$3,error_code=$4,result_encoding=$5,updated_at=now() WHERE id=$1',[cmd.operation_id,effective==='acked'?'succeeded':effective,receipt.json,effective==='acked'?null:serverError??postgresText(String(r.reason??effective)),encoding]);
   if(effective==='acked'){
    const key:Record<string,string>={screenshot:'screenshot',ui_dump:'ui_snapshot',logcat:'logcat',frida_probe:'frida_service',frida_load:'frida_attach',cdp_list:'cdp',capture_start:'https_capture'};
    const capability=cmd.kind==='runtime_probe'?'root':key[cmd.kind];
    if(capability&&(cmd.kind!=='cdp_list'||r.pages?.length))await c.query("UPDATE android_devices SET capabilities=jsonb_set(capabilities,ARRAY[$2::text],$3::jsonb) WHERE id=$1 AND runtime_generation=$4",[s.device_id,capability,JSON.stringify({state:cmd.kind==='runtime_probe'&&r.root!==true?'unsupported':'supported',runtime_generation:s.runtime_generation,checked_at:new Date().toISOString(),reason_code:null}),s.runtime_generation]);
   }
   if(cmd.kind==='session_start'){
    if(effective==='acked'){
     const d=(await c.query('SELECT runtime_generation FROM android_devices WHERE id=$1',[s.device_id])).rows[0];
     if(d.runtime_generation!==s.runtime_generation)throw new AndroidError('STALE_RUNTIME_GENERATION','启动结果属于旧实例',409);
     await c.query("UPDATE android_sessions SET state='running',control_confirmed_revision=control_revision WHERE id=$1",[s.id]);await c.query("UPDATE android_device_requests SET state='granted' WHERE id=$1",[s.request_id]);
     await c.query("UPDATE android_device_leases SET state='active',expires_at=now()+($3::int*interval '1 second') WHERE device_id=$1 AND session_id=$2",[s.device_id,s.id,this.leaseSeconds]);
    }else{
     await c.query("UPDATE android_sessions SET state='quarantined',last_error=$2 WHERE id=$1",[s.id,serverError??postgresText(String(r.reason??'START_UNCERTAIN'))]);
     await c.query("UPDATE android_device_leases SET state='quarantined' WHERE device_id=$1",[s.device_id]);
     await c.query("INSERT INTO android_cleanup_jobs(session_id,device_id,state,reason,last_error) VALUES($1,$2,'blocked','start_failed',$3) ON CONFLICT(session_id) DO UPDATE SET state='blocked',last_error=EXCLUDED.last_error",[s.id,s.device_id,serverError??postgresText(String(r.reason??'START_UNCERTAIN'))]);
    }
   }
   if(['session_control','session_resume'].includes(cmd.kind)&&effective==='acked')await c.query('UPDATE android_sessions SET control_confirmed_revision=control_revision WHERE id=$1',[s.id]);
   if(cmd.kind==='session_stop'){
    if(effective==='acked'){
     await c.query("UPDATE android_sessions SET state='ended',ended_at=now(),cleanup_result=$2 WHERE id=$1",[s.id,JSON.stringify(receipt.value.cleanup)]);
     await c.query("UPDATE android_device_requests SET state='completed' WHERE id=$1",[s.request_id]);
     await c.query("UPDATE android_device_leases SET state='free',session_id=NULL,expires_at=NULL WHERE device_id=$1 AND session_id=$2",[s.device_id,s.id]);
     await c.query("UPDATE android_cleanup_jobs SET state='completed',last_error=NULL,updated_at=now() WHERE session_id=$1",[s.id]);
     await c.query('UPDATE android_artifact_tokens SET revoked_at=now() WHERE session_id=$1',[s.id]);wake=s.device_id;
    }else{
     await c.query("UPDATE android_sessions SET state='quarantined',last_error=$2 WHERE id=$1",[s.id,postgresText(String(r.reason??'CLEANUP_FAILED'))]);
     await c.query("UPDATE android_device_leases SET state='quarantined' WHERE device_id=$1 AND session_id=$2",[s.device_id,s.id]);
     await c.query("UPDATE android_cleanup_jobs SET state='blocked',last_error=$2,attempts=attempts+1,updated_at=now() WHERE session_id=$1",[s.id,postgresText(String(r.reason??'CLEANUP_FAILED'))]);
    }
   }
   await event(c,cmd.kind+'_result',s,{operation_id:cmd.operation_id,state:effective,result:receipt.value,...(receipt.encoding?{receipt_encoding:{format:receipt.encoding.format,paths:receipt.encoding.paths}}:{})});return{ok:true,state:effective};
  });
  if(wake)await this.wake?.(wake);return outcome;
 }
 async reconcile(nodeId:string):Promise<Record<string,unknown>>{return{node_id:nodeId,operations:(await this.pool.query("SELECT operation_id,state,session_id FROM android_outbox WHERE node_id=$1 AND state IN ('delivered','unknown_outcome')",[nodeId])).rows};}
 private async retainedResumeCommand(c:import('pg').PoolClient,cmd:Record<string,any>,session:Record<string,any>){
  if(!['session_start','apk_install','session_resume'].includes(cmd.kind)||!session.pause_retained||session.resume_operation_id!==cmd.operation_id)return false;
  return !!(await c.query("SELECT 1 FROM tasks t JOIN android_operations o ON o.id=$2 AND o.actor_type='admin' AND o.actor_id='task-lifecycle' WHERE t.id=$1 AND t.deleted_at IS NULL AND t.status IN('created','running','paused') AND (t.deadline_at IS NULL OR t.deadline_at>now())",[session.task_id,cmd.operation_id])).rowCount;
 }
 private async loginCommandSession(c:import('pg').PoolClient,cmd:Record<string,any>,session:Record<string,any>):Promise<string|undefined>{
  const a=(await c.query('SELECT state FROM android_login_assistance WHERE session_id=$1',[session.id])).rows[0];if(!a)return;
  if(cmd.kind==='session_control'&&((a.state==='pausing'&&cmd.payload.control_owner==='human')||(a.state==='resuming'&&cmd.payload.control_owner==='worker')))return session.id;
  if(a.state!=='active'||cmd.payload.control_owner!=='human'||!['screenshot','ui_dump','foreground','logcat','input_tap','input_swipe','input_key','input_text'].includes(cmd.kind))return;
  if((await c.query("SELECT 1 FROM android_operations WHERE id=$1 AND actor_type='human'",[cmd.operation_id])).rowCount)return session.id;
 }
}
