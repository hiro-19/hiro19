import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { TaskEngine, TaskService } from "../src/domains/tasks/index.ts";
import { projectActivity } from "../src/domains/activity/projector.ts";
import { TaskChatService } from "../src/domains/tasks/chat.ts";
import { AgentsService, promptDefaults } from "../src/domains/agents/service.ts";
import { AssetsService } from "../src/domains/assets/service.ts";
import { FindingsService } from "../src/domains/findings/service.ts";
import { InterceptService } from "../src/domains/intercept/service.ts";
import { SettingsService } from "../src/domains/settings/service.ts";
import { SettingsConsumers } from "../src/domains/settings/consumers.ts";
import { ActivityService } from "../src/domains/activity/service.ts";
import { StudioService } from "../src/domains/studio/service.ts";
import { TeamMessages } from "../src/domains/studio/messages.ts";
import { strategicRevision } from "../src/domains/strategic/settings.ts";
import { teamPrompt, upgradeTeamDialogue, teamDialogueMarker } from "../src/domains/agents/team-dialogue.ts";
import { createAgentRecord } from "../src/domains/agents/creation.ts";
import { assembleTools } from "../src/domains/tools/assembly.ts";
import { WebSearch, seedWebSearch } from "../src/domains/tools/web-search.ts";
import { createHostedSession, resetPiRuntime } from "../src/pi/session-host.ts";
import { startMockAnthropic } from "./fixtures/mock-anthropic.ts";
async function until(check: () => Promise<boolean>, label: string) {
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.fail(label);
}
async function fixture() {
  const base = loadConfig();
  assert.match(new URL(base.database.dsn).pathname, /test/i);
  const schema = "team_" + process.pid + "_" + Date.now(),
    admin = new Pool({ connectionString: base.database.dsn });
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({ connectionString: base.database.dsn, options: "-c search_path=" + schema });
  await runMigrations(pool);
  const dir = await mkdtemp(path.join(tmpdir(), "gatyusha-team-"));
  await mkdir(path.join(dir, "agent"));
  await writeFile(path.join(dir, "agent/models.json"), '{"providers":{}}');
  const config = {
      ...base,
      dataDir: dir,
      pi: { ...base.pi, agentDir: path.join(dir, "agent"), modelsPath: path.join(dir, "agent/models.json") },
    },
    dlq = path.join(dir, "dlq"),
    agents = new AgentsService(pool, dlq),
    settings = new SettingsService(pool, dlq),
    consumers = new SettingsConsumers(pool, settings, dlq);
  await consumers.load();
  const engine = new TaskEngine(pool, config, {
    agents,
    assets: new AssetsService(pool, dlq),
    findings: new FindingsService(pool, dlq),
    intercept: new InterceptService(pool, dlq),
    settingsConsumers: consumers,
    mcp: null,
  });
  await engine.strategy.seed();
  await engine.team.seed();
  await seedWebSearch(pool);
  await engine.experience.seed();
  return {
    pool,
    dir,
    config,
    agents,
    settings,
    consumers,
    engine,
    close: async () => {
      await engine.shutdown();
      resetPiRuntime();
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE");
      await admin.end();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
test('human handoffs steer the selected active Worker and do not leak another intent inbox',async()=>{
 const f=await fixture();
 try{
  const task=Number((await f.pool.query("INSERT INTO tasks(name,goal,status,paused) VALUES('handoff fixture','fixture','paused',true) RETURNING id")).rows[0].id);
  await f.engine.graph.ensure(task);
  const first=await f.engine.graph.addIntent(task,{summary:'first isolated work'}),second=await f.engine.graph.addIntent(task,{summary:'second isolated work'});
  const ctx={taskId:task,agentKey:'user',workerName:'user',businessKind:'task',businessId:String(task)};
  await f.engine.team.send(ctx,{recipient:'worker',intent_id:second,message:'ONLY_SECOND_INTENT'});
  const injected:string[]=[];
  (f.engine as any).work.set(first,{taskId:task,abort:new AbortController(),skipTools:0,steering:[],session:{session:{steer:async(text:string)=>{injected.push(text);}}}});
  try{
   await f.engine.team.send(ctx,{recipient:'worker',intent_id:first,message:'FIRST_INTENT_CLARIFICATION'});
   await until(async()=>injected.length>0,'active worker received a real steer');
   assert.match(injected[0]!,/FIRST_INTENT_CLARIFICATION/);assert.doesNotMatch(injected[0]!,/ONLY_SECOND_INTENT/);
   assert.equal((await f.engine.team.inbox(task,'worker',second)).some((m:any)=>m.body==='FIRST_INTENT_CLARIFICATION'),false);
  }finally{(f.engine as any).work.delete(first);}
 }finally{await f.close();}
});

test("defaults are six Workers and functional per-employee capabilities, including newly created employees", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.settings.payload()).workers, 6);
    assert.equal(f.consumers.get().workers, 6);
    assert.equal(
      (await f.pool.query("SELECT count(*)::int n FROM agents WHERE NOT web_search OR NOT interactive_shell")).rows[0]
        .n,
      0,
    );
    const made = await f.agents.create({ key: "new_role", name: "new role" });
    assert.ok(made.ok);
    assert.equal(made.agent.web_search, true);
    assert.equal(made.agent.interactive_shell, true);
    const tools = (
      await f.pool.query(
        "SELECT key FROM tools WHERE key IN('web_search','shell_open','shell_send') AND agents @> '[\"new_role\"]'::jsonb",
      )
    ).rows;
    assert.equal(tools.length, 3);
    const before = (await f.pool.query("SELECT key,max_turns,run_seconds,llm_profile_id FROM agents ORDER BY key"))
      .rows;
    await upgradeTeamDialogue(f.pool);
    const prompts = (await f.pool.query("SELECT * FROM agent_prompts ORDER BY id")).rows;
    await upgradeTeamDialogue(f.pool);
    assert.deepEqual((await f.pool.query("SELECT * FROM agent_prompts ORDER BY id")).rows, prompts);
    assert.deepEqual(
      (await f.pool.query("SELECT key,max_turns,run_seconds,llm_profile_id FROM agents ORDER BY key")).rows,
      before,
    );
    assert.ok(teamPrompt("worker", "body").includes(teamDialogueMarker));
  } finally {
    await f.close();
  }
});
test("real team messages are task-owned, bounded, reply-linked and wake only the intended specialist input", async () => {
  const f = await fixture();
  try {
    const id = Number(
      (
        await f.pool.query(
          "INSERT INTO tasks(name,goal,status,paused) VALUES('team fixture','fixture','running',true) RETURNING id",
        )
      ).rows[0].id,
    );
    await f.engine.graph.ensure(id);
    const ctx = { taskId: id, businessKind: "task", businessId: "fixture", agentKey: "business_logic" };
    const before = await strategicRevision(f.pool, id, "counter_planner"),
      same = await strategicRevision(f.pool, id, "business_logic");
    const message = await f.engine.team.send(ctx, {
      recipient: "counter_planner",
      message: "请检查状态前提是否有遗漏",
    });
    assert.equal(message.queued, true);
    assert.notEqual(before, await strategicRevision(f.pool, id, "counter_planner"));
    assert.equal(same, await strategicRevision(f.pool, id, "business_logic"));
    const reply = await f.engine.team.send(
      { ...ctx, agentKey: "counter_planner" },
      { recipient: "business_logic", message: "需要现有观察事实，不能直接认定异常", reply_to: message.id },
    );
    assert.ok(reply.id);
    assert.equal((await f.engine.team.inbox(id, "business_logic")).length, 2);
    const other = Number(
      (await f.pool.query("INSERT INTO tasks(name,goal) VALUES('other','other') RETURNING id")).rows[0].id,
    );
    await f.engine.graph.ensure(other);
    await assert.rejects(
      f.engine.team.send(
        { ...ctx, taskId: other },
        { recipient: "counter_planner", message: "invalid reply", reply_to: message.id },
      ),
      /当前任务/,
    );
    const transcript = await new ActivityService(f.pool).history(id, "team");
    assert.ok((transcript.items as any[]).some((a) => a.worker === "business_logic" && a.summary.includes("交接")));
    assert.equal((await f.pool.query("SELECT paused FROM tasks WHERE id=$1", [id])).rows[0].paused, true);
    const scene = await new StudioService(f.pool).read(id);
    assert.ok(scene?.actors.some((a) => a.source_worker === "business_logic"));
    assert.ok(scene?.actors.some((a) => a.source_worker === "counter_planner"));
  } finally {
    await f.close();
  }
});
test("both employees answer direct mentions under their own identity while paused, with search and real PTY tools", async () => {
  const f = await fixture();
  const mock = await startMockAnthropic(0, {
    tool: (b) => {
      const messages = b.messages as any[],
        used = (name: string) =>
          messages.some(
            (m) => Array.isArray(m.content) && m.content.some((c: any) => c.type === "tool_use" && c.name === name),
          );
      if (!used("read_team_context")) return { name: "read_team_context", input: {} };
      if (!used("shell_open"))
        return { name: "shell_open", input: { command: "printf 'TEAM_PTY_OK\\n'", mode: "dispatch" } };
    },
    text: () => "研判：已读取当前证据，任务仍暂停；已完成本机只读环境核对。",
  });
  const chat = new TaskChatService(f.pool, f.config, f.agents);
  try {
    await f.pool.query(
      "INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default,max_tokens) VALUES('fixture','anthropic','mock-1',$1,'fixture',true,0)",
      ["http://127.0.0.1:" + (mock.server.address() as { port: number }).port],
    );
    const id = Number(
      (
        await f.pool.query(
          "INSERT INTO tasks(name,goal,status,paused,deadline_at) VALUES('paused team chat','fixture','running',true,now()-interval '1 hour') RETURNING id",
        )
      ).rows[0].id,
    );
    await f.engine.graph.ensure(id);
    chat.wire({ isDeleting: () => false }, (taskId, signal, businessId, role = "mainagent") =>
      assembleTools(
        f.pool,
        ["read_team_context", "send_team_message"],
        { businessKind: "task", businessId, agentKey: role, taskId, signal },
        {},
      ),
    );
    const sent = await Promise.all(
      ["business_logic", "counter_planner"].map((role) =>
        chat.send(id, "请基于当前证据给出简短判断，不恢复任务", undefined, [], role),
      ),
    );
    assert.ok(sent.every((r) => r.status === 202));
    await until(async () => !chat.isBusy(id), "both role replies must finish");
    await until(async () => {
      await projectActivity(f.pool);
      return (
        Number(
          (
            await f.pool.query(
              "SELECT count(DISTINCT worker) n FROM activity WHERE worker IN('business_logic','counter_planner') AND kind='result'",
            )
          ).rows[0].n,
        ) === 2
      );
    }, "durable public replies must be projected for both roles");
    for (const role of ["business_logic", "counter_planner"]) {
      const rows = await new ActivityService(f.pool).history(id, "role:" + role);
      assert.ok((rows.items as any[]).some((a) => a.kind === "result" && a.worker === role));
      assert.ok((rows.items as any[]).some((a) => a.tool === "shell_open" && a.kind === "tool_result" && !a.is_error));
    }
    assert.equal((await f.pool.query("SELECT paused FROM tasks WHERE id=$1", [id])).rows[0].paused, true);
    assert.equal(
      (await f.pool.query("SELECT count(*)::int n FROM exploration_nodes WHERE task_id=$1 AND kind='intent'", [id]))
        .rows[0].n,
      0,
    );
    assert.ok(
      mock.state.calls.every(
        (c) =>
          (c.body as any).tools.some((t: any) => t.name === "web_search") &&
          (c.body as any).tools.some((t: any) => t.name === "shell_open"),
      ),
    );
  } finally {
    await chat.shutdown();
    mock.server.closeAllConnections();
    await new Promise<void>((r) => mock.server.close(() => r()));
    await f.close();
  }
});
test("ordinary task actually admits six concurrent Workers and pause drains them", async () => {
  const f = await fixture();
  let release!: () => void;
  const barrier = new Promise<void>((r) => (release = r)),
    mock = await startMockAnthropic(0, { responseBarrier: barrier });
  try {
    await f.pool.query(
      "INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default,max_tokens) VALUES('fixture','anthropic','mock-1',$1,'fixture',true,0)",
      ["http://127.0.0.1:" + (mock.server.address() as { port: number }).port],
    );
    const tasks = new TaskService(f.pool, path.join(f.dir, "dlq"), (id) => void f.engine.launch(id)),
      made = await tasks.create({ name: "six ordinary Workers", goal: "fixture only", queued: true });
    assert.ok(made.ok);
    const id = Number(made.task.id);
    await f.engine.graph.addGoal(id, { text: "open fixture goal" });
    for (let i = 0; i < 6; i++)
      await f.engine.graph.addIntent(id, { summary: "independent controlled fixture " + i, test_key: "fixture-" + i });
    await f.pool.query("UPDATE tasks SET status='running',queued=false WHERE id=$1", [id]);
    await f.engine.launch(id);
    await until(
      async () =>
        Number(
          (
            await f.pool.query(
              "SELECT count(*) n FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='running'",
              [id],
            )
          ).rows[0].n,
        ) === 6,
      "six Workers must really claim six directions",
    );
    await f.pool.query("UPDATE tasks SET paused=true WHERE id=$1", [id]);
    f.engine.pause(id);
    await until(
      async () =>
        !(
          await f.pool.query("SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='running'", [
            id,
          ])
        ).rowCount,
      "all six workers must drain",
    );
    console.log("TEAM_SIX_WORKERS_RECEIPT", JSON.stringify({ concurrent_claims: 6, paused: true }));
  } finally {
    release();
    mock.server.closeAllConnections();
    await new Promise<void>((r) => mock.server.close(() => r()));
    await f.close();
  }
});
test("search executes configured Python without a shell and honors live employee/global toggles", async () => {
  const f = await fixture();
  try {
    const python = path.join(f.dir, "python-fixture");
    await writeFile(
      python,
      '#!/usr/bin/env node\nconsole.log(JSON.stringify([{title:"official fixture",href:"https://example.org/docs",body:"public reference"}]))\n',
      { mode: 0o755 },
    );
    await f.settings.apply({ python_interpreter: python });
    const search = new WebSearch(f.pool),
      ctx = { businessKind: "task", businessId: "fixture", agentKey: "business_logic" };
    const result = await search.run(ctx, { query: "fixture documentation", limit: 2 });
    assert.equal(result.results[0]?.url, "https://example.org/docs");
    await f.pool.query("UPDATE agents SET web_search=false WHERE key='business_logic'");
    await assert.rejects(search.run(ctx, { query: "fixture" }), /关闭/);
  } finally {
    await f.close();
  }
});
