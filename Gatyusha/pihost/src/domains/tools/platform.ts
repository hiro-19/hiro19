import {registerCurrentTaskControls} from '../tasks/current-task-controls.ts';
import {registerTaskOrchestration} from './task-orchestration.ts';
import {registerPlatformManagement,PLATFORM_MANAGEMENT} from './platform-management.ts';
import path from 'node:path';
import {registerFindingReadTools} from '../findings/tools.ts';
import {MODELING_REQUEST_TOOLS} from '../modeling/tools.ts';
import {augmentSession,bindAugmentation} from '../mcp/session.ts';
/**
 * F02 对话平台工具集。
 * + platformTools（建改 skill / MCP，给 Auto 用）+ pentest 独立渗透工具
 * （toolcatalog seedPentestDefaultBindings：list/insert_assets + report_finding + list_findings）。
 *
 * 执行统一走 B06 门（runTool：可见性→校验→拦截→审批→执行→审计），
 * http_request 与引擎 worker 共享工具门及流量代理路径。
 */
import type { Pool } from "pg";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerTool, runTool, type InterceptRule, type ToolContext } from "./gate.ts";
import { registerBusinessTools, type BusinessToolDeps } from "./business.ts";
import {assembleTools} from './assembly.ts';
import {GRAPH_TOOLS} from '../exploration/tools.ts';
import {ExplorationService} from '../exploration/service.ts';
import type {McpService} from '../mcp/service.ts';
import type {SkillsService} from '../skills/service.ts';
import {registerAssetTools,ASSET_TOOLS} from '../assets/tools.ts';
import {POC_TOOLS} from '../pocs/tools.ts';
import {FINGERPRINT_TOOLS} from '../fingerprints/tools.ts';
import {WORK_CONTROLS} from '../tasks/work-tools.ts';
import {registerTraceTools,TRACE_TOOLS} from '../activity/tools.ts';

export interface PlatformDeps {
  trafficFlow?:BusinessToolDeps['trafficFlow'];
  reverseProxies?:BusinessToolDeps['reverseProxies'];
  pocs?:import('../pocs/service.ts').PocService;
  fingerprints?:import('../fingerprints/service.ts').FingerprintService;
  modeling?:BusinessToolDeps['modeling'];
  graph?: ExplorationService;
  taskOperation?(id:number):(()=>void)|null;
  taskRuntimeState?(id:number):Promise<{started:boolean;paused:boolean;ready:boolean}>;
  pool: Pool;
  dlqPath?:string;
  /** TaskService.create（!queued 时 onLaunch 自动起引擎，与 HTTP POST /api/tasks 同链路） */
  tasks: {
    create(input: Record<string, unknown>,client?:import('pg').PoolClient,requestSource?:import('../tasks/service.ts').TaskRequestSource): Promise<{ ok: boolean; task?: Record<string, unknown>; status?: number; error?: string }>;
    list(filter?: { status?: string; archived?: boolean | null }): Promise<Record<string, unknown>[]>;
    control(id: number, action: string): Promise<{ ok: boolean; status: number; error?: string }>;
  };
  findings: BusinessToolDeps['findings'] & {
    list(filter?: { task?: number; severity?: string; status?: string; q?: string }): Promise<Record<string, unknown>[]>;
    create(input: Record<string, unknown>): Promise<{ ok: boolean; finding?: Record<string, unknown>; status?: number; error?: string }>;
  };
  assets: BusinessToolDeps['assets'] & {
    list(filter?: Record<string, unknown>): Promise<Record<string, unknown>[]>;
    batchUpsert(inputs: { type: string; value: string }[], opts?: { viaAgent?: boolean }): Promise<{ inserted: number; blocked: number; errors: string[] }>;
  };
  skills: SkillsService;
  mcp: McpService;
  intercept: {
    gateRules(): Promise<InterceptRule[]>;
    requestApproval(toolCallId: number, reason?: string, timeoutMs?: number, timeoutAction?: "deny" | "allow", signal?: AbortSignal): Promise<"approved" | "denied" | "timeout" | "timeout-allow">;
  };
  /** G06：LLM 裁决兜底（main.ts 注入 runJudge；缺省=未启用，维持放行） */
  runJudge?(toolKey: string, params: Record<string, unknown>,context:ToolContext): Promise<import('./judge.ts').JudgeOutcome | null>;
}

/** 幂等注册全部平台工具到 B06 门（进程内 registry）。 */
export function registerPlatformTools(deps: PlatformDeps): void {
  registerFindingReadTools(deps.pool);
  const reg = (t: Parameters<typeof registerTool>[0]) => {
    registerTool(t);
  };

  registerTaskOrchestration(deps);
  registerCurrentTaskControls(deps);

  registerPlatformManagement(deps.pool,deps.skills,deps.mcp,deps.dlqPath??path.join('/tmp','gatyusha-platform-dlq.jsonl'));

  // ── pentest 独立渗透工具（对照 seedPentestDefaultBindings）──


  // G04：insert_assets / report_finding 与任务 worker 共享同一份 ctx 驱动注册
  //（handler 从 ToolContext.taskId 解析归属；对话场景 task_id 为空）。幂等。
  registerBusinessTools({ trafficFlow:deps.trafficFlow,reverseProxies:deps.reverseProxies, assets: deps.assets, findings: deps.findings,modeling:deps.modeling,fingerprints:deps.fingerprints });
  registerAssetTools(deps.pool);
  registerTraceTools(deps.pool);
}

