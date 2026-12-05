import {randomUUID} from 'node:crypto';
import type {Pool} from 'pg';
import {AndroidError} from './errors.ts';
import {digest,transaction,uuid} from './contracts.ts';
import {NodeChannel} from './node-channel.ts';

/** Lifecycle commands have their own ledger: they exist before a testing session. */
export class AndroidVirtual {
 constructor(readonly pool:Pool,readonly channel:NodeChannel){}
 async profiles(token:string,input:unknown):Promise<Record<string,any>>{
  const n=await this.channel.authenticate(token);
  if(n.kind!=='platform'||!Array.isArray(input)||input.length>100)throw new AndroidError('INVALID_ARGUMENT','需要平台节点镜像清单',400);
  return transaction(this.pool,async c=>{
   await c.query('UPDATE android_image_profiles SET enabled=false WHERE node_id=$1',[n.id]);const ids=[];
   for(const p of input){
    if(!p||typeof p.key!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(p.key)||!p.name||String(p.name).length>120||!Number.isInteger(p.api_level)||p.api_level<21||!['x86_64','arm64-v8a','x86','armeabi-v7a'].includes(p.abi)||!/^[a-f0-9]{64}$/.test(p.image_digest)||p.validation?.boot_completed!=='1'||p.validation?.sdk!==p.api_level||p.validation?.abi!==p.abi)throw new AndroidError('PROFILE_NOT_READY','镜像必须完成真实启动与SDK/ABI验证',422);
    const r=(await c.query(`INSERT INTO android_image_profiles(id,name,api_level,abi,image_digest,runtime_manifest,validation_state,enabled,node_id,local_key)
     VALUES($1,$2,$3,$4,$5,$6,'validated',true,$7,$8) ON CONFLICT(node_id,local_key) DO UPDATE SET api_level=EXCLUDED.api_level,abi=EXCLUDED.abi,image_digest=EXCLUDED.image_digest,runtime_manifest=EXCLUDED.runtime_manifest,validation_state='validated',enabled=true RETURNING id`,[randomUUID(),n.id.slice(0,8)+' / '+p.name+' / '+p.key,p.api_level,p.abi,p.image_digest,JSON.stringify({runtime:p.runtime??'emulator',validation:p.validation,emulator_version:p.emulator_version}),n.id,p.key])).rows[0];ids.push(r.id);
   }return{ok:true,profiles:ids};
  });
 }
 async pull(token:string,epoch:string):Promise<Record<string,any>|null>{
  const n=await this.channel.authenticate(token);if(n.kind!=='platform'||String(n.connection_epoch)!==epoch)throw new AndroidError('DEVICE_UNAUTHORIZED','平台节点连接已失效',409);
  return transaction(this.pool,async c=>{
   const j=(await c.query("SELECT * FROM android_device_jobs WHERE node_id=$1 AND (state='pending' OR (state='delivered' AND delivered_at<now()-interval '5 seconds')) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED",[n.id])).rows[0];if(!j)return null;
   if(j.state==='pending'&&new Date(j.deadline_at).getTime()<=Date.now()){await c.query("UPDATE android_device_jobs SET state='failed',result='{"+'"reason":"OPERATION_EXPIRED"' +"}' WHERE id=$1",[j.id]);await c.query("UPDATE android_devices SET lifecycle='failed' WHERE id=$1 AND lifecycle='creating'",[j.device_id]);return null;}
   await c.query("UPDATE android_device_jobs SET state='delivered',delivered_at=now() WHERE id=$1",[j.id]);return{job_id:j.id,device_id:j.device_id,kind:j.kind,payload:j.payload,deadline_at:j.deadline_at,query_only:j.state==='delivered'};
  });
 }
 async authorize(token:string,id:string):Promise<Record<string,any>>{
  const n=await this.channel.authenticate(token);const j=(await this.pool.query("SELECT j.*,d.deleted_at,d.lifecycle FROM android_device_jobs j JOIN android_devices d ON d.id=j.device_id WHERE j.id=$1 AND j.node_id=$2 AND j.state='delivered'",[id,n.id])).rows[0];
  if(!j||new Date(j.deadline_at).getTime()<=Date.now()||(j.kind==='create'&&(j.deleted_at||j.lifecycle!=='creating')))throw new AndroidError('OPERATION_EXPIRED','虚拟设备创建/销毁授权已失效',409);return{job_id:j.id,device_id:j.device_id,kind:j.kind,payload:j.payload,deadline_at:j.deadline_at};
 }
 async ack(token:string,id:string,result:Record<string,any>):Promise<Record<string,any>>{
  const n=await this.channel.authenticate(token);return transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const j=(await c.query('SELECT * FROM android_device_jobs WHERE id=$1 AND node_id=$2 FOR UPDATE',[id,n.id])).rows[0];if(!j)throw new AndroidError('DEVICE_NOT_FOUND','虚拟设备作业不存在',404);
   if(!result||typeof result.ok!=='boolean'||result.device_id!==j.device_id||result.job_id!==j.id)throw new AndroidError('INVALID_ARGUMENT','作业结果归属不符',400);
   if(['succeeded','failed','unknown_outcome'].includes(j.state)){if(digest(j.result)!==digest(result))throw new AndroidError('IDEMPOTENCY_CONFLICT','作业结果冲突',409);return{ok:true};}
   let success=result.ok;
   if(j.kind==='create'&&success){const d=result.descriptor;if(!d||!(j.payload.runtime==='redroid'?/^127[.]0[.]0[.]1:15[0-9]{3}$/:/^emulator-[0-9]{4,5}$/).test(d.serial)||d.boot_completed!=='1'||!d.identity||!d.runtime_key||d.sdk!==j.payload.api_level||d.abi!==j.payload.abi)throw new AndroidError('PROFILE_NOT_READY','虚拟设备未验证启动或镜像SDK/ABI不符',422);
    await c.query("UPDATE android_devices SET lifecycle='ready',connection_state='online',runtime_generation=runtime_generation+1,transport=$2,capabilities=$3,revision=revision+1,updated_at=now() WHERE id=$1 AND lifecycle='creating'",[j.device_id,JSON.stringify({...d,kind:'emulator',physical_identity:d.identity}),JSON.stringify(d.caps??{})]);
   }else if(j.kind==='destroy'&&success){if(result.stopped!==true)throw new AndroidError('CLEANUP_PENDING','尚未确认虚拟机已停止',409);await c.query("UPDATE android_devices SET lifecycle='removed',connection_state='offline',deleted_at=now(),revision=revision+1 WHERE id=$1",[j.device_id]);}
   else await c.query("UPDATE android_devices SET lifecycle='failed',connection_state='offline',transport=transport||$2::jsonb,revision=revision+1 WHERE id=$1",[j.device_id,JSON.stringify({last_error:result.reason??'UNKNOWN_OUTCOME'})]);
   await c.query('UPDATE android_device_jobs SET state=$2,result=$3 WHERE id=$1',[j.id,success?'succeeded':result.reason==='UNKNOWN_OUTCOME'?'unknown_outcome':'failed',JSON.stringify(result)]);return{ok:true};
  });
 }
}
