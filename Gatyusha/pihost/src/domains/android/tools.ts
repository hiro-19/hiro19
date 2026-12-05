import type {Pool} from 'pg';
import {randomUUID} from 'node:crypto';
import {taskActions} from '../tasks/action-pause.ts';
import path from 'node:path';
import {readdir,stat,mkdir,writeFile} from 'node:fs/promises';
import {registerTool,type ToolContext} from '../tools/gate.ts';
import {AndroidError} from './errors.ts';
import type {AndroidService} from './service.ts';
import {inspectApk} from './apk.ts';
import {workspaceFile} from './artifacts.ts';
import {parseUiXml,uiTarget,type UiSnapshot} from './ui.ts';
import {uuid} from './contracts.ts';
import {androidTaskContext} from './summary.ts';
const str={type:'string'},id={type:'string',pattern:'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'};
const object=(properties:Record<string,unknown>,required:string[]=[])=>({type:'object',properties,required,additionalProperties:false});
const inputFields={path:{type:'string',minLength:1,maxLength:500},upload:{type:'string',minLength:1,maxLength:260},latest:{const:true},artifact_id:id};
const inputChoice={oneOf:Object.keys(inputFields).map(k=>({required:[k],not:{anyOf:Object.keys(inputFields).filter(x=>x!==k).map(x=>({required:[x]}))}}))};
const evidenceKinds=['runtime_probe','apk_inspect','apk_install','apk_launch','ui_dump','screenshot','logcat','input_tap','input_text','input_key','input_swipe','runtime_intent','cdp_evaluate','cdp_list','capture_start','capture_read','capture_stop','session_stop','frida_probe','frida_load','frida_events','frida_unload'];
const defs=[
 {key:'android_capabilities',description:'只读查看设备管理指定的唯一安卓设备及实测能力，不选择或替换设备。',schema:object({})},
 {key:'android_session',description:'申请/查询/释放指定设备会话，或取消自己的排队。starting/queued时用status等待，release后等真实清理。',schema:object({action:{enum:['acquire','status','release','cancel_request']},session_id:id,request_id:id},['action'])},
 {key:'android_observe',description:'读取当前会话真实截图或UI树。截图直接返回图像及产物引用；UI返回绑定当前会话的snapshot_id和控件ref。',schema:object({kind:{enum:['ui','screenshot','foreground']}},['kind'])},
 {key:'android_action',description:'对当前设备执行一次动作；tap_ref使用最近一次UI观察的snapshot_id/ref，界面改变须重新观察。动作按宿主调用标识去重。',schema:{oneOf:[
  object({action:{const:'tap_ref'},snapshot_id:id,ref:{type:'string',pattern:'^n[0-9]+$'}},['action','snapshot_id','ref']),
  object({action:{const:'tap'},x:{type:'integer',minimum:0,maximum:8191},y:{type:'integer',minimum:0,maximum:8191},snapshot_id:id},['action','x','y','snapshot_id']),
  object({action:{const:'text'},text:{type:'string',minLength:1,maxLength:2000}},['action','text']),
  object({action:{const:'key'},keycode:{type:'integer',minimum:0,maximum:300}},['action','keycode']),
  object({action:{const:'swipe'},x1:{type:'integer',minimum:0,maximum:8191},y1:{type:'integer',minimum:0,maximum:8191},x2:{type:'integer',minimum:0,maximum:8191},y2:{type:'integer',minimum:0,maximum:8191},duration:{type:'integer',minimum:50,maximum:2000},snapshot_id:id},['action','x1','y1','x2','y2','snapshot_id'])]}},
 {key:'android_logcat',description:'读取当前应用进程的日志，不清除手机全局日志。返回有界内容及截断说明。',schema:object({lines:{type:'integer',minimum:1,maximum:500}})},
 {key:'android_apk',description:'检查、安装本任务上传APK或启动已安装的目标。inspect/install用path、upload、latest:true或artifact_id中的一种；launch只用package，或artifact_id解析启动Activity。签名预检未通过不能安装。',schema:{oneOf:[
  {...object({action:{enum:['inspect','install']},...inputFields},['action']),...inputChoice},
  object({action:{const:'launch'},package:{type:'string',pattern:'^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$'},activity:{type:'string',maxLength:300}},['action','package']),
  object({action:{const:'launch'},artifact_id:id},['action','artifact_id'])]}},
 {key:'android_frida',description:'对本会话安装启动的目标使用Frida。先probe验证确切设备连接，再load脚本、events获取真实消息、unload。设备需已配置兼容的Frida服务；不会操作其他设备或应用。',schema:{oneOf:[
  object({action:{const:'probe'}},['action']),
  object({action:{const:'load'},source:{type:'string',minLength:1,maxLength:65536}},['action','source']),
  object({action:{const:'unload'},script_id:id},['action','script_id']),
  object({action:{const:'events'},cursor:{type:'integer',minimum:0,maximum:2147483647}},['action'])]}},
 {key:'android_runtime',description:'受管设备探测和本会话APK组件/深链调用；不接受任意shell。组件必须来自签名APK。调用者UID会写入证据，shell不等同普通App。',schema:{oneOf:[object({action:{const:'probe'}},['action']),object({action:{const:'intent'},component:{type:'string',maxLength:300},target_type:{enum:['activity','service','receiver']},uri:{type:'string',maxLength:4000},intent_action:{type:'string',maxLength:200},extras:{type:'object',maxProperties:20,additionalProperties:{type:'string',maxLength:4000}}},['action','component'])]}},
 {key:'android_cdp',description:'仅枚举/调试当前会话目标包的WebView。先list取得page_id，再evaluate执行JS，结果自动保存。设备调试条件不能当作普通应用攻击者可达证据。',schema:{oneOf:[object({action:{const:'list'}},['action']),object({action:{const:'evaluate'},page_id:{type:'string',maxLength:200},source:{type:'string',minLength:1,maxLength:65536}},['action','page_id','source'])]}},
 {key:'android_capture',description:'受管HTTPS抓包：start安装会话专属系统CA并设置临时代理、重启本会话目标以应用配置（保留数据，Frida需重新加载），只捕获任务范围内hosts；read读取真实流量证据；stop/release恢复原代理、删除CA与转发。需要root和OpenSSL/Python。',schema:{oneOf:[object({action:{const:'start'},hosts:{type:'array',minItems:1,maxItems:20,items:{type:'string',pattern:'^[a-z0-9][a-z0-9.-]*$'}}},['action','hosts']),object({action:{enum:['read','stop']}},['action'])]}},
 {key:'android_operation',description:'查询本任务动作结果。pending/unknown_outcome时查询原operation_id，不盲目重试点击或安装。',schema:object({operation_id:id},['operation_id'])},
 {key:'android_events',description:'按游标读取本任务安卓执行事件和证据引用。',schema:object({cursor:{type:'string',pattern:'^[0-9]+$'},limit:{type:'integer',minimum:1,maximum:200}})},
 {key:'android_plan',description:'维护本测试意图的覆盖项。executed只表示已执行，设备动作需真实operation_id；本地APK解析可用已验证的artifact_id。未执行/阻塞不能记通过。',schema:{oneOf:[
  object({action:{const:'list'}},['action']),
  object({action:{const:'set'},items:{type:'array',minItems:1,maxItems:100,items:object({key:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'},title:{type:'string',minLength:1,maxLength:200},required:{type:'boolean'},evidence_kinds:{type:'array',minItems:1,maxItems:10,items:{enum:evidenceKinds}}},['key','title','evidence_kinds'])}},['action','items']),
  object({action:{const:'update'},key:{type:'string',maxLength:64},status:{enum:['executed','failed','skipped','blocked']},detail:{type:'string',maxLength:2000},operation_id:id,artifact_id:id,operation_ids:{type:'array',minItems:1,maxItems:10,items:id}},['action','key','status','detail'])]}},
 {key:'android_report',description:'生成本任务APK覆盖、执行结果、截图/日志证据及清理状态报告。必需项未完成不能标整体通过。',schema:object({title:{type:'string',maxLength:200}})}
];
// Native provider adapters inspect top-level object properties. Keep the full
// discriminated union for execution validation, and expose its field envelope.
for(const def of defs){
 const schema=def.schema as Record<string,any>;
 if(!schema.oneOf)continue;
 const properties:Record<string,any>={};
 for(const branch of schema.oneOf)for(const [key,value] of Object.entries(branch.properties??{})){
  if(key==='action')continue;properties[key]=value;
 }
 const actions=[...new Set(schema.oneOf.flatMap((branch:Record<string,any>)=>branch.properties?.action?.enum??[branch.properties?.action?.const]).filter(Boolean))];
 Object.assign(schema,{type:'object',properties:{action:{type:'string',enum:actions},...properties},required:['action'],additionalProperties:false});
}
export const ANDROID_TOOLS=defs.map(d=>d.key);
export const ANDROID_PLANNER_GUIDANCE='\n安卓规划：android_capabilities可只读查询设备与任务样本、覆盖、会话。APK任务开局明确动态安装/启动/观察是否适用，不能把静态结论当动态实证。动态前先完成静态准备，单设备串行；每个新会话install/launch后才可Frida。必须使用android_runtime/android_cdp/android_capture等受管工具，不得要求Bash/MCP绕过。登录态缺失应记录blocked。最后目标达成前核对必需项和在途动态工作，不能用其他发现代替缺失验证。\n';
export const ANDROID_GUIDANCE='\n安卓APK测试：先用android_capabilities检查设备和task.apks；优先复用artifact_id，或latest:true查当前任务uploads/downloads。android_apk inspect后建立android_plan，每项evidence_kinds必须精确声明所需动作类型；调用与结果核验分开立项。能力/签名/网络前提不满足要记录blocked。需要运行时用android_session acquire并等running，再install/launch、observe、action、验证结果。每次界面变化重新observe，不重复发送结果未知的动作，改用android_operation。报告必须区分静态代码证据、实际运行期触发和影响推断，纯静态日志风险不得声称已经采集到真实凭据；报告保留未覆盖原因，需要Frida时先probe，不把unknown能力记为支持。网络流量尚未采集时不能声称已抓包或已完成TLS检查。最后release并等清理。所有设备操作必须走受管安卓工具；禁止通过Bash/MCP直接运行ADB/Frida、改证书/代理、开CDP。新会话必须install/launch，即使设备已有同包；install -r保留既有数据，平台只清理本会话新装应用。不支持的动作记录blocked，不寻找旁路。\n';
export async function seedAndroidTools(pool:Pool):Promise<void>{for(const d of defs){await pool.query(`INSERT INTO tools(key,system,description,schema,agents,kind) VALUES($1,true,$2,$3::jsonb,$4::jsonb,'builtin') ON CONFLICT(key) DO UPDATE SET schema=EXCLUDED.schema,description=EXCLUDED.description`,[d.key,d.description,JSON.stringify(d.schema),JSON.stringify(d.key==='android_capabilities'?['worker','pentest','planner','goals']:['worker','pentest'])]);await pool.query(`INSERT INTO tool_defaults(key,description,schema,agents) VALUES($1,$2,$3::jsonb,$4::jsonb) ON CONFLICT(key) DO UPDATE SET description=EXCLUDED.description,schema=EXCLUDED.schema`,[d.key,d.description,JSON.stringify(d.schema),JSON.stringify(d.key==='android_capabilities'?['worker','pentest','planner','goals']:['worker','pentest'])]);}}
export function registerAndroidTools(android:AndroidService):void{
 const {pool,broker,selection,artifacts}=android;
 const actor=(c:ToolContext)=>'worker:'+(c.workerName??'worker')+':'+c.taskId+':'+c.intentId;
 const context=(c:ToolContext)=>{if(!c.taskId||!c.intentId)throw new AndroidError('INVALID_ARGUMENT','缺少任务/意图上下文',400);return{taskId:c.taskId,intentId:c.intentId};};
 const operationKey=(c:ToolContext)=>{if(!c.nativeToolCallId)throw new AndroidError('INVALID_ARGUMENT','缺少宿主工具调用标识',400);return c.nativeToolCallId;};
 const session=async(c:ToolContext)=>{const scope=context(c);await broker.resumeLoginSession({...scope,actorKey:actor(c),hostGeneration:c.deviceHostGeneration??c.runId});const s=(await pool.query("SELECT * FROM android_sessions WHERE task_id=$1 AND intent_id=$2 AND actor_key=$3 AND state NOT IN ('ended','failed') ORDER BY started_at DESC LIMIT 1",[scope.taskId,scope.intentId,actor(c)])).rows[0];if(!s)throw new AndroidError('SESSION_NOT_RUNNING','请先申请设备会话',409);return s;};
 const command=async(c:ToolContext,kind:string,payload:Record<string,unknown>,timeoutMs=30000)=>{const s=await session(c);return broker.command({sessionId:s.id,...context(c),actorKey:actor(c),idempotencyKey:operationKey(c),hostGeneration:c.deviceHostGeneration??c.runId,kind,payload,timeoutMs,signal:c.signal});};
 const snapshot=async(c:ToolContext,snapshotId:unknown)=>{
  if(!uuid(snapshotId))throw new AndroidError('STALE_SNAPSHOT','请重新观察UI',409);const s=await session(c);
  const row=(await pool.query('SELECT * FROM android_snapshots WHERE id=$1 AND task_id=$2 AND intent_id=$3 AND session_id=$4',[snapshotId,c.taskId,c.intentId,s.id])).rows[0];
  if(!row||row.runtime_generation!==s.runtime_generation)throw new AndroidError('STALE_SNAPSHOT','UI快照属于旧会话或旧控制权，请重新观察',409);
  if(String(row.control_revision)!==String(s.control_revision)){
   const manual=(await pool.query("SELECT 1 FROM android_login_assistance WHERE task_id=$1 AND session_id=$2 AND state IN('resumed','completed') AND confirmed_at IS NOT NULL",[c.taskId,s.id])).rowCount;
   if(manual||s.resume_operation_id&&(await pool.query("SELECT 1 FROM android_operations WHERE id=$1 AND kind='session_resume' AND state='succeeded'",[s.resume_operation_id])).rowCount)return {...row,manual_stale:true};
   throw new AndroidError('STALE_SNAPSHOT','UI快照属于旧控制权，请重新观察',409);
  }return row;
 };
 const validated=async(a:Record<string,any>,c:ToolContext)=>{if(a.metadata?.validation_state==='validated'&&a.metadata?.signature?.state==='verified')await pool.query('INSERT INTO android_apk_validations(task_id,intent_id,artifact_id,sha256) VALUES($1,$2,$3,$4) ON CONFLICT(task_id,intent_id,artifact_id) DO UPDATE SET sha256=EXCLUDED.sha256,verified_at=now()',[c.taskId,c.intentId,a.id,a.sha256]);return a;};
 const inputs=async(p:Record<string,any>,c:ToolContext):Promise<Record<string,any>>=>{
  context(c);
  if(p.artifact_id){const a=await artifacts.get(p.artifact_id,c.taskId);if(a.kind!=='apk')throw new AndroidError('APK_INVALID','产物不是APK',422);return validated(artifacts.dto(a),c);}
  const root=path.join(android.options.dataDir,'workspace','tasks',String(c.taskId));let relative=String(p.path??'');
  if(p.upload){if(path.basename(p.upload)!==p.upload)throw new AndroidError('INVALID_ARGUMENT','上传文件名无效',400);relative=path.join('uploads',p.upload);}
  if(p.latest){
   const prior=(await pool.query("SELECT * FROM android_artifacts WHERE task_id=$1 AND kind='apk' ORDER BY created_at DESC LIMIT 1",[c.taskId])).rows[0];if(prior)return validated(artifacts.dto(prior),c);
   const candidates: {n:string;time:number}[]=[];for(const sub of ['uploads','downloads'])for(const n of await readdir(path.join(root,sub)).catch(()=>[] as string[]))if(/[.]apk$/i.test(n))candidates.push({n:path.join(sub,n),time:(await stat(path.join(root,sub,n))).mtimeMs});
   candidates.sort((a,b)=>b.time-a.time||a.n.localeCompare(b.n));if(!candidates.length)throw new AndroidError('ARTIFACT_NOT_FOUND','当前任务没有APK；请提供交接包中的artifact_id或当前任务相对路径',404);relative=candidates[0]!.n;
  }
  let sourceRoot=root;
  if(path.isAbsolute(relative)){
   const absolute=path.resolve(relative);if(absolute.startsWith(root+path.sep))relative=path.relative(root,absolute);
   else {
    const declared=(await pool.query('SELECT goal FROM tasks WHERE id=$1',[c.taskId])).rows[0]?.goal??'';
    const all=path.join(android.options.dataDir,'workspace','tasks');const rel=path.relative(all,absolute);
    if(!declared.includes(absolute)||!/^\d+\//.test(rel)||!/[.]apk$/i.test(absolute)||rel.startsWith('..'))throw new AndroidError('INVALID_ARGUMENT','仅接受当前任务路径，或任务目标明确指定的既有任务APK',400);
    sourceRoot=path.join(all,rel.split(path.sep)[0]!);relative=path.relative(sourceRoot,absolute);
   }
  }
  const file=await workspaceFile(sourceRoot,relative);const a=await artifacts.put({...context(c),kind:'apk',mime:'application/vnd.android.package-archive',metadata:{name:path.basename(relative)}},file.bytes);
  const inspection=await inspectApk(artifacts.root,a.id);
  const name=path.basename(relative),saved=path.join('downloads',String(a.sha256).slice(0,16)+'-'+name);await mkdir(path.join(root,'downloads'),{recursive:true,mode:0o700});await writeFile(path.join(root,saved),file.bytes,{mode:0o600,flag:'wx'}).catch(e=>{if(e.code!=='EEXIST')throw e;});inspection.workspace_path=saved;await pool.query('UPDATE android_artifacts SET metadata=$2::jsonb WHERE id=$1',[a.id,JSON.stringify({...inspection,name:path.basename(relative)})]);return validated({...a,metadata:inspection},c);
 };
 const reobserveAfterManual=async(c:ToolContext)=>{
    const observation=await handlers.android_observe!({kind:'ui'},{...c,nativeToolCallId:operationKey(c)+':after-manual-observe'});
    if(!observation.ok)return observation;
    return{ok:true,state:'observation_required',executed:false,requires_replan:true,reason:'device_context_changed',observation,
     note:'设备恢复或人工操作后，旧动作尚未执行，已重新观察当前界面。请基于新snapshot_id重新选择动作，不要重放旧坐标、文字或按键；本回执不代表旧动作已执行。'};
   };
 const handlers:Record<string,(p:Record<string,any>,c:ToolContext)=>Promise<any>>={
  android_capabilities:async(_p,c)=>{const v=await selection.view();return{ok:true,...v,enabled:android.enabled,...(c.taskId?{task:await androidTaskContext(pool,c.taskId)}:{}),guidance:'先inspect任务APK，再acquire并等待running；每个新会话须install/launch建立归属，再probe Frida。unknown表示尚未实测。完成静态准备后才占用设备。'};},
  android_session:async(p,c)=>{
   context(c);
   if(p.action==='acquire')return{ok:true,...await broker.acquire({...context(c),actorKey:actor(c),idempotencyKey:operationKey(c),hostGeneration:c.deviceHostGeneration??c.runId,deadlineAt:new Date(Date.now()+android.options.queueWaitSeconds*1000).toISOString()})};
   if(p.action==='cancel_request'){if(!p.request_id)throw new AndroidError('INVALID_ARGUMENT','缺少request_id',400);return{ok:true,cancelled:await broker.cancelRequest(p.request_id,c.taskId!,c.intentId!,actor(c))};}
   if(p.action==='release'){const s=p.session_id?{id:p.session_id}:await session(c);return{ok:true,...await broker.release(s.id,c.taskId!,actor(c))};}
   const s=(await pool.query("SELECT id,state,control_owner,control_revision,device_id,last_error,cleanup_result FROM android_sessions WHERE task_id=$1 AND intent_id=$2 AND actor_key=$3 AND ($4::uuid IS NULL OR id=$4) ORDER BY started_at DESC LIMIT 1",[c.taskId,c.intentId,actor(c),p.session_id??null])).rows[0];
   const r=(await pool.query("SELECT id,state,device_id FROM android_device_requests WHERE task_id=$1 AND intent_id=$2 AND actor_key=$3 AND ($4::uuid IS NULL OR id=$4) ORDER BY queue_seq DESC LIMIT 1",[c.taskId,c.intentId,actor(c),p.request_id??null])).rows[0];return{ok:true,session:s??null,request:r??null};
  },
  android_observe:async(p,c)=>{
   const outcome=await command(c,p.kind==='ui'?'ui_dump':p.kind==='foreground'?'foreground':'screenshot',{});if(outcome.state!=='acked')return{ok:false,...outcome};
   if(p.kind==='foreground')return{ok:true,...outcome};
   const a=await artifacts.get(String(outcome.result?.artifact_id??''),c.taskId);
   if(p.kind==='screenshot'){const bytes=await artifacts.bytes(a.id,c.taskId);return{content:[{type:'image',data:bytes.toString('base64'),mimeType:'image/png'},{type:'text',text:JSON.stringify({operation_id:outcome.operation_id,artifact:artifacts.dto(a)})}],structuredContent:{ok:true,artifact:artifacts.dto(a),operation_id:outcome.operation_id}};}
   const parsed=parseUiXml((await artifacts.bytes(a.id,c.taskId)).toString('utf8'));const s=await session(c),sid=randomUUID();
   await pool.query(`INSERT INTO android_snapshots(id,artifact_id,task_id,intent_id,session_id,device_id,runtime_generation,control_revision,revision,snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,[sid,a.id,c.taskId,c.intentId,s.id,s.device_id,s.runtime_generation,s.control_revision,parsed.snapshot_revision,JSON.stringify(parsed)]);
   return{ok:true,operation_id:outcome.operation_id,snapshot_id:sid,...parsed,artifact:artifacts.dto(a)};
  },
  android_action:async(p,c)=>{
   if(taskActions(pool).staleAction(c.taskId!))return reobserveAfterManual(c);
   let payload:Record<string,unknown>={};let kind='input_'+p.action;
   if(['tap','tap_ref','swipe'].includes(p.action)){const row=await snapshot(c,p.snapshot_id);if(row.manual_stale)return reobserveAfterManual(c);const observed=row.snapshot as UiSnapshot;payload={ui_revision:row.revision,rotation:observed.rotation};if(p.action==='tap_ref'){kind='input_tap';Object.assign(payload,uiTarget(observed,p.ref));}else if(p.action==='tap')Object.assign(payload,{x:p.x,y:p.y});else Object.assign(payload,{x1:p.x1,y1:p.y1,x2:p.x2,y2:p.y2,duration:p.duration??300});}
   if(p.action==='text')payload={text:p.text};if(p.action==='key')payload={keycode:p.keycode};const result=await command(c,kind,payload);return{ok:result.state==='acked',...result};
  },
  android_logcat:async(p,c)=>{const r=await command(c,'logcat',{lines:p.lines??200});return{ok:r.state==='acked',...r};},
  android_apk:async(p,c)=>{
   if(p.action==='launch'&&taskActions(pool).staleAction(c.taskId!))return reobserveAfterManual(c);
   if(p.action==='launch'){let pkg=p.package,activity=p.activity;if(p.artifact_id){const a=await inputs(p,c);pkg=a.metadata.package;activity=a.metadata.launch_activity;}const r=await command(c,'apk_launch',{package:pkg,activity});return{ok:r.state==='acked',...r};}
   const a=await inputs(p,c);if(p.action==='inspect')return{ok:a.metadata.validation_state==='validated',signature:a.metadata.signature,package:a.metadata.package,min_sdk:a.metadata.min_sdk,target_sdk:a.metadata.target_sdk,abis:a.metadata.abis,launch_activity:a.metadata.launch_activity,artifact:a,inspection:a.metadata};
   if(a.metadata.validation_state!=='validated'||a.metadata.signature?.state!=='verified')throw new AndroidError('APK_TOOL_UNAVAILABLE','APK签名/元数据预检未通过，不能安装',422,{inspection:a.metadata});
   if(a.metadata.split)throw new AndroidError('APK_INCOMPATIBLE','需要完整split组，不能只安装单个split',422);
   const s=await session(c);const d=(await pool.query('SELECT * FROM android_devices WHERE id=$1',[s.device_id])).rows[0];const descriptor=d.transport??{};
   if(s.login_preserved){const prior=(await pool.query("SELECT id,result_ref FROM android_operations WHERE session_id=$1 AND kind='apk_install' AND state='succeeded' ORDER BY created_at DESC LIMIT 1",[s.id])).rows[0];
    if(prior?.result_ref?.sha256===a.sha256)return{ok:true,state:'acked',operation_id:prior.id,result:prior.result_ref,artifact:a,preserved_login:true,note:'沿用用户协助登录的现有安装，不重复安装或清空应用'};
    throw new AndroidError('SESSION_APK_CHANGED','当前会话保留用户登录数据，不能更换APK；请先结束任务',409);
   }
   if(!Number.isInteger(descriptor.sdk))throw new AndroidError('APK_INCOMPATIBLE','设备SDK尚未实测',422);
   if(a.metadata.min_sdk>descriptor.sdk||(a.metadata.abis?.length&&!a.metadata.abis.some((abi:string)=>(Array.isArray(descriptor.abis)&&descriptor.abis.length?descriptor.abis:[descriptor.abi]).includes(abi))))throw new AndroidError('APK_INCOMPATIBLE','APK与配置设备的API/ABI不兼容',422);
   await pool.query('UPDATE android_artifact_tokens SET revoked_at=now() WHERE session_id=$1 AND artifact_id=$2 AND expires_at<=now()',[s.id,a.id]);
   const token=randomUUID().replace(/-/g,'')+randomUUID().replace(/-/g,'');
   await pool.query(`INSERT INTO android_artifact_tokens(token,path,sha256,size,expires_at,task_id,session_id,node_id,artifact_id) VALUES($1,$2,$3,$4,now()+interval '15 minutes',$5,$6,$7,$8) ON CONFLICT DO NOTHING`,[token,path.join(artifacts.root,a.id),a.sha256,a.size,c.taskId,s.id,d.node_id,a.id]);
   const t=(await pool.query('SELECT token FROM android_artifact_tokens WHERE session_id=$1 AND artifact_id=$2 AND revoked_at IS NULL',[s.id,a.id])).rows[0];
   const r=await command(c,'apk_install',{artifact_token:t.token,artifact_id:a.id,sha256:a.sha256,size:a.size,package:a.metadata.package,version_code:a.metadata.version_code,certificates:a.metadata.signature.certificates,launch_activity:a.metadata.launch_activity,components:a.metadata.components,schemes:a.metadata.schemes},180000);return{ok:r.state==='acked',...r,artifact:a};
  },
  android_frida:async(p,c)=>{
   if(p.action==='probe'||p.action==='load'){const current=await session(c);const installed=(await pool.query("SELECT 1 FROM android_operations WHERE session_id=$1 AND kind='apk_install' AND state='succeeded'",[current.id])).rowCount;
    if(!installed){const a=(await pool.query("SELECT id FROM android_artifacts WHERE task_id=$1 AND kind='apk' ORDER BY created_at DESC LIMIT 1",[c.taskId])).rows[0];if(!a)throw new AndroidError('ARTIFACT_NOT_FOUND','请先inspect任务APK，Frida将使用该样本建立当前会话归属',400);const prepared=await handlers.android_apk!({action:'install',artifact_id:a.id},{...c,nativeToolCallId:operationKey(c)+':prepare-install'});if(!prepared.ok)return prepared;const launched=await handlers.android_apk!({action:'launch',artifact_id:a.id},{...c,nativeToolCallId:operationKey(c)+':prepare-launch'});if(!launched.ok)return launched;}
   }
   const payload={...p};delete payload.action;const r=await command(c,'frida_'+p.action,payload);return{ok:r.state==='acked',...r};},
  android_runtime:async(p,c)=>{const payload={...p};delete payload.action;const r=await command(c,'runtime_'+p.action,payload);return{ok:r.state==='acked',...r};},
  android_cdp:async(p,c)=>{const payload={...p};delete payload.action;const r=await command(c,'cdp_'+p.action,payload);return{ok:r.state==='acked',...r};},
  android_capture:async(p,c)=>{
   if(p.action==='start'){const scopes=(await pool.query('SELECT domain FROM task_scope WHERE task_id=$1 AND domain IS NOT NULL',[c.taskId])).rows.map(r=>String(r.domain).toLowerCase());if(p.hosts.some((h:string)=>!scopes.some(d=>h===d||h.endsWith('.'+d))))throw new AndroidError('INVALID_ARGUMENT','抓包主机必须来自本任务已登记的域名范围',400);}
   const payload={...p};delete payload.action;const r=await command(c,'capture_'+p.action,payload,60000);return{ok:r.state==='acked',...r};
  },
  android_operation:async(p,c)=>{context(c);const r=(await pool.query('SELECT o.* FROM android_operations o JOIN android_sessions s ON s.id=o.session_id WHERE o.id=$1 AND s.task_id=$2 AND s.intent_id=$3 AND s.actor_key=$4',[p.operation_id,c.taskId,c.intentId,actor(c)])).rows[0];if(!r)throw new AndroidError('DEVICE_NOT_FOUND','动作不存在或不属于当前意图',404);return{ok:true,operation_id:r.id,state:r.state,result:r.result_ref,error:r.error_code};},
  android_events:async(p,c)=>{context(c);const rows=(await pool.query('SELECT * FROM android_events WHERE task_id=$1 AND seq>$2 ORDER BY seq LIMIT $3',[c.taskId,p.cursor??'0',p.limit??50])).rows;return{ok:true,events:rows.map(r=>({...r,seq:String(r.seq)})),next_cursor:rows.length?String(rows.at(-1).seq):p.cursor??'0'};},
  android_plan:async(p,c)=>{
   context(c);if(p.action==='set'){for(const i of p.items){if(!Array.isArray(i.evidence_kinds)||!i.evidence_kinds.length)throw new AndroidError('INVALID_ARGUMENT','覆盖项必须声明evidence_kinds',400);await pool.query(`INSERT INTO android_test_items(task_id,intent_id,key,title,status,required,evidence_kinds) VALUES($1,$2,$3,$4,'pending',$5,$6::jsonb) ON CONFLICT(task_id,intent_id,key) DO UPDATE SET title=EXCLUDED.title,required=EXCLUDED.required,
    status=CASE WHEN android_test_items.evidence_kinds IS DISTINCT FROM EXCLUDED.evidence_kinds THEN 'pending' ELSE android_test_items.status END,
    detail=CASE WHEN android_test_items.evidence_kinds IS DISTINCT FROM EXCLUDED.evidence_kinds THEN '' ELSE android_test_items.detail END,
    evidence=CASE WHEN android_test_items.evidence_kinds IS DISTINCT FROM EXCLUDED.evidence_kinds THEN NULL ELSE android_test_items.evidence END,
    evidence_refs=CASE WHEN android_test_items.evidence_kinds IS DISTINCT FROM EXCLUDED.evidence_kinds THEN '[]'::jsonb ELSE android_test_items.evidence_refs END,
    evidence_kinds=EXCLUDED.evidence_kinds,updated_at=now()`,[c.taskId,c.intentId,i.key,i.title,i.required!==false,JSON.stringify(i.evidence_kinds)]);}}
   if(p.action==='update'){
    const item=(await pool.query('SELECT * FROM android_test_items WHERE task_id=$1 AND intent_id=$2 AND key=$3',[c.taskId,c.intentId,p.key])).rows[0];if(!item)throw new AndroidError('DEVICE_NOT_FOUND','测试项不存在',404);
    const refs:Record<string,string>[]=[];const operations=p.operation_ids??(p.operation_id?[p.operation_id]:[]);
    if((p.operation_id&&p.operation_ids)||(p.artifact_id&&operations.length))throw new AndroidError('INVALID_ARGUMENT','只接受一种证据列表',400);
    if(p.status==='executed'&&!operations.length&&!p.artifact_id)throw new AndroidError('INVALID_ARGUMENT','已执行项必须关联匹配类型的真实证据',400);
    if(p.artifact_id){const a=await artifacts.get(p.artifact_id,c.taskId);const validation=(await pool.query('SELECT 1 FROM android_apk_validations WHERE task_id=$1 AND intent_id=$2 AND artifact_id=$3 AND sha256=$4',[c.taskId,c.intentId,a.id,a.sha256])).rowCount;
     if(a.kind!=='apk'||a.metadata?.signature?.state!=='verified'||(!validation&&Number(a.intent_id)!==c.intentId))throw new AndroidError('INVALID_ARGUMENT','请先在当前意图inspect此APK建立验证记录',400);await artifacts.bytes(a.id,c.taskId);refs.push({kind:'apk_inspect',id:a.id});}
    for(const opid of operations){const op=(await pool.query("SELECT o.id,o.kind,o.state FROM android_operations o JOIN android_sessions s ON s.id=o.session_id WHERE o.id=$1 AND s.task_id=$2 AND s.intent_id=$3 AND (o.state='succeeded' OR ($4<>'executed' AND o.state='failed'))",[opid,c.taskId,c.intentId,p.status])).rows[0];if(!op)throw new AndroidError('INVALID_ARGUMENT','证据操作未完成或归属错误',400);refs.push({kind:op.kind,id:op.id});}
    const expected=item.evidence_kinds??[];if(p.status==='executed'&&(!expected.length||expected.some((k:string)=>!refs.some(r=>r.kind===k))))throw new AndroidError('INVALID_ARGUMENT','证据类型不匹配，必须提供：'+expected.join(', '),400);
    await pool.query('UPDATE android_test_items SET status=$4,detail=$5,evidence=$6,evidence_refs=$7::jsonb,updated_at=now() WHERE task_id=$1 AND intent_id=$2 AND key=$3',[c.taskId,c.intentId,p.key,p.status,p.detail,p.operation_id??(p.artifact_id?'artifact:'+p.artifact_id:null),JSON.stringify(refs)]);
   }return{ok:true,items:(await pool.query('SELECT * FROM android_test_items WHERE task_id=$1 AND intent_id=$2 ORDER BY key',[c.taskId,c.intentId])).rows};
  },
  android_report:async(p,c)=>{context(c);return android.report(c.taskId!,c.intentId!,String(p.title??'APK测试报告'));}
 };
 for(const d of defs)registerTool({key:d.key,description:d.description,schema:d.schema,params:{},required:[],execute:async(p,c)=>{
  try{if(!android.enabled)throw new AndroidError('ANDROID_DISABLED','安卓能力未启用',503);return await handlers[d.key]!(p,c);}catch(e){if(e instanceof AndroidError)return{ok:false,...e.toJSON()};throw e;}
 }});
}
