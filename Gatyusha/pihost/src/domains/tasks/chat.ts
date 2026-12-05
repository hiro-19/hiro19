import {taskWorkDir,artifactSpec} from '../workspace/layout.ts';
import {composeAgentMessage,type ChatAttachment} from '../workspace/attachments.ts';
/**
 * F02 任务主 Agent 聊天链：
 * - POST /api/chat?task=<id> → 202 异步执行（同 conversation 但绑任务）
 * - 暂停任务不拦截主 Agent 对话
 * - 消息落 activity（business_events，kind=chat + main_seg 分段）
 */
import type { Pool } from "pg";
import {CHAT_MODELING_GUIDANCE} from '../modeling/tools.ts';
import type { PihostConfig } from "../../config.ts";
import { createHostedSession } from "../../pi/session-host.ts";
import {ActivityService} from "../activity/service.ts";
import type { AgentsService } from "../agents/service.ts";

export class TaskChatService {
  /** G13：分段忙位——main_seg 隔离（默认段 1） */
  private readonly busy = new Set<string>();
  private readonly turns = new Map<string, {abort: AbortController; done: Promise<void>; session?: import("@earendil-works/pi-coding-agent").AgentSession}>();
  /** G13：删除屏障与任务运行态（main.ts 注入引擎） */
  private engine: { isDeleting(id: number): boolean;acquireTaskSession?:(id:number,signal:AbortSignal)=>Promise<()=>void> } | null = null;
  /** G13：主 Agent 平台工具装配器（读图/发现/提示/暂停——对照 mainagent 工具） */
  private toolsProvider: ((taskId: number, signal: AbortSignal, businessId: string,role?:string) => Promise<import("@earendil-works/pi-coding-agent").ToolDefinition[]>) | null = null;
  private conversationRuntime: Pick<import('../conversations/service.ts').ConversationsService,'send'|'stop'> | null = null;
  attachConversations(runtime:Pick<import('../conversations/service.ts').ConversationsService,'send'|'stop'>):void {this.conversationRuntime=runtime;}

  constructor(
    private readonly pool: Pool,
    private readonly config: PihostConfig,
    private readonly agents: AgentsService,
  ) {}

  /** main.ts 接线：引擎删除屏障 + mainagent 工具 */
  wire(engine: { isDeleting(id: number): boolean;acquireTaskSession?:(id:number,signal:AbortSignal)=>Promise<()=>void> }, tools: (taskId: number, signal: AbortSignal, businessId: string,role?:string) => Promise<import("@earendil-works/pi-coding-agent").ToolDefinition[]>): void {
    this.engine = engine;
    this.toolsProvider = tools;
  }

