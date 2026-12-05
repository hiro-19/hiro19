/** Gatyusha replanning: initial planner creates intent; worker writes fact;
 * subsequent planner proves the goal from that fact. Both rounds execute
 * real Pi tools, not planner text parsed by the host. */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import {tmpdir} from 'node:os';
import path from 'node:path';
import type {Server} from 'node:http';
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { AgentsService } from "../src/domains/agents/service.ts";
import { AssetsService } from "../src/domains/assets/service.ts";
import { FindingsService } from "../src/domains/findings/service.ts";
import { InterceptService } from "../src/domains/intercept/service.ts";
import { TaskService, TaskEngine } from "../src/domains/tasks/index.ts";
import { resetPiRuntime } from "../src/pi/session-host.ts";
import { startMockAnthropic } from "./fixtures/mock-anthropic.ts";
import { LlmService } from "../src/domains/llm/service.ts";

const base=loadConfig();assert.match(new URL(base.database.dsn).pathname,/test/i);
const TMP=await mkdtemp(path.join(tmpdir(),'gatyusha-planner-round-')),schema='planner_round_'+process.pid+'_'+Date.now();
await mkdir(path.join(TMP,'agent'));await writeFile(path.join(TMP,'agent/models.json'),'{"providers":{}}');
const config={...base,dataDir:TMP,pi:{...base.pi,agentDir:path.join(TMP,'agent'),modelsPath:path.join(TMP,'agent/models.json')}};
const admin=new Pool({connectionString:config.database.dsn});await admin.query('CREATE SCHEMA '+schema);
const pool = new Pool({ connectionString: config.database.dsn,options:'-c search_path='+schema });
await runMigrations(pool);

const dlq=path.join(TMP,'dlq.jsonl'),agents=new AgentsService(pool,dlq);
const engine = new TaskEngine(pool, config, { agents, assets: new AssetsService(pool,dlq), findings: new FindingsService(pool,dlq), intercept: new InterceptService(pool,dlq), settingsConsumers: null, mcp: null });
await engine.adaptive.seed();
const tasks = new TaskService(pool,dlq,()=>{}),servers:Server[]=[];

after(async()=>{
 await engine.shutdown();await resetPiRuntime();
 for(const server of servers){server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
 await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(TMP,{recursive:true,force:true});
});

async function waitFor(cond: () => Promise<boolean>, ms = 90_000): Promise<boolean> {
  const d = Date.now() + ms;
  while (Date.now() < d) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 400)); }
  return false;
}

test("F03 去抖联动：意图完成→事实→补充规划→目标证明", async () => {
  const { server: plannerMock,state } = await startMockAnthropic(0, { marker: "PLAN",graphWorkflow:true });servers.push(plannerMock);
  const llm = new LlmService(pool,dlq, config.pi.modelsPath);
  const c = await llm.createProfile({ name: "planner-round", model: "mock-1", format: "anthropic", base_url: "http://127.0.0.1:"+(plannerMock.address() as {port:number}).port, api_key: "mk" });
  await llm.activate(c.profile!.id as number); await llm.compileToPiRuntime(); resetPiRuntime();

  const t = await tasks.create({name:'去抖联动测试',goal: "去抖联动测试", queued: true });
  const taskId = Number((t as { task: { id: number } }).task.id);
  await pool.query("UPDATE tasks SET queued=false,modeling_initialized=true WHERE id=$1",[taskId]);await engine.launch(taskId);

  const done = await waitFor(async () => (await tasks.get(taskId))?.status === "done");
  assert.ok(done, "任务完成");
  await engine.drain(taskId);

  // The proof round records met; a fresh round must review the original request.
  const events = (await pool.query(
    "SELECT event_type, count(*)::int AS n FROM business_events WHERE business_kind='task' AND business_id=$1 GROUP BY 1",
    [String(taskId)],
  )).rows as { event_type: string; n: number }[];
  const byType = Object.fromEntries(events.map((e) => [e.event_type, e.n]));
  assert.equal(byType.planner_done,3,"下发、证明与最终复审分别完成，不能在证明轮跳过复审");
  const rounds=state.calls.filter(call=>{
    const body=call.body as any,last=body.messages?.at(-1);
    return body.tools?.some((t:any)=>t.name==='prove_goal')&&!last?.content?.some((c:any)=>c.type==='tool_result');
  });
  assert.equal(rounds.length,3,"三轮真实模型请求：下发方向、证明目标、对照原始请求复审");
  assert.equal(byType.task_done,1,"目标达成终态事件只有一次");
  assert.ok((byType.intent_done ?? 0) >= 1, "意图完成");
  assert.equal((await pool.query("SELECT count(*)::int n FROM tool_calls WHERE business_id LIKE $1 AND tool_key='finish_intent' AND NOT is_error",[`task-${taskId}%`])).rows[0].n,1,'Worker completion requires one explicit acceptance submission');
  assert.equal((await pool.query("SELECT count(*)::int n FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running')",[taskId])).rows[0].n,0,"终态没有继续委派的意图");
  console.log("  events:", JSON.stringify(byType));
  assert.equal(Number((await pool.query("SELECT count(*) AS n FROM exploration_edges e JOIN tasks t ON t.exploration_id=e.exploration_id WHERE t.id=$1 AND e.rel='proves'",[taskId])).rows[0].n),1,"第二轮必须实际通过 prove_goal 建立证据边");
});