/** auto 角色可见的平台编排 + 管理工具键。 */
const AUTO_TOOLS = [
  "list_tasks", "list_llm_profiles", "spawn_task", "pause_task", "get_task_graph",
  "list_task_findings", "get_task_node_detail", "add_task_hint", "get_task_worker_trace",
  ...PLATFORM_MANAGEMENT.map(t=>t.key),"list_task_worker_traces","search_task_worker_traces",
];
/** pentest 独立渗透角色的工具键。 */
const PENTEST_TOOLS = ["list_assets", "insert_assets", "list_findings", "report_finding","list_companies"];

const TOOL_DESC: Record<string, string> = {
  list_tasks: "看全局任务列表",
  list_llm_profiles: "列出可用的 LLM 配置（给 spawn_task 选模型用）",
  spawn_task: "创建并启动一个渗透测试子任务（授权范围内）",
  pause_task: "暂停一个运行中的任务",
  get_task_graph: "读取某任务的探索图节点（进展/意图/漏洞）",
  list_task_findings: "列出某任务已登记的漏洞",
  add_task_hint: "给任务注入高优先级提示",
  get_task_worker_trace: "回看某任务/意图的执行事件流",
  create_skill: "创建 skill",
  update_skill_file: "写入 skill 文件",
  create_mcp: "登记 MCP 服务器",
  list_assets: "查看已登记资产",
  insert_assets: "资产入库（JSON 数组字符串）",
  list_findings: "查看已上报漏洞",
  report_finding: "上报已验证漏洞（含证据）",
};

/**
 * 装配某 agent 的对话工具（Pi customTools）。每个 execute 经 B06 门执行。
 * http_request 为 pentest 直连探测工具（与 worker 一致）。
 */
/** G13：任务主 Agent 的编排面工具（对照 mainagent：读图/发现/轨迹 + 提示/暂停） */
const MAINAGENT_TOOLS = [
  "get_task_graph", "list_task_findings", "get_task_node_detail", "add_task_hint", "get_task_worker_trace",
  "pause_task", "list_tasks", "pause_current_task", "stop_current_task",
];

export async function chatToolsFor(agentKey: string, ctx: ToolContext, deps: PlatformDeps): Promise<ToolDefinition[]> {
  const keys = agentKey === "auto" ? AUTO_TOOLS : agentKey === "pentest" ? PENTEST_TOOLS : agentKey === "mainagent" ? MAINAGENT_TOOLS : agentKey==='retester'?['get_finding_retest_context','record_finding_retest_result']:[];
  const rules = await deps.intercept.gateRules().catch(() => [] as InterceptRule[]);
  // G06：对话工具同样接 judge 兜底与规则超时
  const gateOpts = {
    rules, getRules:()=>deps.intercept.gateRules(),
    requestApproval: (tcid: number, reason?: string, timeoutMs?: number, timeoutAction?: "deny" | "allow", signal?: AbortSignal) =>
      deps.intercept.requestApproval(tcid, reason, timeoutMs, timeoutAction, signal),
    judge: (toolKey: string, params: Record<string, unknown>,context:ToolContext) => deps.runJudge ? deps.runJudge(toolKey, params,context) : Promise.resolve(null),
  };
  const defaults=agentKey==='mainagent' ? [...keys,...GRAPH_TOOLS.mainagent,...ASSET_TOOLS.mainagent,...WORK_CONTROLS,...TRACE_TOOLS.mainagent,'list_findings','insert_assets','report_finding'] : agentKey==='pentest' ? [...keys,'http_request'] : keys;
  const specialist=['business_logic','counter_planner'].includes(agentKey);
  const configured=(await deps.pool.query('SELECT key FROM tools WHERE enabled=TRUE AND agents @> $1::jsonb ORDER BY key',[JSON.stringify([agentKey])])).rows.map(r=>String(r.key));
  const modelingKeys=['auto','pentest','mainagent'].includes(agentKey)?MODELING_REQUEST_TOOLS:[];
  const fingerprintKeys=ctx.taskId&&['planner','worker','pentest','mainagent'].includes(agentKey)?FINGERPRINT_TOOLS:[];
  const boundKeys=specialist?['read_team_context','send_team_message','search_experience','list_facts','node_detail','list_business_models','api_model_read']:[...new Set([...defaults,...configured,...modelingKeys,...fingerprintKeys,...(ctx.taskId?POC_TOOLS:[])])];
  const base=await assembleTools(deps.pool,boundKeys,ctx,gateOpts);
  const augmentation=await augmentSession(deps.pool,deps.mcp,deps.skills,ctx,gateOpts);
  return bindAugmentation([...base,...augmentation.tools],augmentation);
}
