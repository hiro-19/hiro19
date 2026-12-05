import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { TaskChatService } from "../src/domains/tasks/chat.ts";
import { AgentsService } from "../src/domains/agents/service.ts";
import { upgradeTeamDialogue } from "../src/domains/agents/team-dialogue.ts";
import { TeamMessages } from "../src/domains/studio/messages.ts";
import { StrategicPlanning } from "../src/domains/strategic/service.ts";
import { ExplorationService } from "../src/domains/exploration/service.ts";
import { assembleTools } from "../src/domains/tools/assembly.ts";
import { seedWebSearch } from "../src/domains/tools/web-search.ts";
import { projectActivity } from "../src/domains/activity/projector.ts";
import { resetPiRuntime } from "../src/pi/session-host.ts";
test("configured model answers both employee mentions, sends evidence handoffs and uses real PTY without resuming task", {
  skip: process.env.GATYUSHA_TEAM_LIVE !== "1",
  timeout: 240000,
}, async () => {
  const base = loadConfig();
  assert.match(new URL(base.database.dsn).pathname, /test/i);
  const deployment = JSON.parse(await readFile("/srv/gatyusha/pi-target/config.json", "utf8")),
    production = new Pool({ connectionString: deployment.database.dsn });
  let real: Record<string, any>;
  try {
    real = (await production.query("SELECT * FROM llm_profiles WHERE is_default ORDER BY id LIMIT 1")).rows[0];
  } finally {
    await production.end();
  }
  assert.ok(real?.api_key);
  const schema = "team_live_" + process.pid + "_" + Date.now(),
    admin = new Pool({ connectionString: base.database.dsn });
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({ connectionString: base.database.dsn, options: "-c search_path=" + schema });
  await runMigrations(pool);
  const dir = await mkdtemp(path.join(tmpdir(), "gatyusha-team-live-"));
  await mkdir(path.join(dir, "agent"));
  await writeFile(path.join(dir, "agent/models.json"), '{"providers":{}}');
  const config = {
      ...base,
      dataDir: dir,
      pi: { ...base.pi, agentDir: path.join(dir, "agent"), modelsPath: path.join(dir, "agent/models.json") },
    },
    agents = new AgentsService(pool, path.join(dir, "dlq")),
    chat = new TaskChatService(pool, config, agents);
  try {
    const columns = (
        await pool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='llm_profiles'",
          [schema],
        )
      ).rows.map((r) => r.column_name),
      keys = columns.filter(
        (k) => !["id", "name", "is_default", "created_at", "updated_at"].includes(k) && real[k] !== undefined,
      );
    await pool.query(
      "INSERT INTO llm_profiles(name,is_default," +
        keys.join(",") +
        ") VALUES($1,true," +
        keys.map((_, i) => "$" + (i + 2)).join(",") +
        ")",
      ["isolated team live", ...keys.map((k) => real[k])],
    );
    const team = new TeamMessages(pool);
    await team.seed();
    await new StrategicPlanning(pool).seed();
    await seedWebSearch(pool);
    await upgradeTeamDialogue(pool);
    const id = Number(
      (
        await pool.query(
          "INSERT INTO tasks(name,goal,status,paused,deadline_at) VALUES('isolated real team consultation','只研究合成订单模型，不进行目标测试','running',true,now()-interval '1 hour') RETURNING id",
        )
      ).rows[0].id,
    );
    const graph = new ExplorationService(pool);
    await graph.ensure(id);
    await graph.recordFact(id, {
      summary: "合成订单已取消，所有者为alice",
      confidence: "observed",
      evidence: "synthetic fixture: owner=alice,state=cancelled,payment_allowed=false",
    });
    chat.wire({ isDeleting: () => false }, (taskId, signal, businessId, role = "mainagent") =>
      assembleTools(
        pool,
        ["read_team_context", "send_team_message"],
        { taskId, signal, businessId, businessKind: "task", agentKey: role },
        {},
      ),
    );
    for (const role of ["business_logic", "counter_planner"]) {
      const sent = await chat.send(
        id,
        '这是隔离功能验收：先读取 read_team_context；使用 shell_open(mode=dispatch,command="printf TEAM_LIVE_PTY_OK") 完成一次本机只读环境验证并关闭会话；向另一专项岗位 send_team_message 交接一条基于真实事实的证据缺口，不能等待回信。可尝试一次 web_search(query="OWASP API Security official documentation",limit=2)，失败则如实说明，不重试。最后直接用两三句回答你的岗位判断和仍缺少的证据。任务保持暂停，不创建意图，不访问任何测试目标。',
        undefined,
        [],
        role,
      );
      assert.equal(sent.status, 202);
    }
    const end = Date.now() + 185000;
    while (chat.isBusy(id) && Date.now() < end) {
      await projectActivity(pool);
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(chat.isBusy(id), false, "both consultations must finish");
    await projectActivity(pool);
    const replies = (
      await pool.query(
        "SELECT worker,left(summary,600) summary,is_error FROM activity WHERE kind='result' AND worker IN('business_logic','counter_planner')",
      )
    ).rows;
    assert.equal(new Set(replies.filter((r) => !r.is_error).map((r) => r.worker)).size, 2);
    const calls = (
      await pool.query(
        "SELECT tool_key,is_error,left(error_text,240) error_text,params->>'recipient' recipient FROM tool_calls WHERE tool_key IN('shell_open','send_team_message','web_search')",
      )
    ).rows;
    console.log("TEAM_LIVE_TOOL_AUDIT", JSON.stringify(calls));
    assert.ok(calls.filter((r) => r.tool_key === "shell_open" && !r.is_error).length >= 2);
    assert.ok(calls.filter((r) => r.tool_key === "send_team_message" && !r.is_error).length >= 2);
    assert.equal((await pool.query("SELECT paused FROM tasks WHERE id=$1", [id])).rows[0].paused, true);
    assert.equal((await pool.query("SELECT count(*)::int n FROM exploration_nodes WHERE kind='intent'")).rows[0].n, 0);
    console.log(
      "TEAM_LIVE_RECEIPT",
      JSON.stringify({
        reply_roles: replies.map((r) => r.worker),
        pty_success: calls.filter((r) => r.tool_key === "shell_open" && !r.is_error).length,
        handoffs: calls.filter((r) => r.tool_key === "send_team_message" && !r.is_error).length,
        search_success: calls.filter((r) => r.tool_key === "web_search" && !r.is_error).length,
        search_errors: calls.filter((r) => r.tool_key === "web_search" && r.is_error).length,
        task_still_paused: true,
      }),
    );
  } finally {
    await chat.shutdown();
    resetPiRuntime();
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});
