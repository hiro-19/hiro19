import path from 'node:path';
import {unlink} from 'node:fs/promises';
import {transaction} from './contracts.ts';
import {AndroidVirtual} from './virtual.ts';
import type {Pool} from 'pg';
import {AndroidDevices} from './devices.ts';
import {AndroidSelection} from './selection.ts';
import {AndroidBroker} from './broker.ts';
import {ConnectorEnrollment} from './connector-enrollment.ts';
import {NodeChannel} from './node-channel.ts';
import {AndroidArtifacts} from './artifacts.ts';
import {AndroidError} from './errors.ts';
import {AndroidLoginAssistance} from './login-assistance.ts';
export interface AndroidOptions {enabled:boolean;nodeProtocolVersion:number;leaseSeconds:number;queueWaitSeconds:number;maxDevicesPerDeployment:number;dataDir:string}
export function androidOptions(raw?:Partial<AndroidOptions>):AndroidOptions{
 const integer=(key:keyof AndroidOptions,fallback:number,min:number,max:number)=>{const n=Number(raw?.[key]??fallback);if(!Number.isSafeInteger(n)||n<min||n>max)throw new Error('android.'+key+'范围无效');return n;};
 return{enabled:raw?.enabled===true,nodeProtocolVersion:2,leaseSeconds:integer('leaseSeconds',30,10,300),queueWaitSeconds:integer('queueWaitSeconds',300,1,86400),maxDevicesPerDeployment:integer('maxDevicesPerDeployment',100,1,10000),dataDir:path.resolve(raw?.dataDir??process.env.GATYUSHA_DATA_DIR??'data')};
}
export class AndroidService{
 readonly login:AndroidLoginAssistance;
 readonly virtual:AndroidVirtual;readonly devices:AndroidDevices;readonly selection:AndroidSelection;readonly broker:AndroidBroker;readonly connector:ConnectorEnrollment;readonly channel:NodeChannel;readonly artifacts:AndroidArtifacts;
 private timer?:NodeJS.Timeout;private maintaining=false;
 constructor(readonly pool:Pool,readonly options:AndroidOptions){
  this.devices=new AndroidDevices(pool);this.selection=new AndroidSelection(pool,this.devices);this.connector=new ConnectorEnrollment(pool);this.channel=new NodeChannel(pool,options.leaseSeconds);
  this.virtual=new AndroidVirtual(pool,this.channel);
  this.artifacts=new AndroidArtifacts(pool,options.dataDir);this.broker=new AndroidBroker(pool,options.leaseSeconds,this.artifacts.root);this.channel.wake=id=>this.broker.pump(id);
  this.login=new AndroidLoginAssistance(pool,this.broker);
 }
 get enabled():boolean{return this.options.enabled;}
 async loadSettings():Promise<void>{const r=(await this.pool.query("SELECT settings FROM android_runtime_settings WHERE scope_key='deployment'")).rows[0];if(r)Object.assign(this.options,androidOptions({...this.options,...r.settings,dataDir:this.options.dataDir}));this.broker.leaseSeconds=this.options.leaseSeconds;this.channel.leaseSeconds=this.options.leaseSeconds;}
 async settings():Promise<Record<string,any>>{const r=(await this.pool.query("SELECT revision FROM android_runtime_settings WHERE scope_key='deployment'")).rows[0];const {dataDir,nodeProtocolVersion,...settings}=this.options;return{revision:String(r?.revision??1),settings};}
 async setSettings(value:Record<string,unknown>,expected:string):Promise<Record<string,any>>{
  if(!value||Array.isArray(value)||typeof value!=='object'||Object.keys(value).some(k=>!['enabled','leaseSeconds','queueWaitSeconds','maxDevicesPerDeployment'].includes(k))||('enabled'in value&&typeof value.enabled!=='boolean'))throw new AndroidError('INVALID_ARGUMENT','运行环境设置无效',400);
  let valid:AndroidOptions;try{valid=androidOptions({...this.options,...value});}catch(e){throw new AndroidError('INVALID_ARGUMENT',String(e),400);}
  const {dataDir,...config}=valid;const r=await this.pool.query("UPDATE android_runtime_settings SET settings=$2::jsonb,revision=revision+1 WHERE scope_key='deployment' AND revision=$1 RETURNING revision",[expected,JSON.stringify(config)]);if(!r.rowCount)throw new AndroidError('CONFIG_REVISION_CONFLICT','运行环境设置已修改，请刷新',409);
  Object.assign(this.options,valid);this.broker.leaseSeconds=valid.leaseSeconds;this.channel.leaseSeconds=valid.leaseSeconds;await this.maintain();return this.settings();
 }
 start():void{if(this.timer)return;this.timer=setInterval(()=>void this.maintain().catch(e=>console.error('[android] maintenance',String(e))),3000);this.timer.unref();void this.maintain().catch(e=>console.error('[android] recovery',String(e)));}
 stop():void{if(this.timer)clearInterval(this.timer);this.timer=undefined;}
 async cleanDeletedTaskFiles(taskId?:number):Promise<void>{
  const files=(await this.pool.query('SELECT artifact_id FROM android_task_file_cleanup WHERE ($1::bigint IS NULL OR task_id=$1) ORDER BY created_at LIMIT 100',[taskId??null])).rows;
  for(const f of files){
   try{await unlink(path.join(this.artifacts.root,f.artifact_id)).catch(e=>{if(e.code!=='ENOENT')throw e;});await this.pool.query('DELETE FROM android_task_file_cleanup WHERE artifact_id=$1',[f.artifact_id]);}
   catch(e){await this.pool.query('UPDATE android_task_file_cleanup SET last_error=$2 WHERE artifact_id=$1',[f.artifact_id,String(e).slice(0,1000)]);if(taskId!==undefined)throw e;}
  }
 }
 /** The HTTP host has already drained task workers. Never erase cleanup proof while a device is still owned. */
 async prepareTaskDeletion(taskId:number):Promise<void>{
  await this.broker.cancelTask(taskId,undefined,'task_deleted');
  await transaction(this.pool,async c=>{
   await c.query("SELECT scope_key FROM android_selection WHERE scope_key='deployment' FOR UPDATE");
   const sessions=(await c.query('SELECT id,state,cleanup_result FROM android_sessions WHERE task_id=$1 FOR UPDATE',[taskId])).rows;
   if(sessions.some(s=>s.state!=='ended'||s.cleanup_result?.complete!==true))throw new AndroidError('CLEANUP_PENDING','安卓设备正在清理，确认结束后可重新删除任务',409);
   const ids=sessions.map(s=>s.id);
   if((await c.query("SELECT 1 FROM android_device_leases WHERE session_id=ANY($1::uuid[]) AND state<>'free'",[ids])).rowCount)throw new AndroidError('CLEANUP_PENDING','设备仍被占用，不能删除清理记录',409);
   await c.query('INSERT INTO android_task_file_cleanup(artifact_id,task_id) SELECT id,task_id FROM android_artifacts WHERE task_id=$1 ON CONFLICT DO NOTHING',[taskId]);
   for(const table of ['android_snapshots','android_artifact_tokens','android_artifacts','android_test_items','android_events'])await c.query('DELETE FROM '+table+' WHERE task_id=$1',[taskId]);
   for(const table of ['android_outbox','android_operations','android_cleanup_jobs'])await c.query('DELETE FROM '+table+' WHERE session_id=ANY($1::uuid[])',[ids]);
   await c.query('DELETE FROM android_sessions WHERE task_id=$1',[taskId]);
   await c.query('DELETE FROM android_device_requests WHERE task_id=$1',[taskId]);
  });
  await this.cleanDeletedTaskFiles(taskId);
 }
 async maintain():Promise<void>{
  if(this.maintaining)return;this.maintaining=true;
  try{
   await this.pool.query("UPDATE android_nodes SET status='offline' WHERE status='online' AND last_seen_at<now()-interval '30 seconds'");
   await this.pool.query("UPDATE android_devices SET connection_state='offline' WHERE node_id IN (SELECT id FROM android_nodes WHERE status<>'online') AND connection_state<>'identity_conflict'");
   if(!this.enabled){const rows=(await this.pool.query("SELECT DISTINCT task_id FROM android_sessions WHERE state IN ('starting','running','paused','recovering')")).rows;for(const r of rows)await this.broker.cancelTask(Number(r.task_id));}
   await this.broker.maintain();
   await this.login.maintain();
   const jobs=(await this.pool.query(`SELECT j.session_id FROM android_cleanup_jobs j JOIN android_devices d ON d.id=j.device_id JOIN android_nodes n ON n.id=d.node_id
    WHERE j.state IN ('pending','blocked') AND j.next_attempt_at<=now() AND n.status='online' AND n.protocol_version=2
    AND NOT EXISTS(SELECT 1 FROM android_outbox o WHERE o.session_id=j.session_id AND o.kind='session_stop' AND o.state IN ('pending','delivered')) LIMIT 10`)).rows;
   for(const j of jobs){await this.broker.retryCleanup(j.session_id);await this.pool.query("UPDATE android_cleanup_jobs SET next_attempt_at=now()+interval '30 seconds',attempts=attempts+1 WHERE session_id=$1",[j.session_id]);}
   await this.pool.query("UPDATE android_artifact_tokens SET revoked_at=now() WHERE expires_at<=now() AND revoked_at IS NULL");
   await this.cleanDeletedTaskFiles();
  }finally{this.maintaining=false;}
 }
 async report(taskId:number,intentId=0,title='APK测试报告'):Promise<Record<string,any>>{
  if(!(await this.pool.query('SELECT id FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rowCount)throw new AndroidError('DEVICE_NOT_FOUND','任务不存在',404);
  const sessions=(await this.pool.query('SELECT s.*,d.name device_name,d.kind,d.transport FROM android_sessions s JOIN android_devices d ON d.id=s.device_id WHERE s.task_id=$1 ORDER BY s.started_at',[taskId])).rows;
  const items=(await this.pool.query('SELECT * FROM android_test_items WHERE task_id=$1 ORDER BY intent_id,key',[taskId])).rows;
  const artifacts=(await this.pool.query('SELECT * FROM android_artifacts WHERE task_id=$1 AND kind<>\'report\' ORDER BY created_at',[taskId])).rows;
  const operations=(await this.pool.query('SELECT o.* FROM android_operations o JOIN android_sessions s ON s.id=o.session_id WHERE s.task_id=$1 ORDER BY o.created_at',[taskId])).rows;
  const findings=(await this.pool.query('SELECT id,name AS title,severity,status FROM findings WHERE task_id=$1',[taskId])).rows;
  const incomplete=items.length===0||items.some(i=>i.required&&i.status!=='executed');const cleaning=sessions.some(s=>s.state!=='ended'||s.cleanup_result?.complete!==true);
  const esc=(v:unknown)=>String(v??'').replace(/[|\r\n]/g,' ');
  const lines=['# '+esc(title),'','生成时间：'+new Date().toISOString(),'任务：'+taskId,'覆盖状态：'+(incomplete?'未完成（含待执行、失败、阻塞或跳过的必需项）':'计划已执行；不代表应用无漏洞'),'设备清理：'+(cleaning?'仍有会话待清理/结束':'受管资源已清理（不涵盖未登记的外部修改）'),'', '## 输入APK'];
  for(const a of artifacts.filter(a=>a.kind==='apk'))lines.push('- '+esc(a.metadata?.name)+' · '+esc(a.metadata?.package)+' · SHA-256 `'+a.sha256+'` · 签名 '+esc(a.metadata?.signature?.state));
  lines.push('','## 设备与会话');for(const s of sessions)lines.push('- '+esc(s.device_name)+' / '+s.kind+' / '+esc(s.transport?.model)+' / '+esc(s.transport?.android)+' / '+esc(s.transport?.abi)+' · session `'+s.id+'` · generation '+s.runtime_generation+' · '+s.state+(s.last_error?' · '+esc(s.last_error):''));
  lines.push('','## 覆盖计划','| 意图/项目 | 状态 | 说明 | 操作证据 |','|---|---|---|---|');
  for(const i of items)lines.push('| '+i.intent_id+'/'+esc(i.title)+(i.required?'（必需）':'')+' | '+i.status+' | '+esc(i.detail)+' | '+esc(i.evidence_refs?.length?JSON.stringify(i.evidence_refs):i.evidence)+' |');
  lines.push('','## 真实操作');for(const o of operations)lines.push('- `'+o.id+'` '+o.kind+' · '+o.state+(o.error_code?' · '+esc(o.error_code):''));
  lines.push('','## 证据');for(const a of artifacts.filter(a=>a.kind!=='apk'))lines.push('- ['+esc(a.kind)+' '+a.id+'](/api/android/artifacts/'+a.id+') · SHA-256 `'+a.sha256+'`');
  lines.push('','## 已登记发现');for(const f of findings)lines.push('- #'+f.id+' '+esc(f.title)+' · '+esc(f.severity)+' · '+esc(f.status));
  lines.push('','## 说明','未检测能力、未解密流量、未完成登录或未覆盖路径不能当作通过；执行明细与产物记录是本报告的证据来源。');
  const artifact=await this.artifacts.put({taskId,intentId,kind:'report',mime:'text/markdown; charset=utf-8',metadata:{complete:!incomplete,cleanup_complete:!cleaning}},Buffer.from(lines.join('\n')));
  return{ok:true,report:artifact,complete:!incomplete,cleanup_complete:!cleaning,items:items.length,operations:operations.length};
 }
}
