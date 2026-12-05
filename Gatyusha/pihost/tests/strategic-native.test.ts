import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { AgentsService } from "../src/domains/agents/service.ts";
import { AssetsService } from "../src/domains/assets/service.ts";
import { FindingsService } from "../src/domains/findings/service.ts";
import { InterceptService } from "../src/domains/intercept/service.ts";
import { TaskEngine, TaskService } from "../src/domains/tasks/index.ts";
import { startMockAnthropic } from "./fixtures/mock-anthropic.ts";
import { strategicDefaults } from "../src/domains/strategic/settings.ts";
import { studioLiveActors } from "../src/domains/studio/runtime.ts";
import { resetPiRuntime } from "../src/pi/session-host.ts";
async function until(check: () => Promise<boolean>, label: string) {
  const end = Date.now() + 60000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(label);
}
test("native task runs two independent specialists through the existing shared Worker pool and real loopback requests", async () => {
  const base = loadConfig();
  assert.match(new URL(base.database.dsn).pathname, /test/i);
  const schema = "strategy_native_" + process.pid + "_" + Date.now(),
    admin = new Pool({ connectionString: base.database.dsn });
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({ connectionString: base.database.dsn, options: "-c search_path=" + schema });
  await runMigrations(pool);
  const dir = await mkdtemp(path.join(tmpdir(), "gatyusha-strategy-native-"));
  await mkdir(path.join(dir, "agent"));
  await writeFile(path.join(dir, "agent/models.json"), '{"providers":{}}');
  const config = {
    ...base,
    dataDir: dir,
    pi: { ...base.pi, agentDir: path.join(dir, "agent"), modelsPath: path.join(dir, "agent/models.json") },
  };
  let requests = 0,
    systemId = 0,
    scenarioId = 0;
  const target = createServer((_req, res) => {
    requests++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ fixture: "isolated", ownership: "account-a" }));
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const targetUrl = "http://127.0.0.1:" + (target.address() as { port: number }).port;
  const mock = await startMockAnthropic(0, {
    tool: (body) => {
      const b = body as any,
        names = new Set((b.tools ?? []).map((t: any) => t.name)),
        used = (name: string) =>
          b.messages.some(
            (m: any) =>
              Array.isArray(m.content) && m.content.some((c: any) => c.type === "tool_use" && c.name === name),
          );
      const results = b.messages
        .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
        .filter((c: any) => c.type === "tool_result")
        .map((c: any) => JSON.stringify(c.content))
        .join(" ");
      if (names.has("strategy_context")) {
        const business = names.has("save_logic_scenario"),
          role = business ? "business" : "counter";
        if (!used("strategy_context")) return { name: "strategy_context", input: { compare_main: false } };
        if (!business && !used("record_strategy_review"))
          return {
            name: "record_strategy_review",
            input: {
              phase: "independent",
              summary: "independent account comparison",
              hypotheses: ["ownership boundary"],
              refutation_signals: ["same authorized identity only"],
            },
          };
        if (business && !used("save_logic_scenario"))
          return {
            name: "save_logic_scenario",
            input: {
              system_id: systemId,
              scenario_key: "fixture-ownership",
              title: "ownership boundary",
              hypothesis: "identity context may change ownership",
              invariant: "ownership stays account-a",
              actors: ["account-a", "account-b"],
              steps: ["read one controlled response"],
              state: "hypothesis",
            },
          };
        if (!used("add_intent"))
          return {
            name: "add_intent",
            input: {
              summary: "native " + role + " fixture",
              validation_contract: {
                surface: targetUrl,
                action: business ? "read ownership" : "read alternate context",
                invariant: "ownership stays account-a",
                identity_context: role,
              },
              business_system_id: business ? systemId : undefined,
              scenario_id: business ? scenarioId : undefined,
              branch_key: role,
              hypothesis: "controlled ownership comparison",
              stop_condition: "one loopback response",
            },
          };
        if (!business && used("add_intent") && !results.includes("current step handed"))
          return {
            name: "record_strategy_review",
            input: { phase: "final", summary: "current step handed to existing workers" },
          };
        if (business && !used("record_strategy_review"))
          return {
            name: "record_strategy_review",
            input: {
              phase: "final",
              summary: "current step handed to existing workers",
              revisit_conditions: ["new observed fixture response"],
            },
          };
      } else if (names.has("record_fact")) {
        if (!used("http_request")) return { name: "http_request", input: { url: targetUrl, method: "GET" } };
        if (!used("record_fact") && results.includes("isolated"))
          return {
            name: "record_fact",
            input: {
              summary: "native loopback observation",
              detail: "independent ownership fixture response",
              confidence: "observed",
              evidence: results.slice(-3000),
            },
          };
      }
    },
  });
  const dlq = path.join(dir, "dlq"),
    engine = new TaskEngine(pool, config, {
      agents: new AgentsService(pool, dlq),
      assets: new AssetsService(pool, dlq),
      findings: new FindingsService(pool, dlq),
      intercept: new InterceptService(pool, dlq),
      settingsConsumers: {
        get: () => ({ workers: 3, taskConcurrencyEnabled: false, taskConcurrencyLimit: 3, trafficCapture: false }),
        getRebuildCount: () => 0,
      },
      mcp: null,
    });
  const tasks = new TaskService(pool, dlq, (id) => void engine.launch(id));
  let taskId = 0;
  const poll = setInterval(() => {
    void pool
      .query("SELECT id FROM business_logic_scenarios WHERE scenario_key='fixture-ownership' LIMIT 1")
      .then((r) => {
        scenarioId = Number(r.rows[0]?.id) || 0;
      })
      .catch(() => {});
  }, 20);
  try {
    await engine.strategy.seed();
    await engine.adaptive.seed();
    await engine.experience.seed();
    await pool.query("UPDATE strategic_settings SET config=$1", [
      JSON.stringify({ ...strategicDefaults, max_rounds: 1 }),
    ]);
    await pool.query(
      "INSERT INTO llm_profiles(name,format,model,base_url,api_key,is_default,max_tokens) VALUES('fixture','anthropic','mock-1',$1,'fixture',true,0)",
      ["http://127.0.0.1:" + (mock.server.address() as { port: number }).port],
    );
    const made = await tasks.create({
      name: "isolated independent planning",
      goal: "read local fixture",
      queued: true,
    });
    assert.ok(made.ok);
    taskId = Number(made.task.id);
    systemId = Number(
      (
        await pool.query("INSERT INTO business_systems(name,target) VALUES('native local fixture',$1) RETURNING id", [
          targetUrl,
        ])
      ).rows[0].id,
    );
    await pool.query("INSERT INTO task_business_models(task_id,system_id) VALUES($1,$2)", [taskId, systemId]);
    await pool.query(
      "UPDATE tasks SET status='running',queued=false,deadline_at=now()+interval '3 minutes' WHERE id=$1",
      [taskId],
    );
    await engine.launch(taskId);
    await until(
      async () =>
        Number(
          (
            await pool.query(
              "SELECT count(*) n FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='done' AND payload->>'authored_by' IN('business_logic','counter_planner')",
              [taskId],
            )
          ).rows[0].n,
        ) === 2,
      "both specialists must enqueue and existing Workers execute",
    );
    assert.ok(requests >= 2, "real local requests required");
    await until(
      async () =>
        (await pool.query("SELECT score_updated_at FROM task_strategy_state WHERE task_id=$1", [taskId])).rows[0]
          ?.score_updated_at,
      "score history must persist",
    );
    const roles = (await engine.strategy.state(taskId)).roles;
    assert.equal(roles.length, 2);
    assert.ok(roles.every((r) => r.rounds === 1));
    const work = (
      await pool.query(
        "SELECT DISTINCT claimed_by FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND claimed_by IS NOT NULL",
        [taskId],
      )
    ).rows;
    assert.ok(work.every((r) => /^worker-task\d+-[123]$/.test(r.claimed_by)));
    const contextCalls = mock.state.calls.filter((c) =>
      (c.body as any)?.tools?.some((t: any) => t.name === "strategy_context"),
    );
    assert.ok(contextCalls.length >= 4);
    assert.ok(
      contextCalls.every(
        (c) => !(c.body as any).tools.some((t: any) => ["Bash", "http_request", "prove_goal"].includes(t.name)),
      ),
    );
    const goal = Number(
        (await pool.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='goal' LIMIT 1", [taskId]))
          .rows[0].id,
      ),
      fact = Number(
        (
          await pool.query(
            "SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND state='confirmed' LIMIT 1",
            [taskId],
          )
        ).rows[0].id,
      );
    await engine.graph.proveGoal(taskId, goal, fact);
    await until(
      async () => (await pool.query("SELECT status FROM tasks WHERE id=$1", [taskId])).rows[0].status === "done",
      "ordinary completion must drain specialist reviews",
    );
    assert.ok((await pool.query("SELECT 1 FROM task_reports WHERE task_id=$1", [taskId])).rowCount, "report retained");
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hanging = await startMockAnthropic(0, { responseBarrier: barrier });
    try {
      await pool.query("UPDATE llm_profiles SET base_url=$1", [
        "http://127.0.0.1:" + (hanging.server.address() as { port: number }).port,
      ]);
      const paused = await tasks.create({
        name: "pause lifecycle fixture",
        goal: "pause all producers and workers",
        queued: true,
      });
      assert.ok(paused.ok);
      const pauseId = Number(paused.task.id);
      await engine.graph.addGoal(pauseId, { text: "retain open goal" });
      await engine.graph.addIntent(pauseId, { summary: "pending read fixture" });
      await pool.query("UPDATE tasks SET status='running',queued=false WHERE id=$1", [pauseId]);
      await engine.launch(pauseId);
      await until(
        async () =>
          Number(
            (
              await pool.query("SELECT count(*) n FROM task_planning_roles WHERE task_id=$1 AND state='running'", [
                pauseId,
              ])
            ).rows[0].n,
          ) === 2 && hanging.state.calls.length >= 2,
        "both independent producers must really be in flight",
      );
      await pool.query("UPDATE tasks SET paused=true WHERE id=$1", [pauseId]);
      engine.pause(pauseId);
      await until(
        async () =>
          !(await pool.query("SELECT 1 FROM task_planning_roles WHERE task_id=$1 AND state='running'", [pauseId]))
            .rowCount && !studioLiveActors([pauseId]).length,
        "pause must drain hosted sessions and round leases",
      );
      assert.equal((await pool.query("SELECT paused FROM tasks WHERE id=$1", [pauseId])).rows[0].paused, true);
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int n FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='running'",
            [pauseId],
          )
        ).rows[0].n,
        0,
      );
    } finally {
      release();
      hanging.server.closeAllConnections();
      await new Promise<void>((r) => hanging.server.close(() => r()));
    }
  } finally {
    clearInterval(poll);
    await engine.shutdown();
    resetPiRuntime();
    mock.server.closeAllConnections();
    await new Promise<void>((r) => mock.server.close(() => r()));
    target.closeAllConnections();
    await new Promise<void>((r) => target.close(() => r()));
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});