  /** POST /api/chat?task=N —— 202/404/409 语义*/
  async send(taskId: number, message: string, seg?: number,attachments:ChatAttachment[]=[],role="mainagent"): Promise<{ status: number; error?: string }> {
    if(!['mainagent','business_logic','counter_planner'].includes(role))return {status:400,error:'该岗位暂不支持任务点名咨询'};
    if(!(await this.agents.get(role))?.enabled)return {status:400,error:'该岗位已停用'};
    const task = (await this.pool.query("SELECT id, status, name,goal FROM tasks WHERE id=$1 AND deleted_at IS NULL", [taskId])).rows[0] as
      | { id: number; status: string; name: string; goal:string }
      | undefined;
    if (!task) return { status: 404, error: "no active task" };
    // G13：删除屏障真实生效（引擎 beginDelete 期间拒新消息）
    if (this.engine?.isDeleting(taskId)) return { status: 409, error: "任务正在删除，无法发送新消息" };
    const owner=(await this.pool.query("SELECT c.id FROM conversations c JOIN tasks t ON t.id=c.task_id WHERE t.id=$1 AND t.queue_mode='pentest_chat'",[taskId])).rows[0];
    if(role==='mainagent'&&owner&&this.conversationRuntime){if(seg&&seg>0)return {status:409,error:'独立渗透任务沿用原会话，请在原会话新建上下文'};return this.conversationRuntime.send(Number(owner.id),message,attachments);}
    const msg = message.trim();
    if (!msg&&attachments.length===0) return { status: 400, error: "消息不能为空" };
    // G13：main_seg 真分段——忙位与 Pi 会话 businessId 均按段隔离
    const mainSeg=seg!==undefined&&seg>=0?seg:await new ActivityService(this.pool).currentMain(taskId);
    if(this.engine?.isDeleting(taskId))return {status:409,error:'任务正在删除，无法发送新消息'};
    const segKey = `${taskId}:${role}:${mainSeg}`;
    if (this.isBusy(taskId,role)) return { status: 409, error: "该任务主 Agent 正在处理上一条消息" };

    this.busy.add(segKey);
    const abort = new AbortController();
    let finish!: () => void;
    const turn = {abort, done: new Promise<void>((resolve) => { finish = resolve; }), session: undefined as import("@earendil-works/pi-coding-agent").AgentSession | undefined};
    this.turns.set(segKey, turn);
    void (async () => {
      let releaseSlot:(()=>void)|undefined;
      try {
        // Human input is recorded once, without the agent-only absolute-path manifest.
        if(abort.signal.aborted)return;
        await this.pool.query(`INSERT INTO activity(exploration_id,worker,kind,summary,detail,main_seg)
          SELECT exploration_id,$5,'user',$2,$3,$4 FROM tasks WHERE id=$1 AND deleted_at IS NULL`,
          [taskId,message,attachments.length?JSON.stringify({text:message,attachments}):'',mainSeg,role]);
        releaseSlot=await this.engine?.acquireTaskSession?.(taskId,abort.signal);if(abort.signal.aborted)return;
        const spec = await this.agents.resolveSessionSpec(role,{Goal:task.goal??"",DataDir:this.config.dataDir});
        const h = await createHostedSession(this.pool, this.config, {
          kind: "mainagent",
          cwd:taskWorkDir(this.config,taskId),
          activity:{taskId,worker:role,mainSeg,userRecorded:true},
          reviewBackground:{source:'user_message',text:message},
          businessId: `task-${taskId}-${role==='mainagent'?'main':role+'-main'}${mainSeg > 0 ? `-seg${mainSeg}` : ""}`,
          // G13：修复原 "${task.name}" 普通字符串未插值
          systemPrompt: (role==='mainagent'?'':'当前是用户点名的岗位咨询会话。先用 read_team_context 读取实际任务和消息，直接回应用户；不要调用需要规划轮次租约的 strategy_context、save_logic_scenario 或 add_intent。需要进入正式规划的事项通过 send_team_message 交给对应岗位。暂停或终态任务仅分析已知材料，不恢复任务，不执行目标探测。\n')+(spec?.systemPrompt || "你是任务主 Agent，负责与用户沟通任务进展。") + (role==='mainagent'?`\n当前任务：#${taskId} ${task.name}\n用户要求暂停任务时调用 pause_current_task；要求停止或终止任务时先调用 stop_current_task，再读取 list_findings 等现有记录给出总结。停止成功后仍可读取证据和回复用户，不要再派发测试、重开意图或把未验证猜测当成漏洞。必须以工具返回值确认控制是否成功。`:`\n当前任务：#${taskId} ${task.name}。本岗位提供证据研判与协作；任务控制由任务协调员处理。`)+CHAT_MODELING_GUIDANCE+artifactSpec(taskWorkDir(this.config,taskId)),
          provider: spec?.provider,
          modelId: spec?.modelId,
          // G13：主 Agent 平台工具（get_task_graph/list_task_findings/add_task_hint/pause_task…）
          customTools: this.toolsProvider ? await this.toolsProvider(taskId, abort.signal, `task-${taskId}-${role==='mainagent'?'main':role+'-main'}${mainSeg > 0 ? `-seg${mainSeg}` : ""}`,role) : undefined,
        });
        turn.session = h.session;
        try {
          if (abort.signal.aborted || this.engine?.isDeleting(taskId)) return;
          await h.session.prompt(composeAgentMessage(message,attachments,taskWorkDir(this.config,taskId)));
          await h.flushEvents();
          if(h.modelFailure&&!abort.signal.aborted)throw new Error(h.modelFailure);
        } finally {
          await h.dispose();
        }
      } catch (err) {
        console.error(`[task-chat ${taskId}] 主会话执行失败:`, err);
        if(!abort.signal.aborted)await this.pool.query(`INSERT INTO activity(exploration_id,worker,kind,summary,detail,main_seg,is_error)
          SELECT exploration_id,$4,'result','岗位会话执行失败',$2,$3,TRUE FROM tasks WHERE id=$1 AND deleted_at IS NULL`,[taskId,String(err),mainSeg,role]).catch(console.error);
      } finally {
        releaseSlot?.();
        this.busy.delete(segKey);
        this.turns.delete(segKey);
        finish();
      }
    })();
    return { status: 202 };
  }

  isBusy(taskId: number,role?:string): boolean {
    return [...this.busy].some((key) => key.startsWith(`${taskId}:${role?role+':':''}`));
  }
  async stopTask(taskId: number): Promise<void> {
    const owner=(await this.pool.query("SELECT c.id FROM conversations c JOIN tasks t ON t.id=c.task_id WHERE t.id=$1 AND t.queue_mode='pentest_chat'",[taskId])).rows[0];
    if(owner&&this.conversationRuntime)await this.conversationRuntime.stop(Number(owner.id));
    const turns = [...this.turns.entries()].filter(([key]) => key.startsWith(`${taskId}:`)).map(([,turn]) => turn);
    for (const turn of turns) { turn.abort.abort(); await turn.session?.abort(); }
    await Promise.all(turns.map((turn) => turn.done));
  }
  async shutdown(): Promise<void> {
    const ids = new Set([...this.turns.keys()].map((key) => Number(key.split(":")[0])));
    await Promise.all([...ids].map((id) => this.stopTask(id)));
  }
}
