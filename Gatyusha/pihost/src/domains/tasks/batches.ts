import {parseFreescopeInput} from './freescope.ts';
import {networkBinding} from '../network/binding.ts';
import {createHash} from 'node:crypto';
import {isIP} from 'node:net';
import {domainToASCII} from 'node:url';
import type {Pool} from 'pg';
import {TaskService} from './service.ts';
import {readEfficiencyOptions} from './efficiency-settings.ts';
import {SettingsService} from '../settings/service.ts';

export interface BatchTarget {line:number;input:string;target:string;host:string;kind:'domain'|'ip'|'url'}
export function parseBatchTargets(text:unknown){
 if(typeof text!=='string'||Buffer.byteLength(text)>1024*1024)throw new Error('请填写目标，最多 1 MiB');
 const lines=text.split(/\r?\n/);if(lines.filter(s=>s.trim()).length>500)throw new Error('每批最多 500 个目标');
 const items:BatchTarget[]=[],errors:{line:number;input:string;error:string}[]=[],duplicates:{line:number;input:string}[]=[],seen=new Set<string>();
 for(const [i,raw] of lines.entries()){
  const input=raw.trim();if(!input)continue;
  try{
   if(input.length>2048||/\s|[\\\u0000-\u001f]/.test(input))throw new Error('地址不能含空白或反斜杠');
   let kind:BatchTarget['kind']='domain',target='',host='';
   if(/^https?:\/\//i.test(input)||(!isIP(input)&&/[:/]/.test(input))){
    const url=new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(input)?input:'http://'+input);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||!url.hostname)throw new Error('仅支持无内嵌凭据的 HTTP / HTTPS URL');
    url.hash='';host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();target=url.href;kind='url';
   }else if(isIP(input)){host=input.toLowerCase();target=isIP(input)===6?new URL('http://['+input+']/').hostname.slice(1,-1):input;host=target;kind='ip';}
   else{host=domainToASCII(input.replace(/\.$/,'')).toLowerCase();target=host;}
   if(/^\d+(?:\.\d+){3}$/.test(host)&&!isIP(host))throw new Error('无效 IP');
   if(!isIP(host)&&(!host||host.length>253||host.split('.').some(label=>!/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))))throw new Error('无效域名或 IP');
   const key=kind+':'+target;if(seen.has(key)){duplicates.push({line:i+1,input});continue;}seen.add(key);items.push({line:i+1,input,target,host,kind});
  }catch(e){errors.push({line:i+1,input,error:e instanceof Error?e.message:'无效地址'});}
 }
 return {items,errors,duplicates};
}
export const discoveryGoal=(t:BatchTarget,requirements:string,seconds:number)=>`测试目标：${t.target}\n执行时限：实际启动后 ${seconds} 秒，由宿主截止时间控制。\n\n在本任务授权范围与时限内持续发现、分析并验证安全问题，尽可能提高有效覆盖，发现更多有真实证据的独立漏洞。不设最低或最高漏洞数量，不因发现一个或几个漏洞而结束。某个方向完成后，继续推进尚未覆盖且有依据的方向。结合实际响应、指纹和 PoC 知识核对适用条件。每项发现保留复现证据、影响和发现路径；同根因合并受影响位置，不重复计数。区分未验证线索、条件不足和真实阴性。复用已有结果，没有新证据不重复已关闭方向。确无可执行新方向时，由规划者引用实际证据调用 finish_discovery 请求收敛；不得用 prove_goal 或 goal_met 提前终止整项持续挖掘任务。收到截止通知后停止新增测试，保存证据、未完成方向与阻塞情况并总结。\n仅处理本任务声明的目标，不自动扩展到同批次其他目标。\n\n${requirements?'补充要求：\n'+requirements:''}`;

