import assert from "node:assert/strict";
import { test, after } from "node:test";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { FindingRetests } from "../src/domains/findings/retests.ts";
import { AgentsService } from "../src/domains/agents/service.ts";
import { stopTemplateWorker } from "../src/domains/agents/template.ts";
import type { ConversationsService } from "../src/domains/conversations/service.ts";

const config = loadConfig();
const schema = "agent_names_" + process.pid + "_" + Date.now();
const admin = new Pool({ connectionString: config.database.dsn });
await admin.query("CREATE SCHEMA " + schema);
const pool = new Pool({ connectionString: config.database.dsn, options: "-c search_path=" + schema });
await runMigrations(pool);
const migration = await readFile("migrations/0102_agent_display_names.sql", "utf8");
const labels: Record<string, [string, string]> = {
  goals: ["目标拆解", "目标分析师"], planner: ["规划", "探索策略师"],
  mainagent: ["主", "任务协调员"], worker: ["执行", "安全测试工程师"],
  auto: ["Auto", "平台助理"], pentest: ["渗透测试", "独立安全研究员"],
  reporter: ["报告撰写", "安全报告专员"], retester: ["漏洞复测", "漏洞复核员"],
  modeler: ["业务建模", "业务分析师"],
};

test("fresh migrations retain existing names and add independent planning roles", async () => {
  const rows = (await pool.query("SELECT key,name FROM agents ORDER BY id")).rows;
  for (const row of rows) assert.equal(row.name, labels[row.key]?.[1]??({business_logic:"业务逻辑研究员",counter_planner:"反向探索规划师"} as Record<string,string>)[row.key]);
  assert.equal(rows.length, 11);
});

test("name migration preserves configuration, prompts, bindings and custom names", async () => {
  for (const [key, [previous]] of Object.entries(labels)) await pool.query("UPDATE agents SET name=$2 WHERE key=$1", [key, previous]);
  await pool.query("UPDATE agents SET name='自定义测试岗位' WHERE key='worker'");
  await pool.query("INSERT INTO agents(key,name) VALUES('custom_planner','规划')");
  const before = (await pool.query("SELECT key,to_jsonb(a)-'name' state FROM agents a ORDER BY key")).rows;
  const prompts = (await pool.query("SELECT * FROM agent_prompts ORDER BY id")).rows;
  const visibility = (await pool.query("SELECT * FROM agent_visibility ORDER BY id")).rows;
  const agents = new AgentsService(pool, "/tmp/agent-name-test-dlq");
  const spec = await agents.resolveSessionSpec("planner", { Goal: "fixture goal" });
  await pool.query(migration);
  assert.deepEqual((await pool.query("SELECT key,to_jsonb(a)-'name' state FROM agents a ORDER BY key")).rows, before);
  assert.deepEqual((await pool.query("SELECT * FROM agent_prompts ORDER BY id")).rows, prompts);
  assert.deepEqual((await pool.query("SELECT * FROM agent_visibility ORDER BY id")).rows, visibility);
  assert.deepEqual(await agents.resolveSessionSpec("planner", { Goal: "fixture goal" }), spec);
  assert.equal((await agents.get("worker"))!.name, "自定义测试岗位");
  assert.equal((await agents.get("custom_planner"))!.name, "规划");
  const once = (await pool.query("SELECT * FROM agents ORDER BY key")).rows;
  await pool.query(migration);
  assert.deepEqual((await pool.query("SELECT * FROM agents ORDER BY key")).rows, once);
});

test("retester seed repairs both legacy and renamed empty placeholders", async () => {
  const agents = new AgentsService(pool, "/tmp/agent-name-test-dlq");
  const retests = new FindingRetests(pool, config, agents, {} as ConversationsService);
  for (const name of ["漏洞复测", "漏洞复核员"]) {
    await pool.query("UPDATE agents SET current_prompt_id=NULL WHERE key='retester'");
    await pool.query("DELETE FROM agent_prompts WHERE agent_key='retester'");
    await pool.query("DELETE FROM app_settings WHERE key='finding_retester_seed_v1'");
    await pool.query("UPDATE agents SET builtin=true,description='',name=$1 WHERE key='retester'", [name]);
    await retests.seed();
    assert.ok((await agents.latestPrompt("retester")).includes("Gatyusha"));
    assert.equal((await agents.get("retester"))!.builtin, false);
  }
  await retests.shutdown();
});

after(async () => {
  await stopTemplateWorker();
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
});
