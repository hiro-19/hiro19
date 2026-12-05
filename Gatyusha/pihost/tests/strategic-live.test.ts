import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { AgentsService } from "../src/domains/agents/service.ts";
import { AssetsService } from "../src/domains/assets/service.ts";
import { FindingsService } from "../src/domains/findings/service.ts";
import { InterceptService } from "../src/domains/intercept/service.ts";
import { TaskEngine } from "../src/domains/tasks/engine.ts";
import { assembleTools } from "../src/domains/tools/assembly.ts";
import { createHostedSession, resetPiRuntime } from "../src/pi/session-host.ts";
import { STRATEGY_TOOLS } from "../src/domains/strategic/service.ts";
import { strategicDefaults, specialistRoles } from "../src/domains/strategic/settings.ts";
import { claimNextIntent } from "../src/domains/tasks/host.ts";
import { finishStrategyDispatch } from "../src/domains/strategic/scheduling.ts";
// Explicit opt-in, configured model; all task/session/evidence writes are isolated.
test("configured model produces independent scenario plans and existing Workers return real local evidence", {
  skip: process.env.GATYUSHA_STRATEGY_LIVE !== "1",
  timeout: 540000,
}, async () => {
  const base = loadConfig();
  assert.match(new URL(base.database.dsn).pathname, /test/i);
  const deployment = JSON.parse(
    await readFile(process.env.GATYUSHA_STRATEGY_LIVE_CONFIG ?? "/srv/gatyusha/pi-target/config.json", "utf8"),
  );
  const production = new Pool({ connectionString: deployment.database.dsn });
  let real: Record<string, any>;
  try {
    real = (await production.query("SELECT * FROM llm_profiles WHERE is_default ORDER BY id LIMIT 1")).rows[0];
  } finally {
    await production.end();
  }
  assert.ok(real?.api_key);
  const schema = "strategy_live_" + process.pid + "_" + Date.now(),
    admin = new Pool({ connectionString: base.database.dsn });
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({ connectionString: base.database.dsn, options: "-c search_path=" + schema });
  await runMigrations(pool);
  const dir = await mkdtemp(path.join(tmpdir(), "gatyusha-strategy-live-"));
  await mkdir(path.join(dir, "agent"));
  await writeFile(path.join(dir, "agent/models.json"), '{"providers":{}}');
  const config = {
      ...base,
      dataDir: dir,
      pi: { ...base.pi, agentDir: path.join(dir, "agent"), modelsPath: path.join(dir, "agent/models.json") },
    },
    dlq = path.join(dir, "dlq");
  const engine = new TaskEngine(pool, config, {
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
  let requests = 0;
  const target = createServer((req, res) => {
    requests++;
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        fixture_only: true,
        order_id: 100,
        owner: "alice",
        viewer: new URL(req.url!, "http://fixture").searchParams.get("viewer") || "alice",
        state: "cancelled",
        payment_allowed: false,
      }),
    );
  });
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  const origin = "http://127.0.0.1:" + (target.address() as { port: number }).port;
  const receipts: Record<string, unknown>[] = [];
  try {
    const columns = (
      await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='llm_profiles'",
        [schema],
      )
    ).rows.map((r) => r.column_name);
    const keys = columns.filter(
      (k) => !["id", "name", "is_default", "created_at", "updated_at"].includes(k) && real[k] !== undefined,
    );
    await pool.query(
      "INSERT INTO llm_profiles(name,is_default," +
        keys.join(",") +
        ") VALUES($1,true," +
        keys.map((_, i) => "$" + (i + 2)).join(",") +
        ")",
      ["isolated strategy live", ...keys.map((k) => real[k])],
    );
    await engine.strategy.seed();
    await engine.adaptive.seed();
    await engine.experience.seed();
    await pool.query("UPDATE strategic_settings SET config=$1", [
      JSON.stringify({ ...strategicDefaults, round_seconds: 180, max_rounds: 1 }),
    ]);
    await pool.query(
      "UPDATE agents SET run_seconds=170,max_turns=10 WHERE key IN('business_logic','counter_planner','worker')",
    );
    const taskId = Number(
      (
        await pool.query(
          "INSERT INTO tasks(name,goal,description,status,deadline_at) VALUES('isolated real-model strategy validation',$1,$2,'running',now()+interval '8 minutes') RETURNING id",
          [
            "只检查隔离本机 fixture 订单业务的身份边界与取消后支付状态，记录实际正反证据。",
            origin +
              " 是唯一授权目标；仅 GET /api/orders/100?viewer=alice|bob，最多4个请求/意图，不扫描其他地址。只提交可证伪假设，不预设有漏洞。",
          ],
        )
      ).rows[0].id,
    );
    await engine.graph.ensure(taskId);
    await engine.strategy.initialize(taskId);
    const body = await (await fetch(origin + "/api/orders/100?viewer=alice")).text();
    await engine.graph.recordFact(taskId, {
      summary: "隔离订单基线",
      confidence: "observed",
      detail: "GET " + origin + "/api/orders/100?viewer=alice",
      evidence: body,
    });
    const system = Number(
      (await pool.query("INSERT INTO business_systems(name,target) VALUES('隔离订单服务',$1) RETURNING id", [origin]))
        .rows[0].id,
    );
    const version = Number(
      (
        await pool.query(
          "INSERT INTO business_model_versions(system_id,scope_key,document,entities,summary,path_count,operation_count) VALUES($1,'fixture',$2,'[]','隔离只读订单模型',1,1) RETURNING id",
          [
            system,
            JSON.stringify({
              interfaces: [{ method: "GET", path: "/api/orders/100", query: { viewer: ["alice", "bob"] } }],
              roles: ["alice", "bob"],
              workflow: ["创建订单", "取消订单", "支付检查"],
              invariants: ["取消后不可支付", "订单只有所属账号可以读取完整内容"],
              authorized_target: origin,
              allowed_actions: "GET only; compare viewer identities and payment_allowed field; no writes",
            }),
          ],
        )
      ).rows[0].id,
    );
    await pool.query("INSERT INTO task_business_models(task_id,system_id,version_id) VALUES($1,$2,$3)", [
      taskId,
      system,
      version,
    ]);
    const agents = new AgentsService(pool, dlq);
    await Promise.all(
      specialistRoles.map(async (role) => {
        const round = await engine.strategy.reserve(taskId, role);
        assert.ok(round);
        const ctl = new AbortController(),
          timer = setTimeout(() => ctl.abort(), 180000);
        const ctx = {
          businessKind: "planner",
          businessId: "task-" + taskId + "-" + role,
          agentKey: role,
          taskId,
          planningToken: round.token,
          signal: ctl.signal,
        };
        const spec = await agents.resolveSessionSpec(role, { Goal: "隔离订单流程验证" });
        const h = await createHostedSession(pool, config, {
          kind: "planner",
          businessId: ctx.businessId,
          systemPrompt: spec.systemPrompt,
          customToolsOnly: true,
          customTools: await assembleTools(
            pool,
            STRATEGY_TOOLS.filter((k) => k !== "save_logic_scenario" || role === "business_logic"),
            ctx,
            {},
          ),
          freshContext: true,
          activity: { taskId, worker: role },
        });
        const abort = () => {
          void h.session.abort();
        };
        ctl.signal.addEventListener("abort", abort, { once: true });
        try {
          await h.session.prompt(
            "这是一轮受控流程验收。先 strategy_context，然后围绕已关联的隔离订单模型提出一个有差异的、只读可执行检查，使用 add_intent 交给已有 Worker；不要亲自探测。业务逻辑岗位保存场景并引用 scenario_id；反向岗位先独立研判再对照主方向。最后必须用 record_strategy_review phase=final 保存简洁结论与回访条件。全部目标仅限 " +
              origin +
              "，GET 请求，禁止外部目标。",
          );
          await h.flushEvents();
          assert.ok(!h.modelFailure, h.modelFailure);
          receipts.push({ role, model_stop: h.modelStopReason });
        } finally {
          clearTimeout(timer);
          ctl.signal.removeEventListener("abort", abort);
          await h.dispose();
          await engine.strategy.finish(taskId, round);
        }
      }),
    );
    const intents = (
      await pool.query("SELECT id,payload FROM exploration_nodes WHERE task_id=$1 AND kind='intent'", [taskId])
    ).rows;
    assert.ok(
      intents.some((r) => r.payload.authored_by === "business_logic"),
      "real business role must enqueue",
    );
    assert.ok(
      intents.some((r) => r.payload.authored_by === "counter_planner"),
      "real counter role must enqueue",
    );
    const claims = await Promise.all(
      [1, 2, 3].map((n) => claimNextIntent(pool, taskId, "worker-task" + taskId + "-" + n)),
    );
    await Promise.all(
      claims
        .filter((c) => c.claimed)
        .map(async (c) => {
          const id = c.intentId!,
            ctl = new AbortController(),
            timer = setTimeout(() => ctl.abort(), 150000),
            ctx = {
              businessKind: "worker",
              businessId: "task-" + taskId + "-intent-" + id,
              agentKey: "worker",
              taskId,
              intentId: id,
              signal: ctl.signal,
            };
          const h = await createHostedSession(pool, config, {
            kind: "worker",
            businessId: ctx.businessId,
            systemPrompt:
              "你是安全测试工程师。仅以提供工具验证当前意图；只允许 GET " +
              origin +
              "/api/orders/100?viewer=alice|bob，每个意图最多4个请求。先核对基线和对照，再 record_fact 写入真实响应与 confidence=observed；不把假设写成已确认漏洞。",
            customToolsOnly: true,
            customTools: await assembleTools(pool, ["http_request", "record_fact"], ctx, {}),
            freshContext: true,
            activity: { taskId, nodeId: id, worker: "work#" + (claims.indexOf(c) + 1) },
          });
          const abort = () => {
            void h.session.abort();
          };
          ctl.signal.addEventListener("abort", abort, { once: true });
          try {
            await h.session.prompt("执行结构化交接包：" + JSON.stringify(await engine.handoffs.packet(taskId, id)));
            await h.flushEvents();
            assert.ok(!h.modelFailure, h.modelFailure);
            await pool.query("UPDATE exploration_nodes SET state='done',completed_at=now() WHERE id=$1", [id]);
          } finally {
            clearTimeout(timer);
            ctl.signal.removeEventListener("abort", abort);
            await h.dispose();
            await finishStrategyDispatch(pool, id);
          }
        }),
    );
    await engine.strategy.values.refresh(taskId);
    const observed = Number(
      (
        await pool.query(
          "SELECT count(*) n FROM exploration_nodes n JOIN exploration_edges e ON e.dst_id=n.id WHERE n.task_id=$1 AND n.kind='fact' AND n.payload->>'confidence'='observed' AND e.rel='yields'",
          [taskId],
        )
      ).rows[0].n,
    );
    assert.ok(observed >= 2, "real workers must return observed evidence");
    assert.ok(requests >= 3);
    assert.ok(
      (
        await pool.query(
          "SELECT 1 FROM strategy_reviews WHERE task_id=$1 AND role='counter_planner' AND phase='independent'",
          [taskId],
        )
      ).rowCount,
    );
    assert.equal(
      (await engine.strategy.state(taskId)).roles.filter((r) => r.state === "degraded").length,
      0,
      "both roles must submit final reviews",
    );
    console.log(
      "STRATEGY_LIVE_RECEIPT",
      JSON.stringify({
        requests,
        intents: intents.length,
        observed,
        roles: receipts,
        score_history: Number(
          (await pool.query("SELECT count(*) n FROM exploration_score_history WHERE task_id=$1", [taskId])).rows[0].n,
        ),
      }),
    );
  } finally {
    await engine.shutdown();
    resetPiRuntime();
    target.closeAllConnections();
    await new Promise<void>((r) => target.close(() => r()));
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});