type Snapshots=()=>Promise<{fingerprint?:string;poc?:string}>;
export class TaskBatches {
 constructor(private pool:Pool,private tasks:TaskService,private snapshots:Snapshots=async()=>({})){}
 async options(){const efficiency=await readEfficiencyOptions(this.pool);const row=(await this.pool.query("SELECT value FROM app_settings WHERE key='settings.batch_task_timeout_seconds'")).rows[0];return {timeout_seconds:Math.max(60,Math.min(86400,efficiency.maxActiveSeconds||Number(row?.value)||1800)),concurrency:3,workers:Number((await new SettingsService(this.pool,'').payload()).workers),max_targets:500};}
 async create(body:Record<string,unknown>){
  const policy=parseFreescopeInput(body);
  const parsed=parseBatchTargets(body.targets);if(parsed.errors.length||!parsed.items.length)throw new Error(parsed.errors.length?`第 ${parsed.errors[0]!.line} 行：${parsed.errors[0]!.error}`:'至少填写一个有效目标');
  const id=String(body.idempotency_key??'');if(!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id))throw new Error('缺少有效的提交编号');
  const seconds=Number(body.timeout_seconds);if(!Number.isSafeInteger(seconds)||seconds<60||seconds>86400)throw new Error('单任务超时需为 1–1440 分钟');
  const requirements=String(body.requirements??'').trim();if(requirements.length>8000)throw new Error('补充要求最多 8000 字');
  const profiles=body.llm_profile_ids??[];if(!Array.isArray(profiles)||profiles.some((v,i)=>!Number.isSafeInteger(v)||v<=0||profiles.indexOf(v)!==i))throw new Error('模型配置无效');
  const hash=createHash('sha256').update(JSON.stringify({targets:parsed.items.map(t=>t.target),requirements,seconds,profiles,...(policy.freescope!==undefined||policy.freescope_options!==undefined?{policy}:{}),network_mode:body.network_mode,network_channel_id:body.network_channel_id})).digest('hex');
  const snapshot=await this.snapshots(),c=await this.pool.connect();
  try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[id]);const prior=(await c.query('SELECT id,request_hash FROM task_batches WHERE id=$1',[id])).rows[0];
   if(prior){if(prior.request_hash!==hash)throw new Error('提交编号已用于其他内容');await c.query('COMMIT');return {id,duplicate:true,total:parsed.items.length};}
   const network=await networkBinding(c,body);
   await c.query('INSERT INTO task_batches(id,request_hash,name,total,timeout_seconds,fingerprint_snapshot,poc_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,hash,'批量任务 '+new Date().toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}),parsed.items.length,seconds,snapshot.fingerprint??null,snapshot.poc??null]);
   for(const [position,t] of parsed.items.entries()){
    const result=await this.tasks.create({...policy,name:t.target,goal:discoveryGoal(t,requirements,seconds),description:`批量目标 ${position+1}：${t.target}`,queued:true,network_mode:network.mode as 'standard'|'jump',network_channel_id:network.channelId,timeout_seconds:seconds,llm_profile_ids:profiles,plan_heartbeat_seconds:600},c);
    if(!result.ok)throw new Error(result.error);const task=Number(result.task.id),eid=result.task.exploration_id;
    await c.query("UPDATE tasks SET batch_id=$2,batch_position=$3,target_input=$4,execution_mode='continuous',worker_limit=NULL,queue_mode='bootstrap' WHERE id=$1",[task,id,position+1,t.target]);
     await c.query("INSERT INTO task_constraints(task_id,exploration_id,kind,text,origin,source_kind,source_reference,source_quote) VALUES($1,$2,'deny','禁止超出当前任务已声明的测试范围，不得对其他批量任务目标发起请求。','system','system','host_policy','禁止超出当前任务已声明的测试范围，不得对其他批量任务目标发起请求。')",[task,eid]);
    if(isIP(t.host))await c.query("INSERT INTO task_scope(task_id,kind,net,source,reason) VALUES($1,'ip',$2::inet::cidr,'manual','批量提交目标')",[task,t.host+'/'+(isIP(t.host)===4?32:128)]);
    else await c.query("INSERT INTO task_scope(task_id,kind,domain,source,reason) VALUES($1,'subdomain',$2,'manual','批量提交目标')",[task,t.host]);
    if(snapshot.fingerprint)await c.query('INSERT INTO task_fingerprint_state(task_id,snapshot_id) VALUES($1,$2)',[task,snapshot.fingerprint]);
    if(snapshot.poc)await c.query('INSERT INTO task_poc_state(task_id,snapshot_id) VALUES($1,$2)',[task,snapshot.poc]);
   }
   await c.query('COMMIT');return {id,duplicate:false,total:parsed.items.length};
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }
 async list(){return (await this.pool.query(`SELECT b.*,count(t.id) FILTER(WHERE t.queued AND NOT t.paused)::int waiting,count(t.id) FILTER(WHERE t.status='running' AND NOT t.queued AND NOT t.paused)::int running,count(t.id) FILTER(WHERE t.paused AND t.status NOT IN('done','failed','timeout'))::int paused_tasks,count(t.id) FILTER(WHERE t.status='done')::int done,count(t.id) FILTER(WHERE t.status IN('failed','timeout'))::int failed FROM task_batches b LEFT JOIN tasks t ON t.batch_id=b.id AND t.deleted_at IS NULL GROUP BY b.id ORDER BY b.created_at DESC LIMIT 50`)).rows;}
 async detail(id:string){const batch=(await this.pool.query('SELECT * FROM task_batches WHERE id=$1',[id])).rows[0];if(!batch)return null;const tasks=(await this.pool.query(`SELECT t.id,t.name,t.freescope,t.freescope_options,t.target_input,t.batch_position,t.status,t.paused,t.queued,t.first_run_at,t.deadline_at,t.stopped_reason,(SELECT count(*)::int FROM findings f WHERE f.task_id=t.id) findings FROM tasks t WHERE t.batch_id=$1 AND t.deleted_at IS NULL ORDER BY t.batch_position`,[id])).rows;return {batch,tasks};}
}
