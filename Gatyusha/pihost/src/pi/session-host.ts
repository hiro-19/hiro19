import {observeStudioSession} from '../domains/studio/runtime.ts';
import {updateMaintenance} from '../updates/maintenance.ts';
import {readTaskPolicy,policyPrompt,policySessionSuffix,TASK_CREATION_GUIDANCE} from '../domains/tasks/freescope.ts';
import {appendEvent} from '../events/ledger.ts';
import {bindToolReceiptJournal} from '../domains/tools/gate.ts';
import {backgroundPool} from '../db/pool.ts';
import {registerTaskResource} from '../domains/workspace/resource-paths.ts';
import {extensionGuidance,extensionAvailable} from '../domains/extensions/availability.ts';
import {networkGuidance} from '../domains/network/context.ts';
import {workspaceGate,safeWorkspacePath} from '../domains/workspace/maintenance.ts';
import {clampRunSeconds,budgetSession,type BudgetExit,type RunBudget} from './budget.ts';
import {modelingRunBudget,MODELING_SETTLEMENT_PROMPT} from '../domains/modeling/execution.ts';
import {promptDefaults} from '../domains/agents/service.ts';
import {goTrim} from '../domains/assets/asset-match.ts';
import {findingWorkflow} from '../domains/findings/workflow-guidance.ts';
import { mkdir } from "node:fs/promises";
import { ensurePlaywrightCliConfig } from './playwright-cli.ts';
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ToolDefinition,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import type { Pool } from "pg";
import type { PihostConfig } from "../config.ts";
import {EventBatchWriter} from '../events/batch-writer.ts';
import {readEfficiencyOptions} from '../domains/tasks/efficiency-settings.ts';
import {durableSessionEvent} from './event-payload.ts';
import {sessionAugmentation} from '../domains/mcp/session.ts';
import {webSearchTools} from '../domains/tools/web-search.ts';
import {toolPolicy} from '../domains/tools/assembly.ts';
import {interactiveShellTools} from '../domains/tools/interactive-shell.ts';
import {customSessionTools} from '../domains/tools/custom-session.ts';
import {generalTools} from '../domains/tools/general.ts';
import {sessionTrafficTools,TRAFFIC_TOOL_NAMES,trafficCaptureEnabled} from '../domains/traffic/tools.ts';
import {capturedEvents,projectActivity,type ActivityContext} from '../domains/activity/projector.ts';
import {TaskModelResolver,contextWindow,validProfile,type RuntimeProfile} from '../domains/llm/profile-runtime.ts';
import {taskStream,type RouterFailure} from '../domains/llm/task-stream.ts';
import {profileStream,compileRuntimeProfile,type ProfileAttemptRecorder} from '../domains/llm/pool-stream.ts';
import {normalizeRuntimeProfile} from '../domains/llm/configuration.ts';
import {appliedGlobalProfile} from '../domains/llm/global-state.ts';
import {capturedCall,normalizedStopReason} from '../domains/llm/profile-wire.ts';
import {ArtifactStore} from '../storage/artifacts.ts';
import {storagePolicy} from '../storage/policy.ts';
import {workerSessionTooLarge} from './session-size.ts';
import {prepareNativeCheckpoint} from '../storage/checkpoints.ts';
import {taskActions} from '../domains/tasks/action-pause.ts';
import {pausableStream} from './action-pause.ts';

/**
 * B04 Pi Session Host —— pihost 创建 Pi 会话的唯一入口。
 *
 * 职责边界（RUNBOOK §2）：
 * - Pi 只承担单会话模型/工具 loop；任务状态、审批、事件账本都在产品宿主（本服务）。
 * - 会话目录按 (kind, businessId) 隔离；模型经独立 models.json 注入（不读旧 Gatyusha 的 ~/.pi）。
 * - 增量及完整消息转译进 business_events 持久账本（SSE 重放的唯一来源），
 *   Pi 的 JSONL 会话文件只是 Agent 上下文，不是业务数据库。
 */

/** F11：profile 编译（models.json 重写）后重建 runtime（对照旧 Gatyusha resetModelRuntime） */
export function resetPiRuntime(): void {
  runtimePromise = null;
}

export interface HostedSession {
  readonly budgetExit?:BudgetExit;
  readonly llmFailure?: RouterFailure;
  /** F02 旁路：本会话选定的最终模型（身份校验/直调补全用） */
  readonly model?: { provider: string; id: string; contextWindow: number };
  /** Terminal provider/harness failure, retained if Pi removes a failed message during compaction. */
  readonly modelFailure?:string;
  readonly modelStopReason?:string;
  sessionId: string;
  sessionDir: string;
  session: AgentSession;
  eventCount: number;
  /** 等待所有已触发事件的账本写入结束；返回未能持久化（已落 DLQ）的事件数 */
  flushEvents(): Promise<number>;
  dispose(): Promise<void>;
}

