import {extensionAvailable} from '../extensions/availability.ts';
import {parseFreescopeInput,type FreescopeInput} from '../tasks/freescope.ts';
import {readEfficiencyOptions} from '../tasks/efficiency-settings.ts';
import path from 'node:path';
import {workspaceGate} from '../workspace/maintenance.ts';
import {withTaskReport,saveTaskReport} from '../tasks/report.ts';
import {FINGERPRINT_GUIDANCE} from '../fingerprints/service.ts';
import {conversationWorkDir} from '../workspace/layout.ts';
import {composeAgentMessage,type ChatAttachment} from '../workspace/attachments.ts';
/**
 * F02 对话、消息与会话执行服务。
 * 发送链：agent 校验 → 同会话 busy 409 → 落用户 activity → 202 异步执行
 * （Pi chat 会话，事件进 business_events）→ 落 assistant/usage activity。
 */
import type { Pool } from "pg";
import {CHAT_MODELING_GUIDANCE} from '../modeling/tools.ts';
import type { PihostConfig } from "../../config.ts";
import { appendEvent } from "../../events/ledger.ts";
import { createHostedSession,getPiRuntime } from "../../pi/session-host.ts";
import {validProfile} from '../llm/profile-runtime.ts';
import type { AgentsService } from "../agents/service.ts";
import type { ToolContext } from "../tools/gate.ts";
import {activityDTO} from '../activity/service.ts';
import {firstLine} from '../activity/projector.ts';
import {EfficiencySupervisor,efficiencyDecision} from '../tasks/efficiency.ts';
import {observeStallReview} from '../tasks/stall-review.ts';

export function conversationDTO(c:Record<string,any>):Record<string,unknown>{
  return {id:Number(c.id),agent_key:c.agent_key,title:c.title,freescope:(c.effective_freescope??c.freescope)===true,freescope_options:c.effective_freescope_options??c.freescope_options??{},
    ...(c.task_id!=null?{task_id:Number(c.task_id)}:{}),
    ...(c.llm_profile_id!=null?{llm_profile_id:Number(c.llm_profile_id)}:{}),pinned:!!c.pinned_at,
    ...(c.pinned_at?{pinned_at:c.pinned_at}:{}),created_at:c.created_at,updated_at:c.updated_at};
}

/** 对话工具装配器（main.ts 注入 platform.ts 的 chatToolsFor；auto/pentest 有工具集） */
export type ChatToolProvider = (agentKey: string, ctx: ToolContext) => Promise<import("@earendil-works/pi-coding-agent").ToolDefinition[]>;
export interface OwnedConversationTurn {
  policyTaskId?:number;
  toolNames?:string[];
  systemPrompt?:string;
  workspaceTaskIds?:number[];
  userRecorded?:boolean;
  timeoutMs?:number;
  start():Promise<boolean>;
  finish(status:'completed'|'failed'|'stopped',reason:string):Promise<void>;
}

export class ConversationsService {
  private readonly busy = new Set<number>();
  private readonly turns = new Map<number, {abort: AbortController; done: Promise<void>}>();
  /** G13：每会话当前运行的 HostedSession——stop 时真取消（不是假成功） */
  private readonly activeSessions = new Map<number, import("@earendil-works/pi-coding-agent").AgentSession>();

  constructor(
    private readonly pool: Pool,
    private readonly config: PihostConfig,
    private readonly agents: AgentsService,
    private readonly dlqPath: string,
    private readonly chatTools?: ChatToolProvider,
    private readonly acquireTask?:(taskId:number,signal:AbortSignal)=>Promise<()=>void>,
  ) {}

