import type {IncomingMessage,ServerResponse} from 'node:http';
import {createReadStream} from 'node:fs';
import type {AppContext} from './server.ts';
import {AndroidError} from '../domains/android/errors.ts';
import {uuid,decimal} from '../domains/android/contracts.ts';
import {MAX_ANDROID_ARTIFACT} from '../domains/android/artifacts.ts';
import {digest,transaction} from '../domains/android/contracts.ts';
import {parseUiXml,uiTarget} from '../domains/android/ui.ts';
import {signatureAvailable} from '../domains/android/signature.ts';
import {loginAssistanceView} from '../domains/android/login-state.ts';
const token=(req:IncomingMessage)=>(req.headers.authorization??'').replace(/^Bearer\s+/i,'');
async function body(req:IncomingMessage,max=256*1024):Promise<Buffer>{const parts:Buffer[]=[];let size=0;for await(const b of req){size+=b.length;if(size>max)throw new AndroidError('INVALID_ARGUMENT','请求体过大',413);parts.push(Buffer.from(b));}return Buffer.concat(parts);}
async function jsonBody(req:IncomingMessage,allowed:string[],required:string[]=[]):Promise<Record<string,any>>{
 let v;try{v=JSON.parse((await body(req)).toString('utf8')||'{}');}catch(e){if(e instanceof AndroidError)throw e;throw new AndroidError('INVALID_ARGUMENT','JSON格式错误',400);}
 if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!allowed.includes(k))||required.some(k=>!(k in v)))throw new AndroidError('INVALID_ARGUMENT','字段缺失或包含不支持的字段',400);return v;
}
const identifier=(v:unknown)=>{if(!uuid(v))throw new AndroidError('INVALID_ARGUMENT','无效标识',400);return v;};
const taskNumber=(v:string)=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<1)throw new AndroidError('INVALID_ARGUMENT','任务ID无效',400);return n;};
function stream(res:ServerResponse,a:Record<string,any>){res.writeHead(200,{'content-type':a.mime??'application/vnd.android.package-archive','content-length':String(a.size),'cache-control':'private, no-store','x-content-type-options':'nosniff','x-artifact-sha256':a.sha256});const f=createReadStream(a.path);res.on('close',()=>f.destroy());f.on('error',e=>res.destroy(e));f.pipe(res);}
export function androidErrorPayload(e:AndroidError):Record<string,unknown>{return e.toJSON();}
export async function routeAndroid(req:IncomingMessage,res:ServerResponse,url:URL,ctx:AppContext,json:(res:ServerResponse,status:number,value:unknown)=>void):Promise<boolean>{
 const p=url.pathname,method=req.method??'GET';if(!(p==='/api/android'||p.startsWith('/api/android/')||/^\/api\/tasks\/[0-9]+\/android(?:\/(?:report|login-assistance))?$/.test(p)))return false;
 const a=ctx.android;if(!a){json(res,503,{error:'ANDROID_DISABLED'});return true;}
 try{
  if(p.startsWith('/api/android/node-channel/')){
   const credential=token(req);
   if(p==='/api/android/node-channel/profiles'&&method==='POST'){const b=await jsonBody(req,['profiles'],['profiles']);json(res,200,await a.virtual.profiles(credential,b.profiles));return true;}
   if(p==='/api/android/node-channel/device-jobs/pull'&&method==='POST'){const b=await jsonBody(req,['epoch'],['epoch']);json(res,200,{job:await a.virtual.pull(credential,decimal(b.epoch,true))});return true;}
   const lifecycle=/^\/api\/android\/node-channel\/device-jobs\/([^/]+)\/(authorize|ack)$/.exec(p);
   if(lifecycle&&method==='POST'){const id=identifier(lifecycle[1]);if(lifecycle[2]==='ack'){const b=await jsonBody(req,['result'],['result']);json(res,200,await a.virtual.ack(credential,id,b.result));}else{await jsonBody(req,[]);json(res,200,await a.virtual.authorize(credential,id));}return true;}
   if(p.endsWith('/connect')&&method==='POST'){json(res,200,await a.channel.connect(credential,await jsonBody(req,['instance_id','protocol_version'],['instance_id','protocol_version'])));return true;}
   if(p.endsWith('/heartbeat')&&method==='POST'){json(res,200,await a.channel.heartbeat(credential,await jsonBody(req,['epoch','protocol_version','version','capabilities','devices','discovery_ok','completed_sessions'],['epoch','protocol_version','devices'])));return true;}
   if(p.endsWith('/pull')&&method==='POST'){const b=await jsonBody(req,['epoch'],['epoch']);json(res,200,{command:await a.channel.pull(credential,decimal(b.epoch,true))});return true;}
   const command=/^\/api\/android\/node-channel\/commands\/([^/]+)\/(authorize|ack|artifacts)$/.exec(p);
   if(command&&method==='POST'){
    const id=identifier(command[1]);
    if(command[2]==='ack'){const b=await jsonBody(req,['state','result'],['state','result']);json(res,200,await a.channel.ack(credential,id,b.state,b.result));return true;}
    const grant=await a.channel.authorize(credential,id);
    if(!a.enabled&&grant.kind!=='session_stop')throw new AndroidError('ANDROID_DISABLED','能力已禁用，仅允许停止清理',503);
    if(command[2]==='authorize'){await body(req);json(res,200,grant);return true;}
    const map:Record<string,{kind:string;mime:string}>={frida_events:{kind:'frida',mime:'application/json'},screenshot:{kind:'screenshot',mime:'image/png'},ui_dump:{kind:'ui',mime:'application/xml'},logcat:{kind:'logcat',mime:'text/plain; charset=utf-8'}};
    for(const k of ['runtime_probe','runtime_intent','cdp_list','cdp_evaluate','capture_start','capture_read'])map[k]={kind:k.startsWith('runtime_')?'runtime':k.startsWith('cdp_')?'cdp':'capture',mime:'application/json'};
    const expected=map[grant.kind];if(!expected||String(req.headers['content-type'])!==expected.mime)throw new AndroidError('INVALID_ARGUMENT','该动作不支持此产物类型',400);
    const data=await body(req,MAX_ANDROID_ARTIFACT);const s=(await ctx.pool.query('SELECT * FROM android_sessions WHERE id=$1',[grant.payload.session_id])).rows[0];
    const artifact=await a.artifacts.put({taskId:Number(s.task_id),intentId:Number(s.intent_id),sessionId:s.id,deviceId:s.device_id,runtimeGeneration:s.runtime_generation,operationId:grant.operation_id,kind:expected.kind,mime:expected.mime},data);
    json(res,201,artifact);return true;
   }
   const download=/^\/api\/android\/node-channel\/artifacts\/([A-Za-z0-9_-]{16,100})$/.exec(p);
   if(download&&method==='GET'){
    const id=identifier(url.searchParams.get('command_id'));const grant=await a.channel.authorize(credential,id);const n=await a.channel.authenticate(credential);
    const r=(await ctx.pool.query('SELECT * FROM android_artifact_tokens WHERE token=$1 AND session_id=$2 AND node_id=$3 AND expires_at>now() AND revoked_at IS NULL',[download[1],grant.payload.session_id,n.id])).rows[0];
    if(!r||grant.kind!=='apk_install'||grant.payload.artifact_token!==download[1])throw new AndroidError('ARTIFACT_NOT_FOUND','APK下载授权已失效',404);stream(res,r);return true;
   }
   throw new AndroidError('INVALID_ARGUMENT','不支持的节点通道请求',400);
  }
  if(p==='/api/android/settings'&&method==='GET'){json(res,200,await a.settings());return true;}
  if(p==='/api/android/doctor'&&method==='GET'){
   const [selection,signature,nodes,profiles]=await Promise.all([a.selection.view(),signatureAvailable(),ctx.pool.query("SELECT kind,status,count(*)::int count FROM android_nodes GROUP BY kind,status"),ctx.pool.query("SELECT count(*)::int count FROM android_image_profiles WHERE enabled AND validation_state='validated'")]);
   json(res,200,{enabled:a.enabled,protocol_version:2,apk_signature_verifier:signature,selection,nodes:nodes.rows,validated_profiles:profiles.rows[0].count,media:'scrcpy_h264_with_screenshot_fallback',network_capture:'not_integrated',jump_network:'unsupported',unicode_input:'scrcpy_clipboard_paste',frida:'requires_node_python_and_matching_device_service'});return true;
  }
  if(p==='/api/android/settings'&&method==='PUT'){const b=await jsonBody(req,['expected_revision','settings'],['expected_revision','settings']);json(res,200,await a.setSettings(b.settings,decimal(b.expected_revision,true)));return true;}
  if(p==='/api/android/selection'&&method==='GET'){json(res,200,{...await a.selection.view(),enabled:a.enabled});return true;}
  const artifact=/^\/api\/android\/artifacts\/([^/]+)$/.exec(p);
  if(artifact&&method==='GET'){const r=await a.artifacts.get(identifier(artifact[1]));if(!(await ctx.pool.query('SELECT id FROM tasks WHERE id=$1 AND deleted_at IS NULL',[r.task_id])).rowCount)throw new AndroidError('ARTIFACT_NOT_FOUND','任务已移除',404);stream(res,r);return true;}
  const task=/^\/api\/tasks\/([0-9]+)\/android(\/report)?$/.exec(p);
  const login=/^\/api\/tasks\/([0-9]+)\/android\/login-assistance$/.exec(p);
  if(login&&method==='POST'){
   if(!a.enabled)throw new AndroidError('ANDROID_DISABLED','安卓能力未启用',503);
   const id=taskNumber(login[1]!);const b=await jsonBody(req,['action','session_id','idempotency_key','revision','reason'],['action']);
   if(b.action==='start')json(res,202,{login_assistance:await a.login.start(id,identifier(b.session_id),identifier(b.idempotency_key),b.reason??'login')});
   else if(b.action==='complete')json(res,202,{login_assistance:await a.login.finish(id,identifier(b.revision))});
   else if(b.action==='cancel')json(res,202,{login_assistance:await a.login.cancel(id,identifier(b.revision))});
   else throw new AndroidError('INVALID_ARGUMENT','不支持的协助登录动作',400);return true;
  }
  if(task&&method==='GET'){
   const id=taskNumber(task[1]!);if(!(await ctx.pool.query('SELECT id FROM tasks WHERE id=$1 AND deleted_at IS NULL',[id])).rowCount)throw new AndroidError('DEVICE_NOT_FOUND','任务不存在',404);
   if(task[2]){json(res,200,await a.report(id));return true;}
   const [selection,sessions,requests,operations,items,artifacts]=await Promise.all([a.selection.view(),ctx.pool.query('SELECT * FROM android_sessions WHERE task_id=$1 ORDER BY started_at DESC LIMIT 100',[id]),ctx.pool.query('SELECT * FROM android_device_requests WHERE task_id=$1 ORDER BY queue_seq DESC LIMIT 100',[id]),ctx.pool.query('SELECT o.id,o.session_id,o.kind,o.state,o.error_code,o.created_at FROM android_operations o JOIN android_sessions s ON s.id=o.session_id WHERE s.task_id=$1 ORDER BY o.created_at DESC LIMIT 100',[id]),ctx.pool.query('SELECT * FROM android_test_items WHERE task_id=$1 ORDER BY intent_id,key',[id]),ctx.pool.query('SELECT * FROM android_artifacts WHERE task_id=$1 ORDER BY created_at DESC LIMIT 100',[id])]);
   const t=(await ctx.pool.query('SELECT status,paused,queued FROM tasks WHERE id=$1',[id])).rows[0];
   json(res,200,{enabled:a.enabled,task:t,login_assistance:await loginAssistanceView(ctx.pool,id),selection,sessions:sessions.rows,requests:requests.rows,operations:operations.rows,items:items.rows,artifacts:artifacts.rows.map(r=>a.artifacts.dto(r))});return true;
  }
  const session=/^\/api\/android\/sessions\/([^/]+)\/(control|commands|release|cleanup)$/.exec(p);
  if(session&&method==='POST'){
   const sid=identifier(session[1]);const s=(await ctx.pool.query('SELECT * FROM android_sessions WHERE id=$1',[sid])).rows[0];if(!s)throw new AndroidError('DEVICE_NOT_FOUND','会话不存在',404);
   if(session[2]==='release'){await jsonBody(req,[]);json(res,202,await a.broker.release(sid,Number(s.task_id)));return true;}
   if(session[2]==='cleanup'){await jsonBody(req,[]);await a.broker.retryCleanup(sid);json(res,202,{ok:true,state:'cleaning'});return true;}
   if(!a.enabled)throw new AndroidError('ANDROID_DISABLED','能力已禁用',503);
   if(session[2]==='control'){
    if((await ctx.pool.query("SELECT 1 FROM android_login_assistance WHERE session_id=$1 AND state IN('pausing','active','resuming','resumed')",[sid])).rowCount)throw new AndroidError('LOGIN_ASSIST_ACTIVE','请使用“登录完成，继续任务”交还设备',409);
    const b=await jsonBody(req,['owner','expected_revision','idempotency_key'],['owner','expected_revision','idempotency_key']);
    if(b.owner==='human'){
     if(decimal(b.expected_revision,true)!==String(s.control_revision))throw new AndroidError('CONFIG_REVISION_CONFLICT','控制权状态已变化，请刷新',409);
     json(res,202,{login_assistance:await a.login.start(Number(s.task_id),sid,identifier(b.idempotency_key),'manual')});return true;
    }
    json(res,202,await a.broker.control(sid,b.owner,decimal(b.expected_revision,true),identifier(b.idempotency_key)));return true;}
   const b=await jsonBody(req,['kind','payload','idempotency_key','control_revision'],['kind','payload','idempotency_key','control_revision']);
   if(!['screenshot','ui_dump','foreground','logcat','input_tap','input_swipe','input_key','input_text'].includes(b.kind))throw new AndroidError('INVALID_ARGUMENT','不支持的人工动作',400);
   const result=await a.broker.command({sessionId:sid,taskId:Number(s.task_id),intentId:Number(s.intent_id),actorKey:s.actor_key,actorType:'human',observer:['screenshot','ui_dump','foreground','logcat'].includes(b.kind),controlRevision:decimal(b.control_revision,true),idempotencyKey:identifier(b.idempotency_key),kind:b.kind,payload:b.payload??{},timeoutMs:30000});
   if(b.kind==='ui_dump'&&result.state==='acked'&&result.result?.artifact_id){
    const artifact=await a.artifacts.get(result.result.artifact_id,Number(s.task_id));if(artifact.session_id!==sid||artifact.kind!=='ui')throw new AndroidError('DEVICE_UNAUTHORIZED','UI产物归属错误',403);
    const snapshot=parseUiXml((await a.artifacts.bytes(artifact.id,Number(s.task_id))).toString('utf8'));
    result.result={...result.result,snapshot:{revision:snapshot.snapshot_revision,rotation:snapshot.rotation,nodes:snapshot.nodes.flatMap(n=>{try{return[{text:n.text||n.content_desc||n.resource_id||'控件',...uiTarget(snapshot,n.ref)}];}catch{return[];}}).slice(0,60)}};
   }
   json(res,200,result);return true;
  }
  if(!a.enabled&&method!=='GET')throw new AndroidError('ANDROID_DISABLED','安卓动态测试尚未启用，请先在运行环境启用',503);
  if(p==='/api/android/apk-tasks'&&method==='POST'){
   const b=await jsonBody(req,['name','goal','timeout_seconds','idempotency_key','network_mode'],['goal','idempotency_key','network_mode']);identifier(b.idempotency_key);
   if(b.network_mode!=='standard')throw new AndroidError('NETWORK_BINDING_UNSUPPORTED','当前APK入口支持设备自身网络，尚未接入任务跳板网络',409);
   if(typeof b.goal!=='string'||!b.goal.trim()||b.goal.length>20000)throw new AndroidError('INVALID_ARGUMENT','请填写测试目标',400);
   const selection=await a.selection.view();if(!selection.configured)throw new AndroidError('ANDROID_NOT_CONFIGURED','请先在设备管理选择设备',409);
   const task=await transaction(ctx.pool,async c=>{
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[b.idempotency_key]);
    const hash=digest({name:b.name??'APK测试',goal:b.goal,timeout_seconds:b.timeout_seconds??0,network_mode:b.network_mode});
    const prior=(await c.query('SELECT * FROM android_apk_task_requests WHERE idempotency_key=$1',[b.idempotency_key])).rows[0];
    if(prior){if(prior.params_hash!==hash)throw new AndroidError('IDEMPOTENCY_CONFLICT','同一创建标识的任务参数已变化',409);return{id:prior.task_id};}
    const result=await ctx.tasks.create({name:b.name??'APK测试',goal:'对本任务uploads目录的APK开展安卓测试。先用android_apk inspect解析样本，建立android_plan，每项声明对应evidence_kinds；按设备管理唯一配置申请会话，验证安装/启动/UI/日志与指定业务目标，保存真实证据与报告，最后释放并等待清理。当前使用设备自身网络，按需查询和使用受管android_runtime/android_cdp/android_capture/android_frida；HTTPS抓包需要root及明确任务域名范围，跳板网络尚未接入。能力或环境不足要明确blocked，不能将未测记为通过；不得通过Bash/MCP绕过受管设备工具。用户测试目标：'+b.goal,description:b.goal,network_mode:'standard',queued:true,seed_first_intent:true,timeout_seconds:b.timeout_seconds??0},c);
    if(!result.ok)throw new AndroidError('INVALID_ARGUMENT',result.error,400);
    await c.query('UPDATE tasks SET paused=true,queued=false,queued_at=NULL WHERE id=$1',[result.task.id]);
    await c.query('INSERT INTO android_apk_task_requests(idempotency_key,params_hash,task_id) VALUES($1,$2,$3)',[b.idempotency_key,hash,result.task.id]);return result.task;
   });json(res,201,{id:String(task.id),paused:true});return true;
  }
  if(p==='/api/android/selection'&&method==='PUT'){const b=await jsonBody(req,['device_id','expected_revision'],['device_id','expected_revision']);if(b.device_id!==null)identifier(b.device_id);json(res,200,await a.selection.set({device_id:b.device_id,expected_revision:decimal(b.expected_revision,true)}));return true;}
  if(p==='/api/android/devices'&&method==='GET'){const limit=Number(url.searchParams.get('limit')??50);if(!Number.isInteger(limit)||limit<1||limit>200)throw new AndroidError('INVALID_ARGUMENT','分页大小须为1到200的整数',400);json(res,200,{...await a.devices.list({limit,cursor:url.searchParams.get('cursor')??undefined,search:url.searchParams.get('search')??undefined,kind:url.searchParams.get('kind')??undefined,state:url.searchParams.get('state')??undefined}),selection:await a.selection.view()});return true;}
  if(p==='/api/android/devices/virtual'&&method==='POST'){const b=await jsonBody(req,['name','profile_id','idempotency_key'],['name','profile_id','idempotency_key']);json(res,202,{device:await a.devices.createVirtual(b)});return true;}
  const device=/^\/api\/android\/devices\/([^/]+)$/.exec(p);
  if(device){const id=identifier(device[1]);if(method==='GET')json(res,200,{device:await a.devices.get(id)});else if(method==='PATCH'){const b=await jsonBody(req,['name','expected_revision'],['name','expected_revision']);json(res,200,{device:await a.devices.rename(id,b.name,decimal(b.expected_revision,true))});}else if(method==='DELETE'){const b=await jsonBody(req,['expected_revision'],['expected_revision']);json(res,200,{device:await a.devices.softDelete(id,decimal(b.expected_revision,true))});}else return false;return true;}
  if(p==='/api/android/connector-enrollments'&&method==='POST'){const b=await jsonBody(req,['kind']);json(res,201,await a.connector.issue(undefined,b.kind??'connector'));return true;}
  const enrollment=/^\/api\/android\/connector-enrollments\/([^/]+)$/.exec(p);if(enrollment&&method==='GET'){json(res,200,await a.connector.status(identifier(enrollment[1])));return true;}
  if(p==='/api/android/connectors/claim'&&method==='POST'){const b=await jsonBody(req,['code'],['code']);json(res,200,await a.connector.claim(b.code));return true;}
  if(p==='/api/android/nodes'&&method==='GET'){json(res,200,{nodes:(await ctx.pool.query('SELECT id,kind,protocol_version,status,last_seen_at,version,platform,arch FROM android_nodes ORDER BY created_at')).rows});return true;}
  const discoveries=/^\/api\/android\/nodes\/([^/]+)\/discoveries$/.exec(p);if(discoveries&&method==='GET'){json(res,200,{devices:(await ctx.pool.query("SELECT serial,identity,descriptor,last_seen_at FROM android_node_discoveries WHERE node_id=$1 AND last_seen_at>now()-interval '30 seconds'",[identifier(discoveries[1])])).rows});return true;}
  const connector=/^\/api\/android\/connectors\/([^/]+)\/(revoke|device-imports)$/.exec(p);
  if(connector&&method==='POST'){const id=identifier(connector[1]);if(connector[2]==='revoke'){await jsonBody(req,[]);json(res,200,await a.connector.revoke(id));}else{const b=await jsonBody(req,['serial','name'],['serial']);json(res,201,await a.connector.importDevice(id,b));}return true;}
  if(p==='/api/android/image-profiles'&&method==='GET'){json(res,200,{profiles:(await ctx.pool.query('SELECT * FROM android_image_profiles ORDER BY name')).rows});return true;}
  if(p==='/api/android/debug-context'&&method==='GET'){const v=await a.selection.view();const s=v.selected_device_id?(await ctx.pool.query("SELECT * FROM android_sessions WHERE device_id=$1 AND state NOT IN ('ended','failed') ORDER BY started_at DESC LIMIT 1",[v.selected_device_id])).rows[0]:null;json(res,200,{selection:v,device:v.device,session:s??null});return true;}
  if(p==='/api/android/connector-bundle'&&method==='GET'){
   const {readdir,readFile}=await import('node:fs/promises');const {default:path}=await import('node:path');const {zipSync}=await import('fflate');const dir=path.resolve(import.meta.dirname,'../../../android-runtime/connector');const files:Record<string,Uint8Array>={};
   for(const name of await readdir(dir))if(/^[a-z0-9_-]+[.](mjs|py|md)$/i.test(name))files[name]=await readFile(path.join(dir,name));
   for(const name of ['scrcpy-server-v3.3.3','LICENSE.scrcpy'])files['vendor/'+name]=await readFile(path.join(dir,'vendor',name));
   for(const name of ['scrcpy-server-v3.3.3','LICENSE.scrcpy','README.md'])files['vendor/'+name]=await readFile(path.join(dir,'vendor',name));
   const data=Buffer.from(zipSync(files));res.writeHead(200,{'content-type':'application/zip','content-length':String(data.length),'content-disposition':'attachment; filename="gatyusha-android-connector.zip"','cache-control':'no-store'});res.end(data);return true;
  }
  return false;
 }catch(e){if(e instanceof AndroidError){json(res,e.status,e.toJSON());return true;}throw e;}
}