let runtimePromise: Promise<ModelRuntime> | null = null;
const PRODUCT_IDENTITY_PROMPT = `\n\n## 产品身份\n你是 Gatyusha 智能安全测试平台中的 AI 助手。面向用户介绍平台时使用名称“Gatyusha”；按当前会话提供的任务、工具和授权范围开展工作。介绍平台时只使用 Gatyusha 作为产品名称；用户询问底层实现时如实回答技术事实，用户询问架构时，说明 Gatyusha 负责任务与业务编排，Pi SDK 执行单会话模型和工具循环。`;

/** F07 调用级记录条目（对照 llmrec.Record 一次逻辑 LLM 调用）：
 * metering（llm_usage）恒记；bodies（llm_records，含 raw 线缆字节）由 recordingEnabled 门控。
 * 归属只来自宿主注入的 activity/会话上下文，绝不从 businessId 猜测。 */
export interface LlmCallEntry {
  model: string;
  businessKind: string;
  profileId: number | null;
  profileName: string;
  sessionId: string;
  taskId: string;
  worker: string;
  explorationId: number | null;
  input: number; output: number; cacheRead: number; cacheWrite: number;
  latencyMs: number;
  status: "ok" | "error";
  error: string;
  stopReason: string;
  text: string;
  thinking: string;
  rawRequest: string;
  rawResponse: string;
  requestBody?: string;
  performance?: import('../domains/observability/call-performance.ts').ModelCallPerformance;
}
export type CallRecorder = (e: LlmCallEntry, recordingEnabled: boolean) => Promise<void>;
/** F02 旁路提问：主会话模型调用快照发布（main 接线 → SideRuntime.publish）。 */
export type SideCaptureSink = (snap: {
  parent: { conversationId?: number; taskId?: number; explorationId?: number; intentId?: number };
  run_id: number; version: number; captured_at: string;
  model: { profile_id: number; name: string; format: string; model: string; identity: string; streaming: boolean; window_tokens: number };
  request: { systemPrompt?: string; messages: unknown[]; tools?: unknown[] };
}) => void;
let sideCaptureSink: SideCaptureSink | null = null;
export function setSideCaptureSink(fn: SideCaptureSink | null): void { sideCaptureSink = fn; }
let sideRunCounter = 0;
let callRecorder: CallRecorder | null = null;
export function setCallRecorder(fn: CallRecorder | null): void {
  callRecorder = fn;
}

export function getPiRuntime(config: PihostConfig): Promise<ModelRuntime> {
  runtimePromise ??= (async () => {
    // Pi 内部多处经 getAgentDir() 读默认 ~/.pi/agent（含 createAgentSession 的
    // 内部模型运行时）。把 PI_CODING_AGENT_DIR 指到本服务隔离的 models.json
    // 所在目录，杜绝读到旧 Gatyusha 共享的 ~/.pi（glm 曾因此实际用旧 key 认证）。
    if (!process.env.PI_CODING_AGENT_DIR) {
      process.env.PI_CODING_AGENT_DIR = path.dirname(config.pi.modelsPath);
    }
    const rt = (await ModelRuntime.create({
      modelsPath: config.pi.modelsPath,
    })) as ModelRuntime;
    // models.json 的内联 apiKey 显式注册进 RuntimeCredentials：
    // getAuth(providerId) 与会话内 getAuth(model) 两条解析路径行为不一致，
    // setRuntimeApiKey 让两条路径都能取到 key（也消除对 ~/.pi/auth.json 的依赖）。
    try {
      const raw = JSON.parse(await readFile(config.pi.modelsPath, "utf8")) as {
        providers?: Record<string, { apiKey?: string }>;
      };
      for (const [pid, p] of Object.entries(raw.providers ?? {})) {
        if (p?.apiKey) await rt.setRuntimeApiKey(pid, p.apiKey);
      }
    } catch (err) {
      console.warn("[session-host] models.json 内联 apiKey 注册失败（继续）:", err);
    }
    return rt;
  })();
  return runtimePromise;
}

function normalizeEvent(ev: AgentSessionEvent): Record<string, unknown> {
  try {
    const plain = durableSessionEvent(ev as unknown as Record<string, unknown>);
    return plain;
  } catch {
    return { type: "unserializable_event", repr: String(ev) };
  }
}

export interface CreateHostedSessionArgs {
  /** Explicit source policy for owned report/retest conversations. */
  policyTaskId?:number;
  /** Task ownership for non-projected helper sessions, such as side questions. */
  taskId?:number;
  kind: string;
  businessId: string;
  systemPrompt: string;
  cwd?: string;
  /** F11：profile 编译结果覆盖默认模型选择 */
  provider?: string;
  modelId?: string;
  /** Explicit conversation/role/judge binding stays exclusive unless pool fallback is enabled. */
  profileBinding?:boolean;
  /** F03 全纵切：Pi 会话内可调用的受控工具（执行必须经 B06 门） */
  customTools?: ToolDefinition[];
  /** Terminal summaries receive only explicitly supplied tools, without shell or MCP expansion. */
  customToolsOnly?: boolean;
  /** Enable employee search and PTY without adding unrelated business tools. */
  employeeCapabilities?:boolean;
  /** Gatyusha planner/goals rounds start from a fresh context; chats/workers resume. */
  freshContext?: boolean;
  /** Host-only budget for a bounded terminal summary, after the task deadline. */
  runBudget?: RunBudget;
  /** Original task Activity projection, never inferred from businessId strings. */
  activity?: ActivityContext;
  reviewBackground?:{source:string;text:string;truncated?:boolean};
}

