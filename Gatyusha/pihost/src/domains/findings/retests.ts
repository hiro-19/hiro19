import type {Pool} from 'pg';
import {readTaskPolicy} from '../tasks/freescope.ts';
import type {PihostConfig} from '../../config.ts';
import type {AgentsService} from '../agents/service.ts';
import type {ConversationsService} from '../conversations/service.ts';
import {getPiRuntime} from '../../pi/session-host.ts';
import {registerTool} from '../tools/gate.ts';
import {setFindingStatus} from './status.ts';
import {RETESTER_PROMPT} from './retester-prompt.ts';
import {goLocalTime} from './reads.ts';
const ended='本次复测已结束或尚未开始，请从漏洞详情发起新的复测';
const timeSQL=(key:string)=>`to_char(${key} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${key}`;
const cols=`id,finding_id,conversation_id,status,verdict,notes,summary,evidence,error,${['created_at','started_at','finished_at'].map(timeSQL).join(',')}`;
const dto=(r:any)=>({id:Number(r.id),finding_id:Number(r.finding_id),conversation_id:r.conversation_id==null?null:Number(r.conversation_id),status:r.status,verdict:r.verdict,notes:r.notes,summary:r.summary,evidence:r.evidence,error:r.error,...Object.fromEntries(['created_at','started_at','finished_at'].map(k=>[k,r[k]?goLocalTime(String(r[k])):null])),...(r.snapshot!==undefined?{snapshot:r.snapshot}:{})});
export type RetestResult={ok:false;status:number;error:string}|{ok:true;status:200|202;body:{retest:Record<string,unknown>;created:boolean}};
export class FindingRetests {
 private closing=false;
 constructor(private pool:Pool,private config:PihostConfig,private agents:AgentsService,private conversations:ConversationsService){this.register();}
 private schemas(){return [
  {key:'get_finding_retest_context',description:'读取当前复测会话关联的漏洞证据快照、复测状态、补充说明与当前任务约束。无参数，只能读取本会话。',schema:{type:'object',properties:{}}},
  {key:'record_finding_retest_result',description:'为当前复测会话保存唯一结论；原漏洞证据与报告保持不变。会话成功结束且结论为 fixed 时，系统自动将漏洞状态改为已修复；其他结论保留原状态。必须提供本次实际检查的证据，无法确认时写明阻塞原因。',schema:{type:'object',properties:{verdict:{type:'string',enum:['reproduced','fixed','inconclusive']},summary:{type:'string',description:'本次复测结论摘要'},evidence:{type:'string',description:'Markdown：本次实际步骤、观察、对照、结论依据；无法确认则列出已检查内容和阻塞原因'}},required:['verdict','summary','evidence']}},
 ];}
 private register(){for(const tool of this.schemas())registerTool({...tool,params:{},required:[],execute:async(p,ctx)=>{
  const conversationId=ctx.conversationId??0;
  if(tool.key==='get_finding_retest_context')return this.context(conversationId);
  await this.record(conversationId,String(p.verdict??''),String(p.summary??''),String(p.evidence??''));return {saved:true,verdict:p.verdict};
 }});}
 async seed():Promise<void>{
  const c=await this.pool.connect();try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(7337741010)');
   for(const t of this.schemas())await c.query("INSERT INTO tools(key,system,description,schema,agents,kind) VALUES($1,TRUE,$2,$3::jsonb,'[\"retester\"]','builtin') ON CONFLICT(key) DO NOTHING",[t.key,t.description,JSON.stringify(t.schema)]);
   const flag=(await c.query("SELECT value FROM app_settings WHERE key='finding_retester_seed_v1'")).rows[0];
   if(flag?.value!=='true'){
    const inserted=await c.query("INSERT INTO agents(key,name,description,role,builtin,enabled,run_seconds) VALUES('retester','漏洞复核员','从漏洞详情手动启动，读取原证据并保存独立复测结论。','assistant',FALSE,TRUE,1200) ON CONFLICT(key) DO NOTHING RETURNING id");
    // Repair only the unchanged empty placeholder created by old migration 0006.
    const placeholder=(await c.query("SELECT 1 FROM agents WHERE key='retester' AND builtin=TRUE AND description='' AND name IN ('漏洞复测','漏洞复核员') AND NOT EXISTS(SELECT 1 FROM agent_prompts WHERE agent_key='retester')")).rowCount;
    if(inserted.rowCount||placeholder){await c.query("UPDATE agents SET builtin=FALSE,description='从漏洞详情手动启动，读取原证据并保存独立复测结论。' WHERE key='retester'");await c.query("INSERT INTO agent_prompts(agent_key,version,prompt) VALUES('retester',1,$1) ON CONFLICT DO NOTHING",[RETESTER_PROMPT]);}
    await c.query("INSERT INTO app_settings(key,value) VALUES('finding_retester_seed_v1','true') ON CONFLICT(key) DO UPDATE SET value='true'");
   }
   await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }
 async recover():Promise<void>{await this.pool.query("UPDATE finding_retests SET status='stopped',error='服务重启，复测已中断，请重新发起',finished_at=now() WHERE status IN('pending','running')");}
 async shutdown():Promise<void>{this.closing=true;}
 async history(id:number):Promise<Record<string,unknown>[]>{return (await this.pool.query(`SELECT ${cols} FROM finding_retests WHERE finding_id=$1 ORDER BY id DESC`,[id])).rows.map(dto);}
 async active():Promise<Record<string,unknown>[]>{return (await this.pool.query("SELECT id,finding_id,conversation_id,status FROM finding_retests WHERE status IN('pending','running') AND conversation_id IS NOT NULL ORDER BY id")).rows.map(r=>({id:Number(r.id),finding_id:String(r.finding_id),conversation_id:Number(r.conversation_id),status:r.status}));}
 async start(id:number,notes:string):Promise<RetestResult>{
  notes=notes.trim();if([...notes].length>4000)return {ok:false,status:400,error:'复测补充说明最多 4000 个字符'};
  if(!(await this.pool.query('SELECT 1 FROM findings WHERE id=$1',[id])).rowCount)return {ok:false,status:404,error:'finding not found'};
  const agent=await this.agents.get('retester');if(!agent?.enabled)return {ok:false,status:409,error:'漏洞复测 Agent 不存在或未启用，请在 Agent 管理中配置 retester'};
  for(const tool of this.schemas()){const row=(await this.pool.query('SELECT enabled,agents FROM tools WHERE key=$1',[tool.key])).rows[0];if(!row?.enabled||!row.agents.includes('retester'))return {ok:false,status:409,error:'请为复测 Agent 启用并绑定工具：'+tool.key};}
  const spec=await this.agents.resolveSessionSpec('retester');if(!(await getPiRuntime(this.config)).getModel(spec.provider??this.config.pi.provider,spec.modelId??this.config.pi.modelId))return {ok:false,status:503,error:'当前没有可运行的 LLM 配置'};
  if(this.closing)return {ok:false,status:503,error:'服务正在停止'};
  const c=await this.pool.connect();let row:any,created=false,conversationId:number|undefined,workspaceTaskIds:number[]=[];
  try{await c.query('BEGIN');
   const source=(await c.query(`SELECT COALESCE(NULLIF(f.name,''),NULLIF(f.vulnclass,''),'未分类') title,
    jsonb_build_object('finding',to_jsonb(f)-'detail'-'updated_at',
     'assets',COALESCE((SELECT jsonb_agg(to_jsonb(a)) FROM assets a WHERE f.asset_ids @> to_jsonb(ARRAY[a.id])),'[]'::jsonb),
     'constraints',COALESCE((SELECT jsonb_agg(to_jsonb(tc)) FROM task_constraints tc JOIN tasks t ON t.exploration_id=tc.exploration_id WHERE t.id=f.task_id),'[]'::jsonb)) snapshot
    FROM findings f WHERE f.id=$1 FOR UPDATE OF f`,[id])).rows[0];
   if(!source){await c.query('ROLLBACK');return {ok:false,status:404,error:'finding not found'};}
   const workspaceTaskId=Number(source.snapshot?.finding?.task_id);
   if(Number.isSafeInteger(workspaceTaskId)&&workspaceTaskId>0)workspaceTaskIds=[workspaceTaskId];
   row=(await c.query(`SELECT ${cols} FROM finding_retests WHERE finding_id=$1 AND status IN('pending','running')`,[id])).rows[0];
   if(!row){created=true;conversationId=Number((await c.query("INSERT INTO conversations(agent_key,title) VALUES('retester',$1) RETURNING id",[`复测 #${id} · ${[...source.title].slice(0,100).join('')}`])).rows[0].id);
    row=(await c.query(`INSERT INTO finding_retests(finding_id,conversation_id,notes,snapshot) VALUES($1,$2,$3,$4::jsonb) RETURNING ${cols}`,[id,conversationId,notes,JSON.stringify(source.snapshot)])).rows[0];
    await c.query("INSERT INTO conversation_activities(conversation_id,seq,worker,kind,summary,detail) VALUES($1,1,'retester','user',$2,$3)",[conversationId,`请复测漏洞 #${id}`,this.initial(id,notes)]);
   }await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  if(created){const retestId=Number(row.id);try{const r=await this.conversations.send(conversationId!,this.initial(id,notes),[],{
     policyTaskId:workspaceTaskIds[0],workspaceTaskIds,userRecorded:true,timeoutMs:Number(agent.run_seconds)>0?Number(agent.run_seconds)*1000:undefined,
     start:async()=>!!(await this.pool.query("UPDATE finding_retests SET status='running',started_at=now() WHERE id=$1 AND status='pending' RETURNING id",[retestId])).rowCount,
     finish:(status,reason)=>this.finish(retestId,status,reason),
    });if(r.status!==202)await this.finish(retestId,'failed',r.error??'复测会话未启动');}
   catch(e){await this.finish(retestId,'failed',(e as Error).message);throw e;}}
  return {ok:true,status:created?202:200,body:{retest:dto(row),created}};
 }
 private initial(id:number,notes:string):string{return `请复测漏洞 #${id}。先调用 get_finding_retest_context 读取本会话关联的原始证据与约束，再执行针对性验证，最后调用 record_finding_retest_result 保存结论。`+(notes?'\n\n本次复测补充说明：\n'+notes:'');}
 async context(conversationId:number):Promise<Record<string,unknown>>{
  const row=(await this.pool.query(`SELECT ${cols},snapshot FROM finding_retests WHERE conversation_id=$1`,[conversationId])).rows[0];if(!row)throw new Error('当前会话未关联复测记录，请从漏洞详情发起复测');
  const constraints=(await this.pool.query(`SELECT tc.id,tc.kind,tc.text,tc.origin,${timeSQL('tc.created_at').replace('AS tc.created_at','AS created_at')} FROM task_constraints tc JOIN tasks t ON t.exploration_id=tc.exploration_id JOIN findings f ON f.task_id=t.id WHERE f.id=$1 AND t.deleted_at IS NULL ORDER BY (tc.kind='deny'),tc.id`,[row.finding_id])).rows;
  const sourceTaskId=Number(row.snapshot?.finding?.task_id);
  if((await readTaskPolicy(this.pool,sourceTaskId)).freescope)return {retest:dto({...row,snapshot:{...row.snapshot,constraints:[]}}),current_constraints:[],freescope:true};
  return {retest:dto(row),current_constraints:constraints.length?constraints.map(r=>({id:Number(r.id),kind:r.kind,text:r.text,...(r.origin?{origin:r.origin}:{}),created_at:goLocalTime(r.created_at)})):null};
 }
 async record(conversationId:number,verdict:string,summary:string,evidence:string):Promise<void>{
  if(!['reproduced','fixed','inconclusive'].includes(verdict))throw new Error('verdict 必须为 reproduced / fixed / inconclusive');summary=summary.trim();evidence=evidence.trim();
  if(!summary||!evidence)throw new Error('summary 与 evidence 不能为空；无法确认时说明实际检查及阻塞原因');
  if(Buffer.byteLength(summary)>16000||Buffer.byteLength(evidence)>128000)throw new Error('复测结论过长（summary ≤ 16KB，evidence ≤ 128KB）');
  if(!(await this.pool.query("UPDATE finding_retests SET verdict=$2,summary=$3,evidence=$4 WHERE conversation_id=$1 AND status='running' AND (verdict='' OR (verdict=$2 AND summary=$3 AND evidence=$4)) RETURNING id",[conversationId,verdict,summary,evidence])).rowCount)throw new Error(ended);
 }
 async finish(id:number,status:'completed'|'failed'|'stopped',reason:string):Promise<void>{
  const c=await this.pool.connect();try{await c.query('BEGIN');const f=(await c.query('SELECT f.id FROM findings f WHERE f.id=(SELECT finding_id FROM finding_retests WHERE id=$1) FOR UPDATE OF f',[id])).rows[0];if(!f){await c.query('ROLLBACK');return;}
   const r=(await c.query("UPDATE finding_retests SET status=CASE WHEN $2='completed' AND verdict='' THEN 'failed' ELSE $2 END,error=CASE WHEN $2='completed' AND verdict='' THEN 'Agent 未保存复测结论，请查看会话后重新复测' ELSE $3 END,finished_at=now() WHERE id=$1 AND status IN('pending','running') RETURNING status,verdict",[id,status,reason])).rows[0];
   if(r?.status==='completed'&&r.verdict==='fixed')await setFindingStatus(c,Number(f.id),'fixed');await c.query('COMMIT');
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }
}
