import type {Pool} from 'pg';
import {AndroidError} from './errors.ts';
import {AndroidDevices,deviceDto} from './devices.ts';
import type {SelectionView} from './types.ts';
import {decimal,transaction,uuid} from './contracts.ts';
export class AndroidSelection {
 constructor(readonly pool:Pool,private devices=new AndroidDevices(pool)){}
 async view():Promise<SelectionView>{
  const r=(await this.pool.query(`SELECT s.*,row_to_json(d) device_data,n.status node_status,n.protocol_version,n.last_seen_at,l.state lease_state
   FROM android_selection s LEFT JOIN android_devices d ON d.id=s.selected_device_id LEFT JOIN android_nodes n ON n.id=d.node_id LEFT JOIN android_device_leases l ON l.device_id=d.id WHERE s.scope_key='deployment'`)).rows[0];
  if(!r)throw new AndroidError('ANDROID_NOT_CONFIGURED','设备配置行不存在',503);
  const d=r.device_data?deviceDto({...r.device_data,node_status:r.node_status,last_seen_at:r.last_seen_at,lease_state:r.lease_state}):null;
  const reason=!r.selected_device_id?'ANDROID_NOT_CONFIGURED':!d||d.removed?'DEVICE_REMOVED':r.lease_state==='quarantined'?'DEVICE_QUARANTINED':d.lifecycle!=='ready'||d.connection_state!=='online'?'DEVICE_OFFLINE':r.node_status!=='online'||r.protocol_version!==2||!r.last_seen_at||Date.now()-new Date(r.last_seen_at).getTime()>30000?'ANDROID_RUNTIME_UNAVAILABLE':r.lease_state&&r.lease_state!=='free'?'DEVICE_BUSY':null;
  return{scope_key:'deployment',revision:String(r.revision),selected_device_id:r.selected_device_id,device:d,configured:!!r.selected_device_id,ready:!reason,reason_code:reason,updated_at:new Date(r.updated_at).toISOString(),updated_by:r.updated_by};
 }
 async set(input:{device_id:string|null;expected_revision:string;updated_by?:string}):Promise<SelectionView>{
  const expected=decimal(input.expected_revision,true);if(input.device_id!==null&&!uuid(input.device_id))throw new AndroidError('INVALID_ARGUMENT','设备ID无效',400);
  await transaction(this.pool,async c=>{
   const current=(await c.query("SELECT * FROM android_selection WHERE scope_key='deployment' FOR UPDATE")).rows[0];
   if(String(current.revision)!==expected)throw new AndroidError('CONFIG_REVISION_CONFLICT','其他窗口已修改设备配置，请刷新',409,{current_revision:String(current.revision),selected_device_id:current.selected_device_id});
   if(current.selected_device_id===input.device_id)return;
   if(input.device_id){const target=(await c.query('SELECT deleted_at FROM android_devices WHERE id=$1 FOR UPDATE',[input.device_id])).rows[0];if(!target)throw new AndroidError('DEVICE_NOT_FOUND','目标设备不存在',404);if(target.deleted_at)throw new AndroidError('DEVICE_REMOVED','目标设备已移除',410);}
   if(current.selected_device_id){
    const active=(await c.query(`SELECT 1 FROM android_device_leases WHERE device_id=$1 AND state<>'free' UNION ALL
     SELECT 1 FROM android_device_requests WHERE device_id=$1 AND state IN ('queued','waiting_device','starting','granted','cancelling') UNION ALL
     SELECT 1 FROM android_sessions WHERE device_id=$1 AND state NOT IN ('ended','failed') LIMIT 1`,[current.selected_device_id])).rowCount;
    if(active)throw new AndroidError('DEVICE_SELECTION_IN_USE','设备仍有排队、运行或清理任务，请先停止并完成清理',409);
   }
   const changed=(await c.query("UPDATE android_selection SET selected_device_id=$1,revision=revision+1,updated_at=now(),updated_by=$2 WHERE scope_key='deployment' RETURNING revision",[input.device_id,input.updated_by??'admin'])).rows[0];
   await c.query("INSERT INTO android_events(kind,device_id,payload) VALUES('selection_changed',$1,$2::jsonb)",[input.device_id,JSON.stringify({from:current.selected_device_id,revision:String(changed.revision)})]);
  });return this.view();
 }
 async configuredOrThrow(){const v=await this.view();if(!v.device)throw new AndroidError('ANDROID_NOT_CONFIGURED','请在设备管理选择设备',409);if(v.device.removed)throw new AndroidError('DEVICE_REMOVED','配置设备已移除',410);return{device:v.device,selection_revision:v.revision};}
}