  async create(agentKey: string, title: string, llmProfileId: number | null,policyInput:FreescopeInput={}): Promise<{ ok: true; conv: Record<string, unknown> } | { ok: false; status: number; error: string }> {
    let policy:FreescopeInput;try{policy=parseFreescopeInput(policyInput as Record<string,unknown>);}catch(e){return {ok:false,status:400,error:(e as Error).message};}
    if (!agentKey.trim()) return { ok: false, status: 400, error: "agent_key 不能为空" };
    const agent = await this.agents.get(agentKey.trim());
    if (!agent) return { ok: false, status: 404, error: "agent 不存在" };
    const c=await this.pool.connect();try{await c.query('BEGIN');
      let row=(await c.query('INSERT INTO conversations(agent_key,title,freescope,freescope_options) VALUES($1,$2,$3,$4::jsonb) RETURNING *',[agentKey.trim(),title.trim()||'新对话',policy.freescope??false,JSON.stringify(policy.freescope_options??{})])).rows[0];
      if(llmProfileId!=null){if(!(await c.query('SELECT id FROM llm_profiles WHERE id=$1 FOR KEY SHARE',[llmProfileId])).rowCount)throw new Error('LLM profile not found');
        row=(await c.query('UPDATE conversations SET llm_profile_id=$2 WHERE id=$1 RETURNING *',[row.id,llmProfileId])).rows[0];}
      await c.query('COMMIT');return {ok:true,conv:conversationDTO(row)};
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }

  async list(includePreview=false): Promise<Record<string, unknown>[]> {
    const r = await this.pool.query(
      includePreview?`SELECT c.*,(SELECT freescope FROM tasks WHERE id=c.task_id) effective_freescope,(SELECT freescope_options FROM tasks WHERE id=c.task_id) effective_freescope_options,COALESCE(p.preview,'') AS last_message FROM conversations c
        LEFT JOIN LATERAL (SELECT left(COALESCE(NULLIF(detail,''),summary),200) AS preview
          FROM conversation_activities a WHERE a.conversation_id=c.id AND a.kind IN('user','result')
          ORDER BY a.id DESC LIMIT 1) p ON TRUE
        ORDER BY (c.pinned_at IS NOT NULL) DESC,c.pinned_at DESC NULLS LAST,c.updated_at DESC,c.id DESC`:
        `SELECT c.*,(SELECT freescope FROM tasks WHERE id=c.task_id) effective_freescope,(SELECT freescope_options FROM tasks WHERE id=c.task_id) effective_freescope_options FROM conversations c ORDER BY (pinned_at IS NOT NULL) DESC,pinned_at DESC NULLS LAST,updated_at DESC,id DESC`,
    );
    return r.rows.map(c=>({...conversationDTO(c),running:this.isRunning(Number(c.id)),...(includePreview?{last_message:c.last_message}: {})}));
  }

  async get(id:number):Promise<Record<string,any>|null>{return (await this.pool.query('SELECT c.*,(SELECT freescope FROM tasks WHERE id=c.task_id) effective_freescope,(SELECT freescope_options FROM tasks WHERE id=c.task_id) effective_freescope_options FROM conversations c WHERE id=$1',[id])).rows[0]??null;}
  async patch(id:number,patch:{title?:string;pinned?:boolean}):Promise<Record<string,unknown>|null>{
    const row=(await this.pool.query(`UPDATE conversations SET updated_at=now(),title=CASE WHEN $2 THEN $3 ELSE title END,
      pinned_at=CASE WHEN $4::boolean IS NULL THEN pinned_at WHEN $4 THEN COALESCE(pinned_at,now()) ELSE NULL END
      WHERE id=$1 RETURNING *`,[id,patch.title!=null,patch.title??null,patch.pinned??null])).rows[0];
    return row?conversationDTO(row):null;
  }
  async profile(id:number,profileId:number|null):Promise<void>{
    const c=await this.pool.connect();try{await c.query('BEGIN');const exists=await c.query('SELECT id FROM conversations WHERE id=$1 FOR UPDATE',[id]);
      if(exists.rowCount&&profileId!=null){if(!(await c.query('SELECT id FROM llm_profiles WHERE id=$1 FOR KEY SHARE',[profileId])).rowCount)throw new Error('LLM profile not found');}
      if(exists.rowCount)await c.query('UPDATE conversations SET llm_profile_id=$2,updated_at=now() WHERE id=$1',[id,profileId]);await c.query('COMMIT');
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }

  async rename(id: number, title: string): Promise<boolean> {
    return !!await this.patch(id,{title});
  }

  async setPinned(id: number, pinned: boolean): Promise<boolean> {
    return !!await this.patch(id,{pinned});
  }

  async remove(id: number): Promise<boolean> {
    await this.stop(id);
    const r = await this.pool.query("DELETE FROM conversations WHERE id=$1", [id]);
    return (r.rowCount ?? 0) > 0;
  }

  /** 该会话是否有一轮在跑（busy 集合）——前端 /messages 轮询的 running 位。 */
  isRunning(id: number): boolean {
    return this.busy.has(id);
  }
  async shutdown(): Promise<void> {
    await Promise.all([...this.turns.keys()].map((id) => this.stop(id)));
  }

  /** Standalone pentest conversations own a task graph, but the task engine must
   * never claim their run. A process crash has no resumable Pi turn to attach. */
  async recoverPentestTurns(): Promise<number> {
    const rows=await this.pool.query("SELECT DISTINCT t.id FROM tasks t JOIN conversations c ON c.task_id=t.id WHERE c.agent_key='pentest' AND t.queue_mode='pentest_chat' AND t.status='running' AND NOT EXISTS(SELECT 1 FROM android_login_assistance a WHERE a.task_id=t.id AND a.state IN('pausing','active','resuming','resumed'))");let count=0;
    for(const row of rows.rows){const changed=await withTaskReport(this.pool,Number(row.id),'会话因服务重启中断，保存已有结果',c=>c.query("UPDATE tasks SET status='failed',stopped_reason='conversation_process_restart',completed_at=now(),updated_at=now(),queued=false,queued_at=NULL WHERE id=$1 AND status='running' RETURNING id",[row.id]));count+=changed.rowCount??0;}
    return count;
  }

  /** One conversation maps to one task. The row lock makes concurrent sends
   * idempotent, and all graph rows plus the association commit atomically. */
  private async ensurePentestTask(id:number,goal:string,profileId:number|null=null,requested?:FreescopeInput):Promise<number> {
    const c=await this.pool.connect();
    try {
      await c.query('BEGIN');
      const conv=(await c.query('SELECT agent_key,task_id,title,llm_profile_id,freescope,freescope_options FROM conversations WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if(!conv||conv.agent_key!=='pentest')throw new Error('pentest 会话不存在');
      const policy=requested??{freescope:conv.freescope,freescope_options:conv.freescope_options};
      if(conv.task_id){
        if((await c.query("SELECT 1 FROM android_login_assistance WHERE task_id=$1 AND state IN('pausing','active','resuming')",[conv.task_id])).rowCount)throw new Error('正在协助登录，请点击“登录完成，继续任务”后再发送消息');
        const owned=await c.query("UPDATE tasks SET status='running',paused=FALSE,completed_at=NULL,stopped_reason='',updated_at=now(),policy_revision=policy_revision+CASE WHEN ($2::boolean IS NOT NULL AND freescope IS DISTINCT FROM $2) OR ($3::jsonb IS NOT NULL AND freescope_options IS DISTINCT FROM $3) THEN 1 ELSE 0 END,freescope=COALESCE($2,freescope),freescope_options=COALESCE($3::jsonb,freescope_options) WHERE id=$1 AND queue_mode='pentest_chat' AND deleted_at IS NULL RETURNING id",[conv.task_id,requested?.freescope??null,requested?.freescope_options===undefined?null:JSON.stringify(requested.freescope_options)]);
        if(!owned.rowCount)throw new Error('会话关联的渗透任务已删除或归属异常');
        await c.query('COMMIT');return Number(conv.task_id);
      }
      const name=(conv.title==='新对话'?goal:conv.title).trim().slice(0,200)||'渗透测试';
      const exploration=(await c.query('INSERT INTO explorations(goal,description) VALUES($1,$2) RETURNING id',[goal,name])).rows[0];
      const task=(await c.query(`INSERT INTO tasks(name,description,goal,status,queued,queue_mode,agent_key,
        exploration_id,llm_profile_id,active_llm_profile_id,first_run_at,freescope,freescope_options)
        VALUES($1,$2,$3,'running',FALSE,'pentest_chat','pentest',$4,$5,$5,now(),$6,$7::jsonb) RETURNING id`,
        [name,name,goal,exploration.id,profileId??conv.llm_profile_id,policy.freescope??false,JSON.stringify(policy.freescope_options??{})])).rows[0];
      await c.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,payload,priority,state,origin)
        VALUES($1,$2,'fact',$3,$4::jsonb,0,'origin','system')`,
        [task.id,exploration.id,'渗透测试目标：'+name,JSON.stringify({summary:goal,description:name})]);
      await c.query('UPDATE conversations SET task_id=$2 WHERE id=$1',[id,task.id]);
      await c.query('COMMIT');
      await appendEvent(this.pool,this.dlqPath,{business_kind:'task',business_id:String(task.id),event_type:'task_created',payload:{source:'pentest_conversation',conversation_id:id}}).catch(()=>{});
      return Number(task.id);
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }

  /** Repair pre-link pentest sessions without re-running their network probes.
   * It copies only rows owned by this conversation, and can be retried safely. */
  async backfillPentestHistory(id:number):Promise<{taskId:number;activities:number;assets:number}> {
    if(this.isRunning(id))throw new Error('会话仍在运行，不能补录');
    const first=(await this.pool.query("SELECT detail FROM conversation_activities WHERE conversation_id=$1 AND kind='user' ORDER BY id LIMIT 1",[id])).rows[0];
    if(!first)throw new Error('会话没有初始用户消息');
    const taskId=await this.ensurePentestTask(id,String(first.detail));
    const c=await this.pool.connect();
    try{
      await c.query('BEGIN');
      const task=(await c.query('SELECT exploration_id,created_at FROM tasks WHERE id=$1 FOR UPDATE',[taskId])).rows[0];
      const copied=await c.query(`INSERT INTO activity(exploration_id,worker,kind,tool,tool_use_id,is_error,summary,detail,metadata,
        input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,created_at)
        SELECT $2,'mainagent',a.kind,a.tool,a.tool_use_id,a.is_error,a.summary,a.detail,
          jsonb_build_object('source_conversation_id',$1::bigint,'source_activity_id',a.id,'source_agent',a.worker),
          a.input_tokens,a.output_tokens,a.cache_read_tokens,a.cache_write_tokens,a.created_at
        FROM conversation_activities a WHERE a.conversation_id=$1 AND a.created_at<$3 AND NOT EXISTS(
          SELECT 1 FROM activity prior WHERE prior.exploration_id=$2
            AND prior.metadata->>'source_activity_id'=a.id::text)
        ORDER BY a.id`,[id,task.exploration_id,task.created_at]);
      const attributed=await c.query(`WITH ids AS (
          SELECT DISTINCT (item->>'id')::bigint AS id FROM tool_calls t
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(t.result->'results','[]'::jsonb)) item
          WHERE t.business_kind='chat' AND t.business_id=$1 AND t.tool_key='insert_assets'
            AND item ? 'id' AND (item->>'id') ~ '^[0-9]+$'
        ) UPDATE assets a SET task_ids=array_append(a.task_ids,$2::bigint)
        FROM ids WHERE a.id=ids.id AND NOT ($2::bigint=ANY(a.task_ids))`,[`conv-${id}`,taskId]);
      const last=(await c.query("SELECT kind,is_error FROM conversation_activities WHERE conversation_id=$1 AND kind='result' ORDER BY id DESC LIMIT 1",[id])).rows[0];
      await saveTaskReport(c,taskId,'final','历史渗透会话结果整理');
      await c.query("UPDATE tasks SET status=$2,completed_at=now(),updated_at=now(),stopped_reason=$3,queued=false,queued_at=NULL WHERE id=$1 AND queue_mode='pentest_chat'",
        [taskId,last&&!last.is_error?'done':'failed',last&&!last.is_error?'':'legacy_conversation_incomplete']);
      await c.query('COMMIT');
      return {taskId,activities:copied.rowCount??0,assets:attributed.rowCount??0};
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }

  /** G13：停止会话——取消运行中的 Pi 会话。语义：cancelled=已取消运行轮；not_running=无运行轮。 */
  async stop(id: number): Promise<"cancelled" | "not-running" | "no-conversation"> {
    const exists = await this.pool.query("SELECT 1 FROM conversations WHERE id=$1", [id]);
    if ((exists.rowCount ?? 0) === 0) return "no-conversation";
    const turn = this.turns.get(id);
    if (!turn) return "not-running";
    turn.abort.abort("user_stop");
    await this.activeSessions.get(id)?.abort();
    await turn.done;
    return "cancelled";
  }

  async messages(id: number, since?: number, limit = 200, before=0): Promise<{ cursor: number; hasMore: boolean; items: Record<string, unknown>[] } | null> {
    const exists = await this.pool.query("SELECT 1 FROM conversations WHERE id=$1", [id]);
    if ((exists.rowCount ?? 0) === 0) return null;
    const incremental=since!==undefined;
    limit=incremental?Math.max(limit,1000):limit>0?limit:200;
    const rows=(await this.pool.query(`SELECT id,worker,kind,tool,tool_use_id,is_error,summary,created_at,input_tokens,
      output_tokens,cache_read_tokens,cache_write_tokens FROM conversation_activities WHERE conversation_id=$1
      AND ${incremental?'id>$2':'($2<=0 OR id<$2)'} ORDER BY id ${incremental?'ASC':'DESC'} LIMIT $3`,
      [id,incremental?since:before,incremental?limit:limit+1])).rows;
    const hasMore=!incremental&&rows.length>limit;
    const items=(incremental?rows:rows.slice(0,limit).reverse()).map(activityDTO);
    return {cursor:items.length?Number(items.at(-1)!.seq):incremental?since!:before,hasMore,items};
  }
  async detail(id:number,seq:number):Promise<string>{return (await this.pool.query('SELECT detail FROM conversation_activities WHERE conversation_id=$1 AND id=$2',[id,seq])).rows[0]?.detail??'';}

  /**
   * 发送（对照 pgSendConversationMessage）：同会话 busy 409；202 后异步执行。
   * 返回 {status:202} 表示已受理；助手回复落 conversation_activities。
   */
  async send(id: number, message: string, attachments: ChatAttachment[] = [],owned?:OwnedConversationTurn,requestedPolicy?:FreescopeInput): Promise<{ status: number; error?: string }> {
    const conv = (await this.pool.query("SELECT * FROM conversations WHERE id=$1", [id])).rows[0] as
      | { agent_key: string; title: string; llm_profile_id: number | null; task_id:number|null;freescope:boolean;freescope_options:Record<string,number> }
      | undefined;
    if (!conv) return { status: 404, error: "会话不存在" };
    try{if(requestedPolicy)requestedPolicy=parseFreescopeInput(requestedPolicy as Record<string,unknown>);}catch(e){return {status:400,error:(e as Error).message};}
    const msg = message.trim();
    if (!msg && attachments.length === 0) return { status: 400, error: "消息不能为空" };
    const bound=(await this.agents.get(conv.agent_key))?.llm_profile_id;
    const pinned=bound!=null?Number(bound):conv.llm_profile_id;
    let selected=pinned!=null?(await this.pool.query('SELECT * FROM llm_profiles WHERE id=$1',[pinned])).rows[0]:undefined;
    let exclusive=validProfile(selected);
    if(!exclusive)selected=(await this.pool.query('SELECT * FROM llm_profiles WHERE is_default=TRUE ORDER BY id LIMIT 1')).rows[0];
    if(!validProfile(selected)){
      const rt=await getPiRuntime(this.config),model=rt.getModel(this.config.pi.provider,this.config.pi.modelId);
      if(!model||!await rt.getAuth(model)){
        const count=Number((await this.pool.query('SELECT count(*) FROM llm_profiles')).rows[0].count);
        return {status:503,error:!count?'尚未配置 LLM：请到 系统 → LLM 配置 添加一个配置':!selected?
          '没有已激活的 LLM 配置：请到 系统 → LLM 配置 激活一个，或在本对话为该会话指定一个配置':
          'LLM 未就绪，无法对话：请检查 系统 → LLM 配置是否有可用且已激活的配置'};
      }
      selected=undefined;exclusive=false;
    }
    if (this.busy.has(id)) return { status: 409, error: "该会话正在处理上一条消息，请稍候" };

    // Pentest is a solo agent: keep its Pi conversation, but give its writes a
    // durable task/exploration owner so report_finding and list_findings work.
    const workspaceReleases:(()=>void)[]=[];
    let pentestTaskId:number|undefined;
    try{
      workspaceReleases.push(workspaceGate.use(conversationWorkDir(this.config,id)));
      for(const taskId of [...new Set([...(owned?.workspaceTaskIds??[]),...(conv.task_id?[Number(conv.task_id)]:[])])])workspaceReleases.push(workspaceGate.use(path.join(this.config.dataDir,'workspace','tasks',String(taskId))));
      pentestTaskId=conv.agent_key==='pentest'?await this.ensurePentestTask(id,msg,selected?.id??null,requestedPolicy):undefined;
    }catch(error){for(const release of workspaceReleases.reverse())release();if((error as {status?:number}).status===409)return {status:409,error:(error as Error).message};throw error;}

    this.busy.add(id);
    const abort = new AbortController();
    let finished!: () => void;
    const done = new Promise<void>((resolve) => { finished = resolve; });
    this.turns.set(id, {abort, done});
    try{
      if(!owned?.userRecorded)await this.appendActivity(id,'user',firstLine(msg,200),attachments.length?JSON.stringify({text:msg,attachments}):msg,false,0,0,conv.agent_key);
      if(pentestTaskId&&!owned?.userRecorded)await this.pool.query(`INSERT INTO activity(exploration_id,worker,kind,summary,detail,main_seg,metadata)
        SELECT exploration_id,'mainagent','user',$2,$3,0,$4::jsonb FROM tasks WHERE id=$1 AND deleted_at IS NULL`,[pentestTaskId,firstLine(msg,200),attachments.length?JSON.stringify({text:msg,attachments}):msg,JSON.stringify({source_agent:conv.agent_key,source_conversation_id:id})]);
      if(conv.title==='新对话'||!conv.title)await this.rename(id,firstLine(msg,40)||'附件消息');
      await this.pool.query('UPDATE conversations SET updated_at=now() WHERE id=$1',[id]);
    }catch(e){
      if(pentestTaskId)await withTaskReport(this.pool,pentestTaskId,'会话初始化失败，保存已有结果',c=>c.query("UPDATE tasks SET status='failed',stopped_reason='conversation_setup_failed',completed_at=now() WHERE id=$1 AND queue_mode='pentest_chat'",[pentestTaskId])).catch(()=>{});
      this.busy.delete(id);this.turns.delete(id);for(const release of workspaceReleases.reverse())release();finished();throw e;
    }
    void (async () => {
      let result:'completed'|'failed'|'stopped'='failed',reason='复测运行未完成';
      const timer=owned?.timeoutMs?setTimeout(()=>abort.abort("owned_timeout"),owned.timeoutMs):undefined;
      const supervisor=pentestTaskId?new EfficiencySupervisor(this.pool,this.config.efficiency):undefined;
      let releaseSlot:(()=>void)|undefined;
      let budgetTimer:ReturnType<typeof setInterval>|undefined,budgetFlight:Promise<void>|undefined;
      let reviewRoundCompleted=false;
      const checkBudget=async()=>{
        if(!supervisor||!pentestTaskId||abort.signal.aborted)return;
        const options=await readEfficiencyOptions(this.pool,this.config.efficiency,pentestTaskId);
        const task=(await this.pool.query('SELECT status,paused FROM tasks WHERE id=$1',[pentestTaskId])).rows[0];
        if(!task||task.status!=='running'||task.paused)return;
        const sample=await supervisor.sample(pentestTaskId),state=await supervisor.observe(pentestTaskId,sample);
        await supervisor.review(pentestTaskId,sample);
        const limit=efficiencyDecision(state,sample,options,Date.now());
        if(limit&&await supervisor.pause(pentestTaskId,limit,sample)){
          abort.abort();
          await this.appendActivity(id,'text','执行达到预算，已暂停并保留证据。可补充条件或调整预算后继续。',limit,false,0,0,conv.agent_key);
        }
        if (!limit) await observeStallReview(this.pool,pentestTaskId,sample).catch(() => {
          console.warn('[stall-review] conversation sample failed',pentestTaskId);
        });
      };
      try {
        if(pentestTaskId&&this.acquireTask)releaseSlot=await this.acquireTask(pentestTaskId,abort.signal);
        if(abort.signal.aborted)return;
        if(owned&&!await owned.start())return;
        if(supervisor&&pentestTaskId){
          await supervisor.resetIfSuspended(pentestTaskId);await checkBudget();if(abort.signal.aborted)return;
          budgetTimer=setInterval(()=>{if(!budgetFlight)budgetFlight=checkBudget().catch(error=>console.error('[pentest] budget check failed',error)).finally(()=>{budgetFlight=undefined;});},30000);
          budgetTimer.unref();
        }
        // 用户消息
        const spec = await this.agents.resolveSessionSpec(conv.agent_key,{DataDir:this.config.dataDir}).catch(() => null);
        const systemPrompt = spec?.systemPrompt?.trim() || "你是一个乐于助人的 AI 助手。";
        // auto/pentest 的平台工具集（B06 门内执行：spawn_task 派发任务等）
        let customTools = this.chatTools
          ? await this.chatTools(conv.agent_key, { businessKind: "chat", businessId: `conv-${id}`, agentKey: conv.agent_key, conversationId: id, taskId:pentestTaskId, policyTaskId:owned?.policyTaskId, taskCreationPolicy:conv.agent_key!=='pentest'?(requestedPolicy??((conv.freescope===true)?{freescope:true,freescope_options:conv.freescope_options}:undefined)):undefined, signal: abort.signal, canExecute: async () => !abort.signal.aborted && !!(await this.pool.query("SELECT 1 FROM conversations WHERE id=$1",[id])).rowCount && (!pentestTaskId||!!(await this.pool.query("SELECT 1 FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND deleted_at IS NULL",[pentestTaskId])).rowCount) })
          : undefined;
        if(owned?.toolNames)customTools=customTools?.filter(t=>owned.toolNames!.includes(t.name));
        const h = await createHostedSession(this.pool, this.config, {
          kind: "chat",
          policyTaskId:owned?.policyTaskId,
          activity:{conversationId:id,taskId:pentestTaskId,worker:conv.agent_key,userRecorded:true},
          cwd:conversationWorkDir(this.config,id),
          businessId: `conv-${id}`,
          systemPrompt:(owned?.systemPrompt??systemPrompt)+(pentestTaskId&&await extensionAvailable('fingerprints',pentestTaskId)?FINGERPRINT_GUIDANCE:'')+(customTools?.some(t=>t.name==='request_business_model'||t.name==='spawn_task')?CHAT_MODELING_GUIDANCE:''),
          provider: selected?`profile-${selected.id}`:undefined,
          profileBinding:exclusive,
          modelId: selected?.model,
          customTools,
          customToolsOnly:!!owned?.toolNames,
          reviewBackground:!owned?{source:'user_message',text:message}:undefined,
        });
        this.activeSessions.set(id, h.session);
        const abortSession=()=>void h.session.abort().catch(()=>{});abort.signal.addEventListener('abort',abortSession,{once:true});
        try {
          if (abort.signal.aborted) return;
          await h.session.prompt(composeAgentMessage(msg,attachments,conversationWorkDir(this.config,id)));
          if (abort.signal.aborted) return;
          await h.flushEvents();
          if(h.modelFailure)throw new Error(h.modelFailure);
          const lastMessage=(h.session.messages as {role:string;stopReason?:string;errorMessage?:string}[]).filter(m=>m.role==='assistant').at(-1);
          if(lastMessage?.stopReason==='error')throw new Error(lastMessage.errorMessage||'model error');
          reviewRoundCompleted=h.modelStopReason==='stop';
          // Durable Pi events project live thinking/tool/usage/result rows. No
          // post-hoc latest-agent_end lookup, duplicate text or last-call-only total.
          result='completed';reason='';
        } finally {
          abort.signal.removeEventListener('abort',abortSession);
          this.activeSessions.delete(id);
          await h.dispose();
        }
      } catch (err) {
        reason=(err as Error).message;
        if (!abort.signal.aborted) await this.appendActivity(id, "text", `（出错：${reason}）`, reason, true,0,0,conv.agent_key).catch(e=>console.error('[conversation] append error failed',id,e));
      } finally {
        if(timer)clearTimeout(timer);
        if(budgetTimer)clearInterval(budgetTimer);
        await budgetFlight;
        if (supervisor && pentestTaskId && !abort.signal.aborted) {
          try {
            const sample=await supervisor.sample(pentestTaskId);
            await supervisor.observe(pentestTaskId,sample);
            await observeStallReview(this.pool,pentestTaskId,{approvals:sample.approvals,completedRound:reviewRoundCompleted});
          } catch {
            console.warn('[pentest] final budget or stall review sample failed',pentestTaskId);
          }
        }
        if(abort.signal.aborted){result='stopped';reason=owned?.toolNames&&typeof abort.signal.reason==='string'?abort.signal.reason:'复测已停止或服务已关闭';}
        if(pentestTaskId)await withTaskReport(this.pool,pentestTaskId,result==='completed'?'渗透对话执行完成':'渗透对话执行停止',c=>c.query(`UPDATE tasks SET status=$2,completed_at=now(),updated_at=now(),
          stopped_reason=$3,queued=false,queued_at=NULL WHERE id=$1 AND queue_mode='pentest_chat' AND status='running' AND NOT paused`,
          [pentestTaskId,result==='completed'?'done':'failed',reason])).catch(e=>console.error('[pentest] task finish failed',id,e));
        if(owned)await owned.finish(result,reason).catch(async e=>{console.error('[retest] finish failed',id,e);await this.appendActivity(id,'error','复测结论结束事务失败，请检查后重新发起',String(e),true).catch(()=>{});});
        this.busy.delete(id);
        this.turns.delete(id);
        await this.pool.query("UPDATE conversations SET updated_at=now() WHERE id=$1", [id]).catch(() => {});
        await appendEvent(this.pool, this.dlqPath, {
          business_kind: "conversation", business_id: String(id), event_type: "turn_finished", payload: {cancelled: abort.signal.aborted},
        }).catch(() => {});
        releaseSlot?.();
        for(const release of workspaceReleases.reverse())release();
        finished();
      }
    })();
    return { status: 202 };
  }

  private async appendActivity(id: number, kind: string, summary: string, detail: string, isError = false, inputTokens = 0, outputTokens = 0,worker=''): Promise<void> {
    await this.pool.query(
      `INSERT INTO conversation_activities (conversation_id, seq, kind, summary, detail, is_error, input_tokens, output_tokens,worker)
       VALUES ($1, COALESCE((SELECT max(seq)+1 FROM conversation_activities WHERE conversation_id=$1), 1), $2,$3,$4,$5,$6,$7,$8)`,
      [id, kind, summary, detail, isError, inputTokens||null, outputTokens||null,worker],
    );
  }
}