export async function createHostedSession(pool:Pool,config:PihostConfig,args:CreateHostedSessionArgs):Promise<HostedSession>{
  const releases:(()=>void)[]=[];
  try{
    releases.push(updateMaintenance.acquire('session'));
    if(args.cwd){releases.push(workspaceGate.use(args.cwd));const root=path.join(config.dataDir,'workspace');if(path.resolve(args.cwd).startsWith(path.resolve(root)+path.sep))await safeWorkspacePath(root,path.relative(root,args.cwd),true);}
    if(args.activity?.taskId)releases.push(workspaceGate.use(path.join(config.dataDir,'workspace','tasks',String(args.activity.taskId))));
    const hosted=await createHostedSessionInternal(pool,config,args),dispose=hosted.dispose;
    const startedAt=new Date().toISOString();
    const releaseStudio=args.activity?.taskId?observeStudioSession(()=>({
      taskId:args.activity!.taskId!,worker:args.activity!.conversationId?'mainagent':args.activity!.worker,kind:args.kind,
      businessId:args.businessId,sessionId:hosted.sessionId,nodeId:args.activity!.nodeId,
      conversationId:args.activity!.conversationId,streaming:hosted.session.isStreaming,startedAt,
    })):()=>{};
    let ended=false;
    hosted.dispose=async()=>{if(ended)return;ended=true;try{await dispose();}finally{releaseStudio();for(const release of releases.reverse())release();}};
    return hosted;
  }catch(e){for(const release of releases.reverse())release();throw e;}
}
async function createHostedSessionInternal(
  pool: Pool,
  config: PihostConfig,
  args: CreateHostedSessionArgs,
): Promise<HostedSession> {
  args={...args,systemPrompt:(args.systemPrompt??'')+await extensionGuidance(args.activity?.taskId)};

  const taskPolicyId=args.activity?.taskId??args.policyTaskId??args.taskId;
  const taskPolicy=await readTaskPolicy(pool,taskPolicyId);
  const pauseTaskId=args.activity?.taskId??args.taskId,pause=taskActions(pool);
  const runtime = await getPiRuntime(config);
  const policy=toolPolicy(args.customTools??[]);
  const taskModel=args.activity?.taskId&&['planner','worker','mainagent'].includes(args.kind)
    ?new TaskModelResolver(pool,config,runtime,args.activity.taskId,policy?.ctx.agentKey??args.kind):undefined;
  const initialSelection=await taskModel?.current();
  const wantProvider = args.provider ?? config.pi.provider;
  const wantModel = args.modelId ?? config.pi.modelId;
  const profileId=/^profile-(\d+)$/.exec(wantProvider)?.[1];
  const globalProfile=!taskModel&&!args.provider?appliedGlobalProfile(pool)??(await pool.query('SELECT * FROM llm_profiles WHERE is_default=TRUE ORDER BY id LIMIT 1')).rows[0]:undefined;
  const rawProfile=!taskModel?(validProfile(globalProfile)?globalProfile:profileId?(await pool.query('SELECT * FROM llm_profiles WHERE id=$1',[profileId])).rows[0]:undefined):undefined;
  if(!taskModel&&profileId&&!validProfile(rawProfile))throw new Error(`LLM profile #${profileId} is missing or invalid`);
  const initialProfile:RuntimeProfile|undefined=rawProfile?normalizeRuntimeProfile(rawProfile):undefined;
  let model = initialSelection?.model??(validProfile(initialProfile)?await compileRuntimeProfile(runtime,initialProfile):runtime.getModel(wantProvider, wantModel));
  if (!model) {
    throw new Error(`模型不可用: ${wantProvider}/${wantModel}（检查 ${config.pi.modelsPath}）`);
  }

  const sessionDir = path.join(config.dataDir, "pi-sessions", `${args.kind}-${args.businessId}${policySessionSuffix(taskPolicy)}`);
  await mkdir(sessionDir, { recursive: true });
  if(args.activity?.taskId)await registerTaskResource(pool,args.activity.taskId,'sessions',sessionDir);
  if(policy){policy.ctx.cwd=args.cwd??sessionDir;policy.ctx.reviewBackground=args.reviewBackground;}
  // Session checkpoints and agent artifacts are independent directories.
  if(args.cwd)await mkdir(args.cwd,{recursive:true,mode:0o755});
  await ensurePlaywrightCliConfig(args.cwd ?? sessionDir);

  const storage=storagePolicy(config.storage);
  const workerResume=args.kind==='worker'&&!!args.activity?.nodeId;
  const coldLarge=workerResume&&await prepareNativeCheckpoint(sessionDir,storage.workerSessionBytes);
  const rotate=workerResume&&(coldLarge||await workerSessionTooLarge(sessionDir,storage.workerSessionBytes));
  const sessionManager = args.freshContext||rotate ? SessionManager.create(args.cwd ?? sessionDir,sessionDir) : SessionManager.continueRecent(args.cwd ?? sessionDir, sessionDir);
  const workflow=findingWorkflow(args.customTools??[],(await pool.query("SELECT value FROM app_settings WHERE key='settings.agent_traffic_binding'")).rows[0]?.value==='true');
  const findingGuide=workflow.guidance;
  const loader = new DefaultResourceLoader({
    cwd: args.cwd ?? sessionDir,
    agentDir: config.pi.agentDir,
    systemPrompt: args.systemPrompt+PRODUCT_IDENTITY_PROMPT+findingGuide+await networkGuidance(args.activity?.taskId)+policyPrompt(taskPolicy)+((args.customTools??[]).some(t=>t.name==='spawn_task')?TASK_CREATION_GUIDANCE:''),
    // Skills are explicitly filtered by agent_visibility and invoked via Skill.
    // Pi directory-wide auto discovery would leak other roles' skill prompts.
    noSkills:true,
  });
  await loader.reload();

  if(taskModel&&initialSelection?.source==='task_chain'){
    const windows=(await pool.query(`SELECT p.context_window_k FROM task_llm_profiles t JOIN llm_profiles p ON p.id=t.profile_id WHERE t.task_id=$1`,[taskModel.taskId])).rows.map(r=>contextWindow(Number(r.context_window_k)));
    if(windows.length)model={...model,contextWindow:Math.min(...windows)};
  }
  const requestedTools=args.customTools??[];
  const customTools=trafficCaptureEnabled()?workflow.tools:workflow.tools.filter(t=>!TRAFFIC_TOOL_NAMES.includes(t.name));
  const employeeCaps=!!policy&&(!args.customToolsOnly||args.employeeCapabilities);
  const searches=employeeCaps?await webSearchTools(pool,policy!.ctx,policy!.gate):[];
  const teamTools=employeeCaps&&policy?.ctx.taskId?await (await import('../domains/tools/assembly.ts')).assembleTools(pool,['read_team_context','send_team_message'],policy.ctx,policy.gate):[];
  const trafficTools=args.customToolsOnly?[]:await sessionTrafficTools(pool,requestedTools);
  const general=!args.customToolsOnly&&policy&&policy.ctx.agentKey!=='goals'
    ?await generalTools(pool,args.cwd??sessionDir,policy.ctx,policy.gate):undefined;

  const interactive=employeeCaps&&policy?await interactiveShellTools(pool,args.cwd??sessionDir,policy.ctx,policy.gate):undefined;
  if(interactive){const bash=general?.tools.find(tool=>tool.name==='Bash');if(bash)bash.description+='\n\n需要【交互输入】的程序（msfconsole / ssh 交互登录 / mysql、psql、python 等 REPL / 密码或 yes/no 提示 / nc 反弹 shell）不要用 Bash（它没有 stdin、会卡住），改用 shell_open 开交互会话（用完 shell_close）。一次性、非交互命令仍用 Bash。';}
  const custom=!args.customToolsOnly&&policy?await customSessionTools(pool,policy.ctx,policy.gate):undefined;
  if(custom?.shellHints.length){const bash=general?.tools.find(tool=>tool.name==='Bash');if(bash)bash.description+='\n\n以下工具已安装在此 bash 环境中，可直接通过 Bash 调用：\n'+custom.shellHints.join('\n');}
  const joinedTools=[...searches,...teamTools,...customTools.filter(tool=>!custom?.deferred.has(tool.name)),...trafficTools,...(general?.tools??[]),...(custom?.tools??[]),...(interactive?.tools??[])];
  const uniqueTools=[...new Map(joinedTools.map(tool=>[tool.name,tool])).values()];

  // Durability precedes effects; only trace readers need a synchronous read model.
  const traceReaders=new Set(['get_worker_output','get_worker_trace','search_all_worker_traces','list_worker_traces','get_task_worker_trace','list_task_worker_traces','search_task_worker_traces']);
  const captureTools=(tools:ToolDefinition[])=>args.activity?tools.map(tool=>({...tool,execute:async(...params:Parameters<ToolDefinition['execute']>)=>pause.run(pauseTaskId,'tool:'+tool.name,params[2]??policy?.ctx.signal,async()=>{
    const started=Date.now();await eventWriter.flush();
    if(traceReaders.has(tool.name))await projectActivity(pool,{runId:sessionId,maxEvents:200});
    const waitMs=Date.now()-started;
    if(waitMs>1000)console.warn('[tool-preflight-slow]',JSON.stringify({taskId:args.activity?.taskId,tool:tool.name,waitMs}));
    const result=await tool.execute(...params);
    if(args.kind==='worker'&&args.activity?.taskId&&args.activity.nodeId&&uniqueTools.some(tool=>tool.name==='read_worker_artifact')&&!['read_worker_artifact','read_worker_handoff'].includes(tool.name)){
      try{return await new ArtifactStore(pool,config.dataDir).externalize(args.activity.taskId,args.activity.nodeId,result,storage.toolInlineBytes);}
      catch{console.warn('[storage] artifact persistence failed; original tool output retained');}
    }
    return result;
  })})):tools;

  const created = await createAgentSession({
    cwd: args.cwd ?? sessionDir,
    noTools: "builtin",
    customTools: captureTools(uniqueTools),
    model,
    // 显式注入本服务的隔离 runtime；否则 sdk 会按默认 ~/.pi/agent 自建一个
    // （旧 Gatyusha 共享目录——glm 走了旧 key、mock 根本不存在，都源于此）。
    modelRuntime: runtime,
    resourceLoader: loader,
    sessionManager,
    settingsManager: SettingsManager.inMemory({
      retry: {
        enabled: !taskModel&&!initialProfile,
        maxRetries: 6,
        baseDelayMs: 500,
        provider: { timeoutMs: 120_000, maxRetries: 3, maxRetryDelayMs: 5_000 },
      },
    }),
  });
  interactive?.attach(created.session);
  // F07 归属（原 WithTaskID/WithWorker 语义）：任务注册表 id 只来自 activity，一次解析。
  let explorationId: number | null = null;
  if (args.activity?.taskId) {
    explorationId = Number((await pool.query("SELECT exploration_id FROM tasks WHERE id=$1", [args.activity.taskId])).rows[0]?.exploration_id) || null;
  }
  const attribution = {
    taskId: args.activity?.taskId ? String(args.activity.taskId) : "",
    worker: args.activity?.worker ?? (args.kind === "chat" ? "" : args.kind),
    explorationId,
  };
  // Read at call completion so a recording toggle takes effect on the next call.
  const recordBodies = async (): Promise<boolean> => {
    const r = await pool.query("SELECT value FROM app_settings WHERE key='settings.llm_record'");
    return String(r.rows[0]?.value) === "true";
  };
  // F02：旁路父键（对话/主 Agent/意图 worker）——从宿主上下文推导，不从 businessId 猜
  const convMatch = args.kind === "chat" ? /^conv-(\d+)$/.exec(args.businessId) : null;
  const sideParent = convMatch ? { conversationId: Number(convMatch[1]) }
    : args.kind === "mainagent" && args.activity?.taskId && attribution.explorationId ? { taskId: Number(args.activity.taskId), explorationId: attribution.explorationId }
    : args.kind === "worker" && args.activity?.taskId && args.activity.nodeId && attribution.explorationId
      ? { taskId: Number(args.activity.taskId), explorationId: attribution.explorationId, intentId: Number(args.activity.nodeId) }
    : undefined;
  const augmentation=sessionAugmentation(args.customTools??[]);
  // The active branch includes Skill invocations preceding a compaction entry.
  // Reading every branch would leak grants from a branch the user abandoned.
  await augmentation?.restore(created.session.sessionManager.getBranch().flatMap(sessionEntryToContextMessages));
  await augmentation?.attach(created.session);

  let completeBudgetRun:()=>void=()=>{};
  const controlled=policy?budgetSession(created.session,async()=>{
    if(args.runBudget)return args.runBudget;
    const key=policy.ctx.agentKey,row=(await pool.query('SELECT max_turns,run_seconds,wrapup_prompt,wrapup_max_turns,task_timeout_wrapup_prompt,task_timeout_wrapup_max_turns FROM agents WHERE key=$1',[key])).rows[0];
    const efficiency=await readEfficiencyOptions(pool,config.efficiency,taskPolicyId),plannerLimit=efficiency.plannerRunSeconds;
    const defaults=promptDefaults.wrapup[key]??promptDefaults.wrapup.custom!;
    const ownSeconds=['goals','mainagent'].includes(key)?0:key==='planner'
      ?plannerLimit?Math.min(Math.max(1,Number(row?.run_seconds)||plannerLimit),plannerLimit):Math.max(0,Number(row?.run_seconds)||0)
      :Math.max(0,Number(row?.run_seconds)||0);
    const clock=args.kind!=='mainagent'&&policy.ctx.taskId&&['worker','planner','modeler','business_logic','counter_planner'].includes(key)?(await pool.query('SELECT deadline_at FROM tasks WHERE id=$1',[policy.ctx.taskId])).rows[0]?.deadline_at:undefined;
    if(key==='modeler'){
      const modeled=modelingRunBudget(clock?new Date(clock).getTime():0,ownSeconds);
      return {maxTurns:Math.max(0,Number(row?.max_turns)||0),runSeconds:modeled.seconds,
        settlement:{prompt:MODELING_SETTLEMENT_PROMPT,maxTurns:Number(row?.wrapup_max_turns)>0?Number(row.wrapup_max_turns):3,runSeconds:modeled.settlementSeconds,
          disabledTools:uniqueTools.filter(t=>!['api_model_submit','api_model_done','api_model_read','Read','Write','LS'].includes(t.name)).map(t=>t.name)}};
    }
    const duration=clampRunSeconds(clock?new Date(clock).getTime():0,taskPolicy.freescope?(key==='planner'?efficiency.plannerRunSeconds:0):ownSeconds);
    const taskPrompt=goTrim(String(row?.task_timeout_wrapup_prompt??''))?String(row.task_timeout_wrapup_prompt):defaults.task_timeout;
    const turns=Number(row?.wrapup_max_turns)>0?Number(row.wrapup_max_turns):defaults.turns;
    const agentTurns=taskPolicy.freescope?0:Math.max(0,Number(row?.max_turns)||0),plannerTurns=key==='planner'?efficiency.plannerMaxTurns:0;
    return {maxTurns:key==='goals'?8:plannerTurns?agentTurns?Math.min(agentTurns,plannerTurns):plannerTurns:agentTurns,runSeconds:duration.seconds,
      ...(key==='goals'?{}:{settlement:{prompt:goTrim(String(row?.wrapup_prompt??''))?String(row.wrapup_prompt):defaults.prompt,
        maxTurns:duration.clamped&&taskPrompt&&Number(row?.task_timeout_wrapup_max_turns)>0?Number(row.task_timeout_wrapup_max_turns):turns,
        ...(duration.clamped&&taskPrompt?{timeoutPrompt:taskPrompt}:{}),disabledTools:key==='worker'?['Bash']:[]}})};
  },()=>!!policy.ctx.signal?.aborted,()=>completeBudgetRun(),()=>pauseTaskId?pause.clock(pauseTaskId):Date.now()):undefined;

  const sessionId = randomUUID();
  let eventCount = 0;
  const dlqPath = path.join(config.dataDir, "events-dlq.jsonl");
  const eventWriter=new EventBatchWriter(backgroundPool(pool),dlqPath);
  bindToolReceiptJournal(pool,async(record)=>{
    await appendEvent(backgroundPool(pool),dlqPath,{business_kind:String(record.businessKind),business_id:String(record.businessId),event_type:'tool_result_recovery',payload:record});
  });
  const projectForDisplay=async()=>{
    if(!args.activity)return;
    try{await projectActivity(pool,{runId:sessionId,maxEvents:1000});}
    catch(error){console.warn('[activity] display deferred',JSON.stringify({sessionId,taskId:args.activity.taskId,error:String(error)}));}
  };
  let ordinal=0;
  let llmFailure:RouterFailure|undefined;
  let modelFailure:string|undefined;
  let modelStopReason:string|undefined;
  const recordCall=async(e:Omit<LlmCallEntry,'sessionId'|'taskId'|'worker'|'explorationId'|'text'|'thinking'|'businessKind'>&{sessionId?:string;taskId?:string;worker?:string;explorationId?:number|null},m:{content?:unknown[]})=>{
    if(!callRecorder)return Promise.resolve();
    let text='',thinking='';
    for(const b of (m.content??[]) as {type:string;text?:string;thinking?:string}[]){
      if(b?.type==='text'&&b.text)text+=b.text;
      if(b?.type==='thinking'&&b.thinking)thinking+=b.thinking;
    }
    const entry:LlmCallEntry={...e,stopReason:normalizedStopReason(e.stopReason,(m as {rawStopReason?:string}).rawStopReason),businessKind:args.kind,sessionId:e.sessionId??args.businessId,taskId:e.taskId??attribution.taskId,worker:e.worker??attribution.worker,explorationId:e.explorationId??attribution.explorationId,text,thinking};
    try{await callRecorder(entry,await recordBodies());}catch(err){console.warn('[llm] call persistence failed',err);}
  };
  // F07：失败行 error 前缀 HTTP 状态码（对照 llmrec.Attempts 的 "HTTP 401 + body" 诊断能力）
  const httpPrefixedError = (msg: string, capture?: { lastStatus(): number }): string => {
    const code = capture?.lastStatus() ?? 0;
    if (code >= 400 && msg && !/^HTTP \d/.test(msg)) return `HTTP ${code}: ${msg}`;
    return msg;
  };
  const recordProfileAttempt:ProfileAttemptRecorder=async(p,m,_context,latencyMs,capture)=>{
    await recordCall({model:m.model||p.model,profileId:Number(p.id),profileName:String(p.name??''),input:Number(m.usage.input)||0,output:Number(m.usage.output)||0,cacheRead:Number(m.usage.cacheRead)||0,cacheWrite:Number(m.usage.cacheWrite)||0,latencyMs,status:['error','aborted','length'].includes(m.stopReason)?'error':'ok',error:httpPrefixedError(m.errorMessage||(m.stopReason==='length'?'模型输出被截断（length）':''),capture),stopReason:m.stopReason??'',performance:capture?.performance.snapshot(),requestBody:capture?.requestBody(),rawRequest:capture?.rawRequest()??'',rawResponse:capture?.rawResponse()??''},m);
  };
  const nativeStream=pauseTaskId?pausableStream(created.session.agent.streamFunction,pause,pauseTaskId,()=>eventWriter.flush()):created.session.agent.streamFunction;
  if(taskModel){created.session.agent.streamFunction=taskStream(nativeStream,taskModel,f=>{llmFailure=f;},async(s,m,context,latencyMs,capture)=>{
    if(s.profile&&s.source!=='task_chain')return; // Inner pool records each real member.
    if(s.profile){await recordProfileAttempt(s.profile,m,context,latencyMs,capture);return;}
    await recordCall({model:m.model,profileId:null,profileName:'',input:Number(m.usage.input)||0,output:Number(m.usage.output)||0,cacheRead:Number(m.usage.cacheRead)||0,cacheWrite:Number(m.usage.cacheWrite)||0,latencyMs,status:['error','aborted','length'].includes(m.stopReason)?'error':'ok',error:m.errorMessage||(m.stopReason==='length'?'模型输出被截断（length）':''),stopReason:m.stopReason??'',performance:capture?.performance.snapshot(),requestBody:capture?.requestBody(),rawRequest:capture?.rawRequest()??'',rawResponse:capture?.rawResponse()??''},m);
  },(s,m,context,options)=>s.source==='task_chain'||!s.profile?nativeStream(m,context,options):profileStream(nativeStream,pool,runtime,async()=>({profile:s.profile,binding:s.source==='agent_binding',allowPool:true}),recordProfileAttempt)(m,context,options));}
  else if(initialProfile){created.session.agent.streamFunction=profileStream(nativeStream,pool,runtime,async()=>{
    const binding=args.profileBinding??!initialProfile.is_default;
    const p=(!binding?appliedGlobalProfile(pool):undefined)??(await pool.query(binding?'SELECT * FROM llm_profiles WHERE id=$1':'SELECT * FROM llm_profiles WHERE is_default=TRUE ORDER BY id LIMIT 1',binding?[initialProfile.id]:[])).rows[0];
    if(!p||!validProfile(p))throw new Error(`LLM profile #${initialProfile.id} is missing or invalid`);
    return {profile:{...p,id:Number(p.id)},binding,allowPool:true};
  },recordProfileAttempt);}
  else created.session.agent.streamFunction=(model,context,options)=>capturedCall(nativeStream,model,context,options,{},async(message,latencyMs,capture)=>{
    await recordCall({model:message.model,profileId:null,profileName:'',input:Number(message.usage.input)||0,output:Number(message.usage.output)||0,cacheRead:Number(message.usage.cacheRead)||0,cacheWrite:Number(message.usage.cacheWrite)||0,latencyMs,status:['error','aborted','length'].includes(message.stopReason)?'error':'ok',error:httpPrefixedError(message.errorMessage||(message.stopReason==='length'?'模型输出被截断（length）':''),capture),stopReason:message.stopReason,performance:capture.performance.snapshot(),requestBody:capture.requestBody(),rawRequest:capture.rawRequest(),rawResponse:capture.rawResponse()},message);
  });
  // F02：最外层包装——每次实际模型调用发布快照（选定的最终模型与上下文）
  if (sideParent && sideCaptureSink) {
    const nativeForSide = created.session.agent.streamFunction;
    const runId = Date.now() * 1000 + (sideRunCounter++ % 1000);
    let sideVersion = 0;
    created.session.agent.streamFunction = ((model: unknown, context: unknown, options?: unknown) => {
      sideVersion += 1;
      try {
        const m = model as { provider?: string; id?: string; contextWindow?: number };
        const c = context as { systemPrompt?: string; messages?: unknown[]; tools?: unknown[] };
        sideCaptureSink?.({
          parent: sideParent, run_id: runId, version: sideVersion, captured_at: new Date().toISOString(),
          model: {
            profile_id: Number(/^profile-(\d+)$/.exec(m.provider ?? "")?.[1] ?? 0),
            name: m.provider ?? "", format: "", model: m.id ?? "",
            identity: createHash("sha256").update(JSON.stringify([m.provider, m.id, m.contextWindow, true])).digest("hex"),
            streaming: true, window_tokens: Number(m.contextWindow) || 0,
          },
          request: { systemPrompt: c.systemPrompt, messages: JSON.parse(JSON.stringify(c.messages ?? [])), tools: JSON.parse(JSON.stringify(c.tools ?? [])) },
        });
      } catch { /* 快照发布失败不阻断主会话 */ }
      return (nativeForSide as (a: unknown, b: unknown, o?: unknown) => unknown)(model, context, options);
    }) as typeof created.session.agent.streamFunction;
  }
  const ownerSignal = policy?.ctx.signal;
  if (ownerSignal) {
    const stream = created.session.agent.streamFunction;
    created.session.agent.streamFunction = (model, context, options) => {
      ownerSignal.throwIfAborted();
      const signal = options?.signal ? AbortSignal.any([ownerSignal, options.signal]) : ownerSignal;
      return stream(model, context, { ...options, signal });
    };
  }
  let budgetEnd:ReturnType<typeof normalizeEvent>|undefined;
  const persistEvent=(eventType:string,payload:ReturnType<typeof normalizeEvent>)=>{
    eventWriter.append({business_kind:args.kind,business_id:args.businessId,event_type:eventType,payload});
  };
  completeBudgetRun=()=>{
    if(!budgetEnd)return;
    const payload={...budgetEnd};budgetEnd=undefined;
    if(args.activity)payload._activity={...args.activity,runId:sessionId,ordinal:ordinal++};
    persistEvent('agent_run_end',payload);
  };
  const unsubscribe = created.session.subscribe((ev) => {
    if(ev.type==='agent_start'){modelFailure=undefined;modelStopReason=undefined;if(policy)policy.ctx.reviewRunId=randomUUID();}
    if(ev.type==='message_end'&&ev.message.role==='assistant'){modelStopReason=ev.message.stopReason;modelFailure=['error','length','aborted'].includes(ev.message.stopReason)?ev.message.errorMessage||`model ${ev.message.stopReason}`:undefined;}
    if(ev.type==='compaction_end'&&ev.errorMessage&&modelFailure)modelFailure=ev.errorMessage;
    eventCount += 1;
    const payload=normalizeEvent(ev);
    // Both native phases remain in the ledger. Only the product projection
    // coalesces completion and keeps usage accumulated across the settlement.
    const budgetActive=controlled?.active;
    if(budgetActive&&ev.type==='agent_end')budgetEnd=payload;
    const project=!(budgetActive&&(ev.type==='agent_end'||(ev.type==='agent_start'&&controlled?.phase==='settlement')));
    if(project&&args.activity&&capturedEvents.has(ev.type))payload._activity={...args.activity,runId:sessionId,ordinal:ordinal++};
    persistEvent(ev.type,payload);
  });
  if(policy)policy.ctx.reviewEntries=(currentToolId)=>{
    const entries:{kind:string;tool?:string;tool_use_id?:string;text:string;is_error?:boolean}[]=[];
    outer:for(const message of created.session.messages as any[]){
      if(message.role==='toolResult'){entries.push({kind:'tool_result',tool:message.toolName,tool_use_id:message.toolCallId,text:(message.content??[]).filter((b:any)=>b.type==='text').map((b:any)=>b.text).join(''),...(message.isError?{is_error:true}:{})});continue;}
      const content=typeof message.content==='string'?[{type:'text',text:message.content}]:message.content??[];
      for(const block of content){
        if(block.type==='toolCall'){if(block.id===currentToolId)break outer;entries.push({kind:'tool_use',tool:block.name,tool_use_id:block.id,text:JSON.stringify(block.arguments)});}
        else if(block.type==='text')entries.push({kind:message.role==='user'?'user':'text',text:block.text});
      }
    }
    return entries;
  };

  await pool.query(
    `INSERT INTO pi_session_map (pi_session_id, business_kind, business_id, work_dir)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (business_kind, business_id)
     DO UPDATE SET pi_session_id = EXCLUDED.pi_session_id, work_dir = EXCLUDED.work_dir`,
    [sessionId, args.kind, args.businessId, sessionDir],
  );

  const nativeSession=controlled?.session??created.session;
  let checkpointAbort=new AbortController();
  const unregister=pauseTaskId?pause.register(pauseTaskId,async prompt=>{await created.session.steer(prompt);}):()=>{};
  const session=pauseTaskId?new Proxy(nativeSession,{get(target,key){
    if(key==='abort')return async()=>{checkpointAbort.abort(new Error('session aborted'));await target.abort();};
    if(key==='prompt')return async(...params:Parameters<AgentSession['prompt']>)=>{if(checkpointAbort.signal.aborted)checkpointAbort=new AbortController();const signal=ownerSignal?AbortSignal.any([ownerSignal,checkpointAbort.signal]):checkpointAbort.signal;await pause.wait(pauseTaskId,signal);await target.prompt(...params);await eventWriter.flush();await pause.wait(pauseTaskId,signal);};
    const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
  }}):nativeSession;
  return {
    get budgetExit(){return controlled?.exit;},
    get llmFailure(){return llmFailure;},
    model,
    get modelFailure(){return modelFailure;},
    get modelStopReason(){return modelStopReason;},
    sessionId,
    sessionDir,
    session,
    eventCount,
    flushEvents: async () => {
      const deadCount=await eventWriter.flush();
      await projectForDisplay();
      return deadCount;
    },
    dispose: async () => {
      unregister();
      controlled?.dispose();
      await interactive?.dispose();
      try {
        await created.session.abort?.();
      } catch {
        /* 已结束的会话 abort 无害 */
      }
      try{await eventWriter.flush();}
      finally{
        unsubscribe();created.session.dispose();
        await general?.dispose();await augmentation?.dispose();
      }
      await projectForDisplay();
    },
  };
}
